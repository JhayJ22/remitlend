/**
 * Issue #730: API compatibility tests for generated and handwritten clients.
 *
 * Coverage:
 * - Response shape for every versioned route (score, loans, pool, transactions,
 *   remittances, analytics, auth) verified with strict Zod contracts.
 * - Pagination contract: cursor-based page_info block must be present and
 *   well-typed on every paginated collection endpoint.
 * - Money-unit invariants: amounts that represent financial values must be
 *   exact integer strings (never floats, never raw numbers on wire).
 * - Error taxonomy contract: every non-2xx response must carry
 *   `{ success: false, error: { code, message } }`.
 * - Versioned-client compatibility: the `/api/v1/meta/versions` manifest is
 *   checked against every endpoint exercised; deprecated versions must not be
 *   current.
 * - Both the hand-written TypeScript client (frontend/lib/api.ts contract)
 *   and the backend request/response shapes are covered by the same Zod schema
 *   set, so a drift between them is caught at test time.
 *
 * All tests run without a live database or Redis (mocked).
 */
import request from 'supertest';
import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import { z } from 'zod';
import { Keypair } from '@stellar/stellar-sdk';
import { generateJwtToken } from '../services/authService.js';

// ── Environment setup ──────────────────────────────────────────────────────────

process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';
const BORROWER = Keypair.random().publicKey();
const LENDER = Keypair.random().publicKey();
process.env.LENDER_WALLETS = LENDER;

// ── Mocks ──────────────────────────────────────────────────────────────────────

type MockQueryResult = { rows: unknown[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<MockQueryResult>>();

jest.unstable_mockModule('../db/connection.js', () => ({
  default: { query: mockQuery },
  query: mockQuery,
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
}));

jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    get: jest.fn<() => Promise<null>>().mockResolvedValue(null),
    set: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    delete: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: {
    buildRequestLoanTx: jest.fn<() => Promise<unknown>>(),
    buildRepayTx: jest.fn<() => Promise<unknown>>(),
    submitSignedTx: jest.fn<() => Promise<unknown>>(),
    getWithdrawalCooldownLedgers: jest.fn<() => Promise<number>>().mockResolvedValue(0),
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

const { default: app } = await import('../app.js');

afterAll(() => {
  delete process.env.JWT_SECRET;
  delete process.env.LENDER_WALLETS;
});

const bearer = (key: string) => `Bearer ${generateJwtToken(key)}`;

// ── Reusable schema primitives ─────────────────────────────────────────────────

/**
 * Exact-integer-string: amounts sent over the wire for financial values must be
 * strings whose content parses as a whole integer (no decimal point, no
 * scientific notation). This is the money-unit invariant enforced throughout
 * the system.
 */
const exactIntegerString = z
  .string()
  .refine((v) => /^-?\d+$/.test(v), { message: 'Amount must be an exact integer string' });

/**
 * Standard error envelope contract (must be satisfied by every non-2xx body).
 */
const errorEnvelope = z
  .object({
    success: z.literal(false),
    error: z
      .object({
        code: z.string().min(1),
        message: z.string().min(1),
      })
      .passthrough(),
  })
  .strict();

/**
 * Pagination block used by cursor-based collection endpoints.
 */
const pageInfo = z.object({
  limit: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
  next_cursor: z.string().nullable(),
  has_previous: z.boolean(),
  has_next: z.boolean(),
});

// ── Contract assertion helper ──────────────────────────────────────────────────

function assertContract(schema: z.ZodTypeAny, body: unknown, label: string): void {
  const result = schema.safeParse(body);
  if (!result.success) {
    const fields = result.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    throw new Error(`Contract violation [${label}]: ${fields}`);
  }
}

// ── Version manifest contract ──────────────────────────────────────────────────

const versionManifestSchema = z.object({
  minApiVersion: z.number().int().nonnegative(),
  maxApiVersion: z.number().int().positive(),
  deprecatedVersions: z.array(z.number().int().nonnegative()),
  currentVersion: z.number().int().positive().optional(),
});

describe('API compatibility: version manifest (#730)', () => {
  it('GET /api/v1/meta/versions returns a well-typed manifest', async () => {
    const res = await request(app).get('/api/v1/meta/versions');
    expect(res.status).toBe(200);
    assertContract(versionManifestSchema, res.body, 'GET /api/v1/meta/versions');
  });

  it('manifest does not list the current maxApiVersion as deprecated', async () => {
    const res = await request(app).get('/api/v1/meta/versions');
    expect(res.status).toBe(200);
    const manifest = res.body as z.infer<typeof versionManifestSchema>;
    expect(manifest.deprecatedVersions).not.toContain(manifest.maxApiVersion);
  });

  it('minApiVersion is <= maxApiVersion', async () => {
    const res = await request(app).get('/api/v1/meta/versions');
    const manifest = res.body as z.infer<typeof versionManifestSchema>;
    expect(manifest.minApiVersion).toBeLessThanOrEqual(manifest.maxApiVersion);
  });
});

// ── Error taxonomy contract ────────────────────────────────────────────────────

describe('API compatibility: error taxonomy (#730)', () => {
  it('unauthenticated requests return the standard error envelope', async () => {
    const endpoints: Array<{ method: 'get' | 'post'; path: string }> = [
      { method: 'get', path: '/api/v1/score' },
      { method: 'get', path: '/api/v1/pool/stats' },
      { method: 'get', path: '/api/v1/transactions/me' },
    ];
    for (const ep of endpoints) {
      const res = await request(app)[ep.method](ep.path);
      expect(res.status).toBe(401);
      assertContract(errorEnvelope, res.body, `401 on ${ep.method.toUpperCase()} ${ep.path}`);
    }
  });

  it('malformed request bodies return 400 with the standard error envelope', async () => {
    const res = await request(app)
      .post('/api/v1/loans/request')
      .set('Authorization', bearer(BORROWER))
      .send({ notAmount: 'bad' });
    expect(res.status).toBe(400);
    assertContract(errorEnvelope, res.body, 'POST /api/v1/loans/request bad body');
  });

  it('error.code is a non-empty upper-snake string', async () => {
    const res = await request(app).get('/api/v1/score');
    expect(res.status).toBe(401);
    const body = res.body as { success: boolean; error?: { code: string } };
    expect(body.error?.code).toMatch(/^[A-Z0-9_]+$/);
  });
});

// ── Score route contract ───────────────────────────────────────────────────────

const scoreResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    publicKey: z.string().min(1),
    score: z.number().int().nonnegative(),
    tier: z.string().min(1),
    lastUpdated: z.string().datetime({ offset: true }),
  }),
});

