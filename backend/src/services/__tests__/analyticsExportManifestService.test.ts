import { createHash, generateKeyPairSync } from 'node:crypto';
import { jest } from '@jest/globals';
import {
  AnalyticsExportService,
  type AnalyticsExportQueryFn,
} from '../analyticsExportService.js';
import {
  AnalyticsExportManifestService,
  verifyAnalyticsExportIntegrity,
} from '../analyticsExportManifestService.js';
import type { ProtocolStats, ExceptionSummary } from '../analyticsService.js';
import { computeProtocolStats, computeExceptionSummary } from '../analyticsService.js';

// Mock heavy infrastructure so this unit test has no real DB/Redis/Soroban deps.
jest.unstable_mockModule('../../db/connection.js', () => ({
  default: { query: jest.fn() },
  query: jest.fn(),
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
  PoolSaturatedError: class PoolSaturatedError extends Error {},
  TRANSIENT_ERROR_CODES: new Set<string>(),
}));

jest.unstable_mockModule('../../services/cacheService.js', () => ({
  cacheService: {
    get: jest.fn<() => Promise<null>>().mockResolvedValue(null),
    set: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    delete: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

// Prevent the real analyticsService from pulling in soroban metrics
jest.unstable_mockModule('../analyticsService.js', () => ({
  ANALYTICS_BUCKETS: ['day', 'week', 'month'],
  computeProtocolStats: jest.fn<typeof computeProtocolStats>(),
  computeExceptionSummary: jest.fn<typeof computeExceptionSummary>(),
}));

// Prevent duplicate gauge registration in metrics.ts (upstream bug: gauge defined twice).
const mockGauge = { set: jest.fn(), inc: jest.fn(), dec: jest.fn(), observe: jest.fn(), reset: jest.fn() };
jest.unstable_mockModule('../../middleware/metrics.js', () =>
  new Proxy({}, { get: () => mockGauge }),
);

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const NOW = new Date('2026-06-15T12:00:00.000Z');

const STATS: ProtocolStats = {
  from: '2026-05-16T12:00:00.000Z',
  to: '2026-06-15T12:00:00.000Z',
  bucket: 'day',
  loansByStatus: { active: 3, defaulted: 1 },
  volumeByBucket: [
    { timestamp: '2026-06-01T00:00:00.000Z', totalOriginated: '100000000', totalRepaid: '10000000' },
  ],
  defaultRateByCorridor: { 'USD-PHP': 0.25 },
  scoreDistribution: [{ bucket: '300-499', count: 2 }],
};

const EXCEPTIONS: ExceptionSummary = {
  from: STATS.from,
  to: STATS.to,
  totalOpen: 1,
  totalResolved: 0,
  totalCritical: 1,
  bySource: [{ source: 'loan_principal', ageBucket: '0-24h', open: 1, resolved: 0, critical: 1 }],
  recent: [
    {
      id: 7,
      subjectRef: 'loan:42',
      source: 'loan_principal',
      severity: 'critical',
      status: 'open',
      detectedAt: '2026-06-15T11:00:00.000Z',
    },
  ],
};

interface HarnessOptions {
  stats?: ProtocolStats;
  exceptions?: ExceptionSummary;
  failQueryOn?: RegExp;
  privateKeyPem?: string;
  maxBytes?: number;
}

interface Harness {
  service: AnalyticsExportManifestService;
  inserts: unknown[][];
  stored: Map<string, Record<string, unknown>>;
  queries: string[];
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const inserts: unknown[][] = [];
  const stored = new Map<string, Record<string, unknown>>();
  const queries: string[] = [];

  const queryFn: AnalyticsExportQueryFn = async (text, values) => {
    queries.push(text);
    if (options.failQueryOn && options.failQueryOn.test(text)) {
      throw new Error('database down');
    }
    if (text.includes('INSERT INTO analytics_export_manifests')) {
      inserts.push(values);
      stored.set(String(values[0]), {
        manifest_id: values[0],
        report_type: values[2],
        requester_hash: values[6],
        content_type: values[9],
        filename: values[10],
        export_payload: values[11],
        manifest_json: values[12],
      });
      return { rows: [] };
    }
    if (text.includes('FROM analytics_export_manifests')) {
      const row = stored.get(String(values[0]));
      return { rows: row ? [row] : [] };
    }
    if (text.includes('FROM ledger_checkpoints')) {
      return { rows: [{ latest: '1200', suspect: 0 }] };
    }
    if (text.includes('FROM contract_events')) {
      return { rows: [{ latest: '1198' }] };
    }
    if (text.includes('CURRENT_TIMESTAMP')) {
      return { rows: [{ snapshot_at: NOW.toISOString() }] };
    }
    if (text.includes('FROM reconciliation_discrepancies') && text.includes('discrepancy_class')) {
      return {
        rows: [
          {
            id: 9,
            subject_ref: 'loan:42',
            discrepancy_class: 'pool_balance',
            contract_value: '1000000007',
            db_value: '1000000006',
            severity: 'critical',
            status: 'open',
            detected_at: NOW,
          },
        ],
      };
    }
    return { rows: [] };
  };

  const generator = new AnalyticsExportService({
    queryFn,
    now: () => NOW,
    maxBytes: options.maxBytes,
    computeStats: (async () => options.stats ?? STATS) as typeof computeProtocolStats,
    computeExceptions: (async () => options.exceptions ?? EXCEPTIONS) as typeof computeExceptionSummary,
  });

  const service = new AnalyticsExportManifestService({
    privateKeyPem: options.privateKeyPem ?? privateKeyPem,
    keyId: 'analytics-test-key',
    pepper: 'analytics-test-pepper',
    queryFn,
    generator,
    now: () => NOW,
  });

  return { service, inserts, stored, queries };
}

const WINDOW = {
  from: '2026-05-16T12:00:00.000Z',
  to: '2026-06-15T12:00:00.000Z',
};

describe('AnalyticsExportManifestService', () => {
  it('issues a signed manifest binding lineage, money units, redaction, and exact bytes', async () => {
    const harness = makeHarness();
    const issued = await harness.service.issueExport(
      { reportType: 'settlement_exceptions', format: 'csv', filters: WINDOW },
      { publicKey: 'GREQUESTER', role: 'admin' },
    );

    const manifest = issued.manifest;
    expect(manifest.schema).toBe('analytics-export-manifest/v1');
    expect(manifest.manifestId).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.report.type).toBe('settlement_exceptions');
    expect(manifest.report.format).toBe('csv');
    expect(manifest.report.filters.from).toBe(WINDOW.from);
    expect(manifest.report.filters.to).toBe(WINDOW.to);
    expect(manifest.report.sha256).toBe(
      createHash('sha256').update(issued.payload).digest('hex'),
    );
    expect(manifest.report.generatedAt).toBe(NOW.toISOString());
    expect(manifest.verification.keyId).toBe('analytics-test-key');

    const sources = manifest.lineage.sourceCheckpoints.map((s) => s.source);
    expect(sources).toEqual([
      'ledger_checkpoints',
      'contract_events',
      'postgres',
      'reconciliation_discrepancies',
    ]);
    expect(
      manifest.lineage.sourceCheckpoints.find((s) => s.source === 'ledger_checkpoints')?.checkpoint,
    ).toBe('ledger:1200');
    expect(manifest.lineage.moneyUnits.unit).toBe('stroops');
    expect(manifest.lineage.moneyUnits.scale).toBe(7);
    expect(manifest.lineage.moneyUnits.amountFields).toEqual([]);
    expect(manifest.lineage.redactionPolicy.policyId).toBe('subject-hash/v1');

    // Subject references are pseudonymised, never exported raw.
    expect(issued.payload).not.toContain('loan:42');
    // The pseudonym column in the CSV is a 64-char hex string
    expect(issued.payload).toMatch(/,[0-9a-f]{64},/);
    expect(JSON.stringify(manifest)).not.toContain('GREQUESTER');
    expect(JSON.stringify(manifest)).not.toContain(privateKeyPem);

    const result = verifyAnalyticsExportIntegrity(manifest, issued.payload, publicKeyPem);
    expect(result).toEqual({ signatureValid: true, digestMatches: true, valid: true });
  });

  it('exports protocol stats with exact integer money fields and aggregate-only redaction', async () => {
    const harness = makeHarness();
    const issued = await harness.service.issueExport(
      { reportType: 'protocol_stats', format: 'csv', filters: { ...WINDOW, bucket: 'day' } },
      { publicKey: 'GREQUESTER', role: 'borrower' },
    );

    expect(issued.contentType).toContain('text/csv');
    expect(issued.payload).toContain('section,label,value,value2');
    expect(issued.payload).toContain('volumeByBucket,2026-06-01T00:00:00.000Z,100000000,10000000');
    expect(issued.manifest.report.rowCount).toBe(5);
    expect(issued.manifest.lineage.moneyUnits.representation).toBe('integer-strings');
    expect(issued.manifest.lineage.moneyUnits.amountFields).toContain('volumeByBucket[].totalOriginated');
    expect(issued.manifest.lineage.redactionPolicy.policyId).toBe('aggregate-only/v1');
    expect(
      issued.manifest.lineage.sourceCheckpoints.find((s) => s.source === 'loan_history'),
    ).toBeDefined();
  });

  it('exports the discrepancy ledger with hashed subjects and integer value strings', async () => {
    const harness = makeHarness();
    const issued = await harness.service.issueExport(
      { reportType: 'discrepancy_ledger', format: 'json', filters: WINDOW },
      { publicKey: 'GREQUESTER', role: 'admin' },
    );

    expect(issued.contentType).toContain('application/json');
    const rows = JSON.parse(issued.payload) as Array<Record<string, string>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.subjectHash).toMatch(/^[a-f0-9]{64}$/);
    expect(rows[0]!.subjectHash).not.toBe('loan:42');
    expect(rows[0]!.expectedValue).toBe('1000000007');
    expect(rows[0]!.actualValue).toBe('1000000006');
    expect(issued.manifest.lineage.moneyUnits.amountFields).toEqual([
      'expectedValue',
      'actualValue',
    ]);
  });

  it('detects tampered payload bytes using only the public key', async () => {
    const harness = makeHarness();
    const issued = await harness.service.issueExport(
      { reportType: 'protocol_stats', format: 'csv', filters: WINDOW },
      { publicKey: 'GREQUESTER', role: 'borrower' },
    );

    const result = verifyAnalyticsExportIntegrity(
      issued.manifest,
      issued.payload.replace('100000000', '999999999'),
      publicKeyPem,
    );
    expect(result.signatureValid).toBe(true);
    expect(result.digestMatches).toBe(false);
    expect(result.valid).toBe(false);
  });

  it('detects tampered manifest fields', async () => {
    const harness = makeHarness();
    const issued = await harness.service.issueExport(
      { reportType: 'protocol_stats', format: 'csv', filters: WINDOW },
      { publicKey: 'GREQUESTER', role: 'borrower' },
    );
    const tampered = {
      ...issued.manifest,
      report: { ...issued.manifest.report, rowCount: 999 },
    };

    const result = verifyAnalyticsExportIntegrity(tampered, issued.payload, publicKeyPem);
    expect(result.signatureValid).toBe(false);
    expect(result.valid).toBe(false);
  });

  it('is idempotent for a repeated request while the data is unchanged', async () => {
    const harness = makeHarness();
    const input = {
      reportType: 'protocol_stats' as const,
      format: 'csv' as const,
      filters: WINDOW,
    };
    const first = await harness.service.issueExport(input, { publicKey: 'GREQUESTER', role: 'borrower' });
    const second = await harness.service.issueExport(input, { publicKey: 'GREQUESTER', role: 'borrower' });

    expect(second.manifest).toEqual(first.manifest);
    expect(second.payload).toBe(first.payload);
    expect(harness.inserts).toHaveLength(1);
  });

  it('rejects invalid and future filter windows without signing', async () => {
    const harness = makeHarness();
    const requester = { publicKey: 'GREQUESTER', role: 'borrower' };
    await expect(
      harness.service.issueExport(
        { reportType: 'protocol_stats', format: 'csv', filters: { from: WINDOW.to, to: WINDOW.from } },
        requester,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      harness.service.issueExport(
        {
          reportType: 'protocol_stats',
          format: 'csv',
          filters: {
            from: '2020-01-01T00:00:00.000Z',
            to: '2026-12-31T00:00:00.000Z',
          },
        },
        requester,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      harness.service.issueExport(
        {
          reportType: 'protocol_stats',
          format: 'csv',
          filters: {
            from: NOW.toISOString(),
            to: new Date(NOW.getTime() + 10 * 60_000).toISOString(),
          },
        },
        requester,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(harness.inserts).toHaveLength(0);
  });

  it('enforces the per-report authorization floor at issuance', async () => {
    const harness = makeHarness();
    await expect(
      harness.service.issueExport(
        { reportType: 'settlement_exceptions', format: 'csv', filters: WINDOW },
        { publicKey: 'GREQUESTER', role: 'borrower' },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    // A principal with a publicKey but no role passes the publicKey check and hits the role check → 403
    await expect(
      harness.service.issueExport(
        { reportType: 'discrepancy_ledger', format: 'csv', filters: WINDOW },
        { publicKey: 'GREQUESTER' },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('fails closed when lineage capture hits a dependency failure', async () => {
    const harness = makeHarness({ failQueryOn: /ledger_checkpoints/ });
    await expect(
      harness.service.issueExport(
        { reportType: 'protocol_stats', format: 'csv', filters: WINDOW },
        { publicKey: 'GREQUESTER', role: 'borrower' },
      ),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(harness.inserts).toHaveLength(0);
  });

  it('fails closed when report computation hits a dependency failure', async () => {
    const statsBoom = async () => {
      throw new Error('analytics db down');
    };
    const inserts: unknown[][] = [];
    const queryFn: AnalyticsExportQueryFn = async () => ({ rows: [] });
    const generator = new AnalyticsExportService({
      queryFn,
      now: () => NOW,
      computeStats: statsBoom as never,
      computeExceptions: statsBoom as never,
    });
    const service = new AnalyticsExportManifestService({
      privateKeyPem,
      keyId: 'analytics-test-key',
      pepper: 'analytics-test-pepper',
      queryFn,
      generator,
      now: () => NOW,
    });

    await expect(
      service.issueExport(
        { reportType: 'protocol_stats', format: 'csv', filters: WINDOW },
        { publicKey: 'GREQUESTER', role: 'borrower' },
      ),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(inserts).toHaveLength(0);
  });

  it('fails closed when the persistence registry is unavailable', async () => {
    const harness = makeHarness({ failQueryOn: /INSERT INTO analytics_export_manifests/ });
    await expect(
      harness.service.issueExport(
        { reportType: 'protocol_stats', format: 'csv', filters: WINDOW },
        { publicKey: 'GREQUESTER', role: 'borrower' },
      ),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it('fails closed when no valid signing key is configured', async () => {
    const harness = makeHarness({ privateKeyPem: 'not-a-pem' });
    expect(harness.service.isConfigured()).toBe(false);
    await expect(
      harness.service.issueExport(
        { reportType: 'protocol_stats', format: 'csv', filters: WINDOW },
        { publicKey: 'GREQUESTER', role: 'borrower' },
      ),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it('binds the manifest to the authenticated requester and enforces download access', async () => {
    const harness = makeHarness();
    const first = await harness.service.issueExport(
      { reportType: 'protocol_stats', format: 'csv', filters: WINDOW },
      { publicKey: 'GREQUESTER_A', role: 'borrower' },
    );
    const second = await harness.service.issueExport(
      { reportType: 'protocol_stats', format: 'csv', filters: WINDOW },
      { publicKey: 'GREQUESTER_B', role: 'borrower' },
    );

    expect(first.manifest.requesterHash).not.toBe(second.manifest.requesterHash);
    expect(first.manifest.manifestId).not.toBe(second.manifest.manifestId);

    const downloaded = await harness.service.getExport(first.manifest.manifestId, {
      publicKey: 'GREQUESTER_A',
      role: 'borrower',
    });
    expect(downloaded.payload).toBe(first.payload);
    expect(downloaded.manifest.manifestId).toBe(first.manifest.manifestId);

    await expect(
      harness.service.getExport(first.manifest.manifestId, { publicKey: 'GOTHER', role: 'admin' }),
    ).resolves.toMatchObject({ reportType: 'protocol_stats' });

    const adminOnly = await harness.service.issueExport(
      { reportType: 'settlement_exceptions', format: 'csv', filters: WINDOW },
      { publicKey: 'GADMIN', role: 'admin' },
    );
    await expect(
      harness.service.getExport(adminOnly.manifest.manifestId, { publicKey: 'GOTHER', role: 'borrower' }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      harness.service.getExport('f'.repeat(64), { publicKey: 'GADMIN', role: 'admin' }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      harness.service.getExport('not-hex', { publicKey: 'GADMIN', role: 'admin' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('rejects payloads beyond the configured byte cap', async () => {
    const harness = makeHarness({ maxBytes: 8 });
    await expect(
      harness.service.issueExport(
        { reportType: 'protocol_stats', format: 'csv', filters: WINDOW },
        { publicKey: 'GREQUESTER', role: 'borrower' },
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});
