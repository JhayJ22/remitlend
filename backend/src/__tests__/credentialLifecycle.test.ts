import { describe, it, expect, jest, beforeEach } from '@jest/globals';

type Q = { rows: Record<string, any>[]; rowCount?: number };

const mockQuery = jest.fn<(sql: string, params?: unknown[]) => Promise<Q>>();
const clientQuery = jest.fn<(sql: string, params?: unknown[]) => Promise<Q>>();

jest.unstable_mockModule('../db/connection.js', () => ({
  query: mockQuery,
  pool: {},
  default: {},
  getClient: jest.fn(),
  withTransaction: async (fn: (client: unknown) => Promise<unknown>) => fn({ query: clientQuery }),
}));

const {
  API_KEY_PREFIX,
  authenticateApiKey,
  approveCredential,
  parseAudience,
  requestCredential,
  revokeCredential,
  rotateCredential,
  validateScopesForAudience,
} = await import('../services/apiKeyService.js');

const OWNER = 'GOWNER123';
const now = Date.now();

function clientResult(sql: string): Q {
  if (sql.includes('INSERT INTO credential_requests')) return { rows: [{ id: 7 }], rowCount: 1 };
  if (sql.includes('INSERT INTO api_keys')) return { rows: [{ id: 99 }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
}

describe('credential input constraints', () => {
  it('defaults to the api audience and rejects unknown audiences', () => {
    expect(parseAudience(undefined)).toBe('api');
    expect(() => parseAudience('browser')).toThrow();
  });

  it('enforces least-privilege scopes by audience', () => {
    expect(validateScopesForAudience(['read:loans'], 'api')).toEqual(['read:loans']);
    expect(() => validateScopesForAudience([], 'api')).toThrow();
    expect(() => validateScopesForAudience(['read:loans'], 'worker')).toThrow();
    expect(() => validateScopesForAudience(['read:loans', 'read:loans'], 'api')).toThrow();
  });
});

describe('credential authentication', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('accepts an approved key for its audience', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        {
          id: 1,
          owner: OWNER,
          scopes: ['read:loans'],
          expires_at: new Date(now + 60000),
          revoked_at: null,
          audience: 'api',
          status: 'approved',
          overlap_until: null,
        },
      ],
      rowCount: 1,
    });
    const result = await authenticateApiKey('rlk_test', 'api', now);
    expect(result.status).toBe('valid');
  });

  it('rejects cross-audience, revoked, suspended, and stale rotated keys', async () => {
    const base = {
      id: 1,
      owner: OWNER,
      scopes: ['read:loans'],
      expires_at: new Date(now + 60000),
      revoked_at: null,
      audience: 'api',
      overlap_until: null,
    };

    mockQuery.mockResolvedValueOnce({ rows: [{ ...base, audience: 'worker' }], rowCount: 1 });
    expect((await authenticateApiKey('rlk_test', 'api', now)).status).toBe('audience_mismatch');

    mockQuery.mockResolvedValueOnce({ rows: [{ ...base, status: 'revoked' }], rowCount: 1 });
    expect((await authenticateApiKey('rlk_test', 'api', now)).status).toBe('revoked');

    mockQuery.mockResolvedValueOnce({ rows: [{ ...base, status: 'suspended' }], rowCount: 1 });
    expect((await authenticateApiKey('rlk_test', 'api', now)).status).toBe('suspended');

    mockQuery.mockResolvedValueOnce({
      rows: [{ ...base, status: 'rotated', overlap_until: new Date(now - 1) }],
      rowCount: 1,
    });
    expect((await authenticateApiKey('rlk_test', 'api', now)).status).toBe('rotated');
  });

  it('accepts a rotated key during the bounded overlap window', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        {
          id: 1,
          owner: OWNER,
          scopes: ['read:loans'],
          expires_at: new Date(now + 60000),
          revoked_at: null,
          audience: 'api',
          status: 'rotated',
          overlap_until: new Date(now + 60000),
        },
      ],
      rowCount: 1,
    });
    expect((await authenticateApiKey('rlk_test', 'api', now)).status).toBe('valid');
  });
});