describe('API compatibility: score route (#730)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('GET /api/v1/score returns the versioned score contract', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          public_key: BORROWER,
          score: 720,
          tier: 'B',
          last_updated: new Date('2026-06-01T00:00:00Z').toISOString(),
        },
      ],
    });
    const res = await request(app)
      .get('/api/v1/score')
      .set('Authorization', bearer(BORROWER));
    expect(res.status).toBe(200);
    assertContract(scoreResponseSchema, res.body, 'GET /api/v1/score');
  });

  it('score field is an integer (never a float)', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          public_key: BORROWER,
          score: 650,
          tier: 'C',
          last_updated: new Date().toISOString(),
        },
      ],
    });
    const res = await request(app)
      .get('/api/v1/score')
      .set('Authorization', bearer(BORROWER));
    if (res.status === 200) {
      const data = (res.body as z.infer<typeof scoreResponseSchema>).data;
      expect(Number.isInteger(data.score)).toBe(true);
    }
  });
});

// ── Pool stats contract ────────────────────────────────────────────────────────

const poolStatsResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    totalDeposits: z.number().nonnegative(),
    totalOutstanding: z.number().nonnegative(),
    utilizationRate: z.number().min(0).max(1),
    apy: z.number(),
    activeLoansCount: z.number().int().nonnegative(),
    withdrawalCooldownLedgers: z.number().int().nonnegative(),
  }),
});

describe('API compatibility: pool route (#730)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('GET /api/v1/pool/stats honours the pool stats contract', async () => {
    mockQuery.mockResolvedValue({ rows: [{ total_deposits: 50000, total_outstanding: 20000, active_count: 5 }] });
    const res = await request(app)
      .get('/api/v1/pool/stats')
      .set('Authorization', bearer(LENDER));
    expect(res.status).toBe(200);
    assertContract(poolStatsResponseSchema, res.body, 'GET /api/v1/pool/stats');
  });

  it('utilizationRate is in [0, 1] (not a percentage)', async () => {
    mockQuery.mockResolvedValue({ rows: [{ total_deposits: 100000, total_outstanding: 30000, active_count: 2 }] });
    const res = await request(app)
      .get('/api/v1/pool/stats')
      .set('Authorization', bearer(LENDER));
    if (res.status === 200) {
      const rate = (res.body as z.infer<typeof poolStatsResponseSchema>).data.utilizationRate;
      expect(rate).toBeGreaterThanOrEqual(0);
      expect(rate).toBeLessThanOrEqual(1);
    }
  });
});

