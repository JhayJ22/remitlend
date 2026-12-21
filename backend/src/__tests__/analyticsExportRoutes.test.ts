import { createHash, generateKeyPairSync } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';
import { Keypair } from '@stellar/stellar-sdk';
import { generateJwtToken } from '../services/authService.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';
process.env.ANALYTICS_EXPORT_SIGNING_PRIVATE_KEY_PEM = privateKeyPem;
process.env.ANALYTICS_EXPORT_SIGNING_KEY_ID = 'analytics-route-test-key';
process.env.ANALYTICS_EXPORT_PEPPER = 'analytics-route-test-pepper';

const WALLET = Keypair.random().publicKey();
const ADMIN_WALLET = Keypair.random().publicKey();
process.env.ADMIN_WALLETS = `${ADMIN_WALLET}`;

// In-memory manifest store so POST→GET round-trips work correctly.
const manifestStore = new Map<string, Record<string, unknown>>();

const mockQuery = jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[] }>>();

jest.unstable_mockModule('../db/connection.js', () => ({
  default: { query: mockQuery },
  query: mockQuery,
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
  PoolSaturatedError: class PoolSaturatedError extends Error {},
}));

jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    get: jest.fn<() => Promise<null>>().mockResolvedValue(null),
    set: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    delete: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

// Stub out the real computeProtocolStats and computeExceptionSummary so the
// route tests don't need a live DB for report generation.
jest.unstable_mockModule('../services/analyticsService.js', () => ({
  ANALYTICS_BUCKETS: ['day', 'week', 'month'],
  computeProtocolStats: jest.fn(async () => ({
    from: '2026-05-16T12:00:00.000Z',
    to: '2026-06-15T12:00:00.000Z',
    bucket: 'day',
    loansByStatus: { active: 2 },
    volumeByBucket: [{ timestamp: '2026-06-01T00:00:00.000Z', totalOriginated: '1000000', totalRepaid: '100000' }],
    defaultRateByCorridor: {},
    scoreDistribution: [{ bucket: '300-499', count: 1 }],
  })),
  computeExceptionSummary: jest.fn(async () => ({
    from: '2026-05-16T12:00:00.000Z',
    to: '2026-06-15T12:00:00.000Z',
    totalOpen: 0,
    totalResolved: 0,
    totalCritical: 0,
    bySource: [],
    recent: [],
  })),
}));

const { default: analyticsRoutes } = await import('../routes/analyticsRoutes.js');
const { errorHandler } = await import('../middleware/errorHandler.js');

const app = express();
app.use(express.json());
app.use('/api/v1/analytics', analyticsRoutes);
app.use(errorHandler);

const authHeader = `Bearer ${generateJwtToken(WALLET)}`;
const adminAuthHeader = `Bearer ${generateJwtToken(ADMIN_WALLET)}`;

const from = '2026-05-16T12:00:00.000Z';
const to = '2026-06-15T12:00:00.000Z';

function setupMockQuery() {
  mockQuery.mockReset();
  manifestStore.clear();

  mockQuery.mockImplementation(async (text: unknown, values: unknown[]) => {
    const sql = String(text);
    if (sql.includes('ledger_checkpoints')) return { rows: [{ latest: '1200', suspect: 0 }] };
    if (sql.includes('FROM contract_events')) return { rows: [{ latest: '1198' }] };
    if (sql.includes('CURRENT_TIMESTAMP')) return { rows: [{ snapshot_at: new Date().toISOString() }] };
    if (sql.includes('FROM loan_history') || sql.includes('FROM reconciliation_discrepancies')) {
      return { rows: [{ latest: null, rows: 0 }] };
    }
    if (sql.includes('INSERT INTO analytics_export_manifests')) {
      const row = {
        manifest_id: values[0],
        report_type: values[2],
        requester_hash: values[6],
        content_type: values[9],
        filename: values[10],
        export_payload: values[11],
        manifest_json: values[12],
      };
      manifestStore.set(String(values[0]), row);
      return { rows: [] };
    }
    if (sql.includes('FROM analytics_export_manifests')) {
      const row = manifestStore.get(String(values[0]));
      return { rows: row ? [row] : [] };
    }
    return { rows: [] };
  });
}

beforeEach(() => {
  setupMockQuery();
});