describe('credential lifecycle', () => {
  beforeEach(() => {
    clientQuery.mockReset();
    clientQuery.mockImplementation((sql) => Promise.resolve(clientResult(sql)));
  });

  it('stores requested approval history atomically', async () => {
    const request = await requestCredential({
      owner: OWNER,
      audience: 'worker',
      scopes: ['admin:indexer'],
      expiresAt: new Date(now + 60000).toISOString(),
      justification: 'scheduled job',
    });
    expect(request.id).toBe(7);
    expect(clientQuery.mock.calls[0]![0]).toContain("'requested'");
    expect(clientQuery.mock.calls.some(([sql]) => sql.includes('credential_state_events'))).toBe(true);
    expect(clientQuery.mock.calls.some(([sql]) => sql.includes('INSERT INTO audit_logs'))).toBe(true);
  });

  it('approves a pending request and issues an audience-bound key', async () => {
    clientQuery.mockImplementation((sql) => {
      if (sql.includes('SELECT')) {
        return Promise.resolve({
          rows: [
            {
              id: 7,
              owner: OWNER,
              audience: 'worker',
              scopes: ['admin:indexer'],
              expires_at: new Date(now + 60000),
              status: 'requested',
              requested_by: OWNER,
            },
          ],
          rowCount: 1,
        });
      }
      return clientResult(sql);
    });

    const key = await approveCredential(7, 'GADMIN');
    expect(key.id).toBe(99);
    expect(key.key.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(clientQuery.mock.calls.some(([sql]) => sql.includes('FOR UPDATE'))).toBe(true);
    expect(clientQuery.mock.calls.some(([sql]) => sql.includes("status = 'approved'"))).toBe(true);
  });

  it('rejects stale approvals without issuing a key', async () => {
    clientQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 7,
          owner: OWNER,
          audience: 'api',
          scopes: ['read:loans'],
          expires_at: new Date(now - 1),
          status: 'requested',
          requested_by: OWNER,
        },
      ],
      rowCount: 1,
    });
    await expect(approveCredential(7, 'GADMIN')).rejects.toMatchObject({ statusCode: 400 });
    expect(clientQuery).toHaveBeenCalledTimes(1);
  });

  it('revoke is idempotent and has no second-write side effect', async () => {
    clientQuery.mockResolvedValueOnce({
      rows: [{ id: 3, owner: OWNER, audience: 'api', scopes: ['read:loans'], status: 'approved' }],
      rowCount: 1,
    });
    await revokeCredential(OWNER, 3);
    const writesAfterFirst = clientQuery.mock.calls.length;

    clientQuery.mockResolvedValueOnce({
      rows: [{ id: 3, owner: OWNER, audience: 'api', scopes: ['read:loans'], status: 'revoked' }],
      rowCount: 1,
    });
    const second = await revokeCredential(OWNER, 3);
    expect(second.alreadyChanged).toBe(true);
    expect(clientQuery.mock.calls.length).toBe(writesAfterFirst + 1);
  });

  it('rotation leaves a bounded overlap and atomically issues the successor', async () => {
    clientQuery.mockImplementation((sql) => {
      if (sql.includes('SELECT')) {
        return Promise.resolve({
          rows: [
            {
              id: 3,
              owner: OWNER,
              scopes: ['read:loans'],
              expires_at: new Date(now + 60000),
              created_at: new Date(now - 60000),
              audience: 'api',
              status: 'approved',
            },
          ],
          rowCount: 1,
        });
      }
      return clientResult(sql);
    });

    const rotated = await rotateCredential(OWNER, 3, { overlapMinutes: 5 });
    expect(rotated.rotatedFrom).toBe(3);
    expect(clientQuery.mock.calls.some(([sql]) => sql.includes("status = 'rotated'"))).toBe(true);
    expect(clientQuery.mock.calls.filter(([sql]) => sql.includes('credential_state_events')).length).toBe(2);
  });

  it('rejects an out-of-range overlap before touching the database', async () => {
    await expect(rotateCredential(OWNER, 3, { overlapMinutes: 61 })).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(clientQuery).not.toHaveBeenCalled();
  });
});