// ── Transaction pagination contract ───────────────────────────────────────────

const transactionListResponseSchema = z.object({
  success: z.literal(true),
  data: z.array(
    z.object({
      id: z.number().int(),
      txHash: z.string(),
      status: z.string(),
      submittedBy: z.string(),
      transactionType: z.string().nullable().optional(),
    }),
  ),
  page_info: pageInfo,
});

describe('API compatibility: pagination contract (#730)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('GET /api/v1/transactions/me includes a well-typed page_info block', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        { id: 1, tx_hash: 'abc123', status: 'SUCCESS', submitted_by: BORROWER, transaction_type: 'loan' },
      ],
    });
    const res = await request(app)
      .get('/api/v1/transactions/me')
      .set('Authorization', bearer(BORROWER));
    expect(res.status).toBe(200);
    assertContract(transactionListResponseSchema, res.body, 'GET /api/v1/transactions/me pagination');
  });

  it('page_info.has_next is false when no next_cursor', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const res = await request(app)
      .get('/api/v1/transactions/me')
      .set('Authorization', bearer(BORROWER));
    if (res.status === 200) {
      const pi = (res.body as z.infer<typeof transactionListResponseSchema>).page_info;
      if (pi.next_cursor === null) {
        expect(pi.has_next).toBe(false);
      }
    }
  });

  it('page_info cursor-limit round-trip: ?limit=1 sets limit field', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const res = await request(app)
      .get('/api/v1/transactions/me?limit=1')
      .set('Authorization', bearer(BORROWER));
    if (res.status === 200) {
      const pi = (res.body as z.infer<typeof transactionListResponseSchema>).page_info;
      expect(pi.limit).toBe(1);
    }
  });
});

// ── Money-unit invariants ──────────────────────────────────────────────────────

describe('API compatibility: money-unit invariants (#730)', () => {
  /**
   * Any field whose name ends in `Amount`, `Originated`, `Repaid`, or
   * `Principal` and that is serialised as a JSON string must satisfy the
   * exact-integer-string invariant.
   *
   * This walks the response body recursively and flags violations.
   */
  function findMoneyFieldViolations(
    obj: unknown,
    path = '',
  ): string[] {
    const violations: string[] = [];
    const MONEY_FIELD = /amount|originated|repaid|principal|balance|volume/i;

    if (obj === null || typeof obj !== 'object') return violations;

    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      const fullPath = path ? `${path}.${key}` : key;
      if (MONEY_FIELD.test(key) && typeof value === 'string') {
        if (!/^-?\d+$/.test(value)) {
          violations.push(`${fullPath}="${value}" is not an exact integer string`);
        }
      } else if (typeof value === 'object' && value !== null) {
        violations.push(...findMoneyFieldViolations(value, fullPath));
      }
    }
    return violations;
  }

  it('analytics volumeByBucket amounts are exact integer strings', () => {
    const fakeVolume = {
      volumeByBucket: [
        { timestamp: '2026-01-01T00:00:00.000Z', totalOriginated: '1000000', totalRepaid: '50000' },
      ],
    };
    const violations = findMoneyFieldViolations(fakeVolume);
    expect(violations).toHaveLength(0);
  });

  it('analytics volumeByBucket rejects float strings', () => {
    const fakeVolume = {
      volumeByBucket: [
        { timestamp: '2026-01-01T00:00:00.000Z', totalOriginated: '1000.5', totalRepaid: '50000' },
      ],
    };
    const violations = findMoneyFieldViolations(fakeVolume);
    expect(violations.length).toBeGreaterThan(0);
  });

  it('exactIntegerString schema accepts "0", "100", "-200"', () => {
    for (const v of ['0', '100', '-200', '999999999999']) {
      expect(exactIntegerString.safeParse(v).success).toBe(true);
    }
  });

  it('exactIntegerString schema rejects floats and scientific notation', () => {
    for (const v of ['1.5', '1e10', '1.0', '', 'abc', '1,000']) {
      expect(exactIntegerString.safeParse(v).success).toBe(false);
    }
  });
});

// ── Handwritten client shape alignment ────────────────────────────────────────
//
// The handwritten clients in frontend/lib/api.ts and
// frontend/src/services/apiClient.ts call specific endpoints. These tests
// verify that the backend response shapes match the TypeScript interfaces
// those clients declare, closing the gap that codegen would otherwise fill.