describe('Analytics export manifest routes (#737)', () => {
  it('requires JWT authentication to issue an export', async () => {
    const response = await request(app)
      .post('/api/v1/analytics/reports/exports')
      .send({ reportType: 'protocol_stats' });

    expect(response.status).toBe(401);
  });

  it('issues a signed, lineage-aware manifest for an authenticated protocol-stats export', async () => {
    const response = await request(app)
      .post('/api/v1/analytics/reports/exports')
      .set('Authorization', authHeader)
      .send({ reportType: 'protocol_stats', format: 'csv', filters: { from, to, bucket: 'day' } });

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    const manifest = response.body.data.manifest;
    expect(manifest.schema).toBe('analytics-export-manifest/v1');
    expect(manifest.manifestId).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.report.type).toBe('protocol_stats');
    expect(manifest.report.filters.from).toBe(from);
    expect(manifest.report.filters.to).toBe(to);
    expect(manifest.report.sha256).toBe(
      createHash('sha256').update(response.body.data.payload).digest('hex'),
    );
    expect(manifest.lineage.sourceCheckpoints.map((s: { source: string }) => s.source)).toEqual([
      'ledger_checkpoints',
      'contract_events',
      'postgres',
      'loan_history',
    ]);
    expect(manifest.lineage.moneyUnits.unit).toBe('stroops');
    expect(manifest.lineage.moneyUnits.scale).toBe(7);
    expect(manifest.lineage.moneyUnits.amountFields.length).toBeGreaterThan(0);
    expect(manifest.lineage.redactionPolicy.policyId).toBe('aggregate-only/v1');
    expect(manifest.verification.keyId).toBe('analytics-route-test-key');
    expect(response.body.data.downloadUrl).toContain(manifest.manifestId);
    expect(JSON.stringify(response.body)).not.toContain(privateKeyPem);
    expect(JSON.stringify(response.body)).not.toContain(WALLET);
  });

  it('rejects admin-only reports for non-admin requesters', async () => {
    const response = await request(app)
      .post('/api/v1/analytics/reports/exports')
      .set('Authorization', authHeader)
      .send({ reportType: 'settlement_exceptions', filters: { from, to } });

    expect(response.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects unknown report types and invalid windows with 400', async () => {
    const unknown = await request(app)
      .post('/api/v1/analytics/reports/exports')
      .set('Authorization', authHeader)
      .send({ reportType: 'not_a_report' });
    expect(unknown.status).toBe(400);

    const inverted = await request(app)
      .post('/api/v1/analytics/reports/exports')
      .set('Authorization', authHeader)
      .send({ reportType: 'protocol_stats', filters: { from: to, to: from } });
    expect(inverted.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('downloads the exact sealed bytes with the manifest attached in headers', async () => {
    const issued = await request(app)
      .post('/api/v1/analytics/reports/exports')
      .set('Authorization', adminAuthHeader)
      .send({ reportType: 'discrepancy_ledger', format: 'csv', filters: { from, to } });
    expect(issued.status).toBe(201);

    const download = await request(app)
      .get(`/api/v1/analytics/reports/exports/${issued.body.data.manifest.manifestId as string}`)
      .set('Authorization', adminAuthHeader);

    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toContain('text/csv');
    expect(download.headers['x-export-manifest-id']).toBe(issued.body.data.manifest.manifestId);
    expect(download.text).toBe(issued.body.data.payload);
    expect(
      createHash('sha256').update(download.text).digest('hex'),
    ).toBe(issued.body.data.manifest.report.sha256);

    const manifestHeader = JSON.parse(
      decodeURIComponent(String(download.headers['x-export-manifest'])),
    );
    expect(manifestHeader.report.type).toBe('discrepancy_ledger');

    const manifestResponse = await request(app)
      .get(`/api/v1/analytics/reports/exports/${issued.body.data.manifest.manifestId}/manifest`)
      .set('Authorization', adminAuthHeader);
    expect(manifestResponse.status).toBe(200);
    expect(manifestResponse.body.data).toEqual(issued.body.data.manifest);
  });

  it('blocks downloads of admin-only reports for non-admin requesters', async () => {
    const issued = await request(app)
      .post('/api/v1/analytics/reports/exports')
      .set('Authorization', adminAuthHeader)
      .send({ reportType: 'settlement_exceptions', format: 'json', filters: { from, to } });
    expect(issued.status).toBe(201);

    const download = await request(app)
      .get(`/api/v1/analytics/reports/exports/${issued.body.data.manifest.manifestId}`)
      .set('Authorization', authHeader);
    expect(download.status).toBe(403);
  });

  it('returns 404 for unknown manifest ids', async () => {
    const response = await request(app)
      .get(`/api/v1/analytics/reports/exports/${'a'.repeat(64)}`)
      .set('Authorization', adminAuthHeader);

    expect(response.status).toBe(404);
  });

  it('publishes the verification key publicly without private material', async () => {
    const response = await request(app).get('/api/v1/analytics/reports/verification-key');

    expect(response.status).toBe(200);
    expect(response.body.data.schema).toBe('analytics-export-manifest/v1');
    expect(response.body.data.algorithm).toBe('Ed25519');
    expect(response.body.data.publicKeyPem).toContain('BEGIN PUBLIC KEY');
    expect(response.body.data.publicKeyPem).toBe(
      publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    );
    expect(JSON.stringify(response.body)).not.toContain('PRIVATE KEY');
  });

  it('returns 503 when report dependencies fail', async () => {
    mockQuery.mockRejectedValueOnce(new Error('db unavailable'));
    const response = await request(app)
      .post('/api/v1/analytics/reports/exports')
      .set('Authorization', authHeader)
      .send({ reportType: 'protocol_stats', filters: { from, to } });

    expect(response.status).toBe(503);
  });
});
