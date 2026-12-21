import express from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';
import { Keypair } from '@stellar/stellar-sdk';
import { generateJwtToken } from '../services/authService.js';

process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';

const ADMIN_WALLET = Keypair.random().publicKey();
const BORROWER_WALLET = Keypair.random().publicKey();
process.env.ADMIN_WALLETS = ADMIN_WALLET;

const mockQuery = jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[] }>>();

jest.unstable_mockModule('../db/connection.js', () => ({
  default: { query: mockQuery },
  query: mockQuery,
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
  PoolSaturatedError: class PoolSaturatedError extends Error {},
  TRANSIENT_ERROR_CODES: new Set<string>(),
}));

jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    get: jest.fn<() => Promise<null>>().mockResolvedValue(null),
    set: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    delete: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

const { default: dataQualityRoutes } = await import('../routes/dataQualityRoutes.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { DATA_QUALITY_CONTRACTS } = await import('../services/dataQualityContractService.js');

const app = express();
app.use(express.json());
app.use('/api/v1/admin/data-quality', dataQualityRoutes);
app.use(errorHandler);

const adminHeader = `Bearer ${generateJwtToken(ADMIN_WALLET)}`;
const borrowerHeader = `Bearer ${generateJwtToken(BORROWER_WALLET)}`;

function setupAllPass() {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('INSERT INTO data_quality_contract_runs')) return { rows: [] };
    if (sql.includes('INSERT INTO data_quality_contracts')) return { rows: [] };
    if (sql.includes('FROM data_quality_contract_runs')) {
      return {
        rows: DATA_QUALITY_CONTRACTS.map((c) => ({
          contract_name: c.name,
          run_id: 'aaaa0000-0000-0000-0000-000000000000',
          passed: true,
          violation_count: 0,
          detail: `${c.name} OK`,
          checked_at: new Date().toISOString(),
        })),
      };
    }
    return { rows: [{ v: '0' }] };
  });
}

function setupOneFail(failingName: string) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('INSERT INTO data_quality_contract_runs')) return { rows: [] };
    if (sql.includes('INSERT INTO data_quality_contracts')) return { rows: [] };
    if (sql.includes('FROM data_quality_contract_runs')) {
      return {
        rows: DATA_QUALITY_CONTRACTS.map((c) => ({
          contract_name: c.name,
          run_id: 'bbbb0000-0000-0000-0000-000000000001',
          passed: c.name !== failingName,
          violation_count: c.name === failingName ? 3 : 0,
          detail: c.name === failingName ? '3 violation(s)' : `${c.name} OK`,
          checked_at: new Date().toISOString(),
        })),
      };
    }
    if (sql.includes(`/* dqc:${failingName} */`)) return { rows: [{ v: '3' }] };
    return { rows: [{ v: '0' }] };
  });
}

beforeEach(() => {
  mockQuery.mockReset();
  setupAllPass();
});