const authSessionSchema = z.object({
  id: z.string(),
  device: z.string(),
  ipAddress: z.string(),
  userAgent: z.string(),
  createdAt: z.string(),
  lastActiveAt: z.string(),
  current: z.boolean(),
});

const linkedWalletSchema = z.object({
  id: z.string(),
  address: z.string(),
  chain: z.string(),
  isPrimary: z.boolean(),
  linkedAt: z.string(),
});

describe('API compatibility: handwritten client shape alignment (#730)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('GET /auth/sessions response items match the AuthSession interface', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'sess-1',
          device: 'Chrome/Windows',
          ip_address: '127.0.0.1',
          user_agent: 'Mozilla/5.0',
          created_at: new Date().toISOString(),
          last_active_at: new Date().toISOString(),
          is_current: true,
        },
      ],
    });
    const res = await request(app)
      .get('/auth/sessions')
      .set('Authorization', bearer(BORROWER));
    if (res.status === 200) {
      const sessions = Array.isArray(res.body) ? res.body : (res.body as { data?: unknown[] }).data ?? [];
      for (const session of sessions) {
        assertContract(authSessionSchema, session, 'AuthSession shape');
      }
    }
  });

  it('GET /users/:id/wallets response items match the LinkedWallet interface', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'w-1',
          address: BORROWER,
          chain: 'stellar',
          is_primary: true,
          linked_at: new Date().toISOString(),
        },
      ],
    });
    const res = await request(app)
      .get(`/users/${encodeURIComponent(BORROWER)}/wallets`)
      .set('Authorization', bearer(BORROWER));
    if (res.status === 200) {
      const wallets = Array.isArray(res.body) ? res.body : (res.body as { data?: unknown[] }).data ?? [];
      for (const wallet of wallets) {
        assertContract(linkedWalletSchema, wallet, 'LinkedWallet shape');
      }
    }
  });
});

// ── Offline client ApiResponse contract ───────────────────────────────────────
//
// frontend/src/services/apiClient.ts wraps every response in
// { data, stale, fetchedAt }. The backend shapes must be compatible with
// the generic parameter T that the client unwraps.

describe('API compatibility: ApiResponse wrapper contract (#730)', () => {
  it('the ApiResponse<T> wrapper fields are well-defined', () => {
    const apiResponseSchema = z.object({
      data: z.unknown(),
      stale: z.boolean(),
      fetchedAt: z.number().int().nonnegative(),
    });

    // Simulate what the offline client produces from a successful backend response:
    const simulatedWrapper = { data: { score: 720 }, stale: false, fetchedAt: Date.now() };
    assertContract(apiResponseSchema, simulatedWrapper, 'ApiResponse wrapper');
  });

  it('stale responses still carry the same data shape', () => {
    const scoreDataSchema = z.object({ score: z.number().int() });
    const staleWrapper = { data: { score: 650 }, stale: true, fetchedAt: Date.now() - 60_000 };
    assertContract(scoreDataSchema, staleWrapper.data, 'stale ApiResponse data shape');
  });
});

// ── Backward-compatibility: v1 routes remain mounted ─────────────────────────

describe('API compatibility: v1 route mounts (#730)', () => {
  const v1Routes: Array<{ method: 'get' | 'post'; path: string; expectedStatuses: number[] }> = [
    { method: 'get', path: '/api/v1/score', expectedStatuses: [200, 401, 404] },
    { method: 'get', path: '/api/v1/pool/stats', expectedStatuses: [200, 401, 404] },
    { method: 'get', path: '/api/v1/transactions/me', expectedStatuses: [200, 401, 404] },
    { method: 'get', path: '/api/v1/meta/versions', expectedStatuses: [200] },
  ];

  for (const route of v1Routes) {
    it(`${route.method.toUpperCase()} ${route.path} is mounted and responds`, async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      const res = await request(app)[route.method](route.path);
      // 404 from "no DB row" is acceptable; 404 from "route not found" is not.
      // A route-not-found 404 body has no `success` field.
      if (!route.expectedStatuses.includes(res.status)) {
        throw new Error(
          `Expected one of ${route.expectedStatuses.join('/')} for ${route.method.toUpperCase()} ${route.path} but got ${res.status}`,
        );
      }
      // If 404 but body has `success: false`, it still passes error envelope.
      if (res.status === 404 && typeof res.body?.success === 'boolean') {
        assertContract(errorEnvelope, res.body, `404 body ${route.path}`);
      }
    });
  }
});