describe('Data quality contract routes (#739)', () => {
  // ── Auth ──────────────────────────────────────────────────────────────────

  it('rejects unauthenticated requests with 401', async () => {
    expect((await request(app).get('/api/v1/admin/data-quality/contracts')).status).toBe(401);
    expect((await request(app).post('/api/v1/admin/data-quality/contracts/run')).status).toBe(401);
    expect(
      (
        await request(app).get(
          '/api/v1/admin/data-quality/contracts/loan_history.loan_id.nullability',
        )
      ).status,
    ).toBe(401);
  });

  it('rejects non-admin JWT with 403', async () => {
    const r1 = await request(app)
      .get('/api/v1/admin/data-quality/contracts')
      .set('Authorization', borrowerHeader);
    expect(r1.status).toBe(403);
  });

  // ── GET /contracts ────────────────────────────────────────────────────────

  it('GET /contracts returns 200 when all critical contracts pass', async () => {
    const response = await request(app)
      .get('/api/v1/admin/data-quality/contracts')
      .set('Authorization', adminHeader);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.contractCount).toBe(DATA_QUALITY_CONTRACTS.length);
    expect(response.body.data.anyFailingCritical).toBe(false);
    expect(response.body.data.registryDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('GET /contracts returns 503 when a critical contract is failing', async () => {
    setupOneFail('loan_history.principal_amount.range');
    const response = await request(app)
      .get('/api/v1/admin/data-quality/contracts')
      .set('Authorization', adminHeader);

    expect(response.status).toBe(503);
    expect(response.body.success).toBe(false);
    expect(response.body.data.anyFailingCritical).toBe(true);
    const failing = response.body.data.contracts.find(
      (c: { name: string }) => c.name === 'loan_history.principal_amount.range',
    );
    expect(failing.latestRun.passed).toBe(false);
    expect(failing.latestRun.violationCount).toBe(3);
  });

  it('GET /contracts exposes checkType, severity, blocksReportTypes, description', async () => {
    const response = await request(app)
      .get('/api/v1/admin/data-quality/contracts')
      .set('Authorization', adminHeader);

    for (const c of response.body.data.contracts) {
      expect(c.checkType).toBeTruthy();
      expect(c.severity).toBeTruthy();
      expect(Array.isArray(c.blocksReportTypes)).toBe(true);
      expect(c.description).toBeTruthy();
    }
  });

  // ── POST /contracts/run ───────────────────────────────────────────────────

  it('POST /contracts/run returns 200 and full report when all pass', async () => {
    const response = await request(app)
      .post('/api/v1/admin/data-quality/contracts/run')
      .set('Authorization', adminHeader)
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.passed).toBe(true);
    expect(response.body.data.criticalFailures).toBe(0);
    expect(response.body.data.results.length).toBe(DATA_QUALITY_CONTRACTS.length);
    expect(response.body.data.runId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('POST /contracts/run returns 503 when a critical contract fails', async () => {
    setupOneFail('ledger_checkpoints.verified.freshness');
    const response = await request(app)
      .post('/api/v1/admin/data-quality/contracts/run')
      .set('Authorization', adminHeader)
      .send({});

    expect(response.status).toBe(503);
    expect(response.body.data.passed).toBe(false);
    expect(response.body.data.criticalFailures).toBeGreaterThan(0);
  });

  it('POST /contracts/run accepts a named subset via contractNames', async () => {
    const subset = ['loan_history.loan_id.nullability', 'contract_events.event_id.uniqueness'];
    const response = await request(app)
      .post('/api/v1/admin/data-quality/contracts/run')
      .set('Authorization', adminHeader)
      .send({ contractNames: subset });

    expect(response.status).toBe(200);
    expect(response.body.data.results.length).toBe(2);
    const names = response.body.data.results.map((r: { contractName: string }) => r.contractName);
    expect(names.sort()).toEqual(subset.sort());
  });

  it('POST /contracts/run returns 400 for invalid contractNames', async () => {
    const response = await request(app)
      .post('/api/v1/admin/data-quality/contracts/run')
      .set('Authorization', adminHeader)
      .send({ contractNames: 'not-an-array' });

    expect(response.status).toBe(400);
  });

  // ── GET /contracts/:name ──────────────────────────────────────────────────

  it('GET /contracts/:name returns 200 with definition and history', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM data_quality_contract_runs') && sql.includes('$1')) {
        return {
          rows: [
            {
              run_id: 'cccc0000-0000-0000-0000-000000000002',
              passed: true,
              violation_count: 0,
              detail: 'loan_history.loan_id.nullability OK',
              checked_at: new Date().toISOString(),
            },
          ],
        };
      }
      return { rows: [{ v: '0' }] };
    });

    const response = await request(app)
      .get('/api/v1/admin/data-quality/contracts/loan_history.loan_id.nullability')
      .set('Authorization', adminHeader);

    expect(response.status).toBe(200);
    expect(response.body.data.contract.name).toBe('loan_history.loan_id.nullability');
    expect(response.body.data.contract.checkType).toBe('nullability');
    expect(response.body.data.contract.severity).toBe('critical');
    expect(response.body.data.contract.blocksReportTypes).toContain('protocol_stats');
    expect(Array.isArray(response.body.data.history)).toBe(true);
  });

  it('GET /contracts/:name returns 404 for unknown name', async () => {
    const response = await request(app)
      .get('/api/v1/admin/data-quality/contracts/not.a.real.contract')
      .set('Authorization', adminHeader);

    expect(response.status).toBe(404);
  });

  // ── No financial side effects ─────────────────────────────────────────────

  it('POST /contracts/run only writes to data_quality_contract_runs', async () => {
    const writtenTables: string[] = [];
    mockQuery.mockImplementation(async (sql: string) => {
      const m = /INSERT\s+INTO\s+(\w+)/i.exec(sql);
      if (m) writtenTables.push(m[1]);
      return { rows: [{ v: '0' }] };
    });

    await request(app)
      .post('/api/v1/admin/data-quality/contracts/run')
      .set('Authorization', adminHeader)
      .send({});

    for (const t of writtenTables) {
      expect(['data_quality_contract_runs', 'data_quality_contracts']).toContain(t);
    }
  });
});
