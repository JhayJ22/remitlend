import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import {
  DataQualityContractService,
  DATA_QUALITY_CONTRACTS,
  dataQualityRegistryDigest,
  type DataQualityQueryFn,
} from '../dataQualityContractService.js';

jest.unstable_mockModule('../../db/connection.js', () => ({
  default: { query: jest.fn() },
  query: jest.fn(),
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
  PoolSaturatedError: class PoolSaturatedError extends Error {},
  TRANSIENT_ERROR_CODES: new Set<string>(),
}));

const NOW = new Date('2026-06-15T12:00:00.000Z');
const mockQuery = jest.fn<DataQualityQueryFn>();

function makeService() {
  return new DataQualityContractService({
    queryFn: mockQuery as DataQualityQueryFn,
    now: () => NOW,
  });
}

type InsertRecord = { contractName: string; passed: boolean; count: number };

function routeQueries(violations: Record<string, number> = {}): InsertRecord[] {
  const inserts: InsertRecord[] = [];
  mockQuery.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql.includes('INSERT INTO data_quality_contract_runs')) {
      inserts.push({
        contractName: String(values[0]),
        passed: Boolean(values[2]),
        count: Number(values[3]),
      });
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO data_quality_contracts')) return { rows: [] };
    if (sql.includes('FROM data_quality_contract_runs')) return { rows: [] };
    for (const [name, n] of Object.entries(violations)) {
      if (sql.includes(`/* dqc:${name} */`)) {
        return { rows: [{ v: String(n) }] };
      }
    }
    return { rows: [{ v: '0' }] };
  });
  return inserts;
}

// ── A. Successful path ───────────────────────────────────────────────────────

describe('A. Successful path', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reports passed=true and zero failures when all contracts pass', async () => {
    routeQueries();
    const report = await makeService().run();
    expect(report.passed).toBe(true);
    expect(report.criticalFailures).toBe(0);
    expect(report.warnings).toBe(0);
    expect(report.results.length).toBe(DATA_QUALITY_CONTRACTS.length);
    expect(report.results.every((r) => r.passed)).toBe(true);
    expect(report.runId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(report.checkedAt).toBe(NOW.toISOString());
  });

  it('assigns a unique runId for each invocation', async () => {
    routeQueries();
    const svc = makeService();
    const r1 = await svc.run();
    const r2 = await svc.run();
    expect(r1.runId).not.toBe(r2.runId);
  });

  it('persists one row per contract per run', async () => {
    const inserts = routeQueries();
    await makeService().run();
    expect(inserts.length).toBe(DATA_QUALITY_CONTRACTS.length);
    expect(inserts.every((i) => i.passed)).toBe(true);
    const names = inserts.map((i) => i.contractName);
    expect(new Set(names).size).toBe(names.length);
  });

  it('every result carries the correct checkType and severity from the registry', async () => {
    routeQueries();
    const report = await makeService().run();
    for (const result of report.results) {
      const def = DATA_QUALITY_CONTRACTS.find((c) => c.name === result.contractName);
      expect(def).toBeDefined();
      expect(result.checkType).toBe(def!.checkType);
      expect(result.severity).toBe(def!.severity);
    }
  });
});

// ── B. Failure detection ─────────────────────────────────────────────────────

describe('B. Failure detection', () => {
  beforeEach(() => jest.clearAllMocks());

  it('detects a critical range violation in loan_history.principal_amount', async () => {
    routeQueries({ 'loan_history.principal_amount.range': 3 });
    const report = await makeService().run();
    expect(report.passed).toBe(false);
    expect(report.criticalFailures).toBe(1);
    const result = report.results.find(
      (r) => r.contractName === 'loan_history.principal_amount.range',
    )!;
    expect(result.passed).toBe(false);
    expect(result.violationCount).toBe(3);
    expect(result.severity).toBe('critical');
    expect(result.detail).toContain('3 violation(s)');
  });

  it('detects uniqueness violations in reconciliation_discrepancies.dedupe_key', async () => {
    routeQueries({ 'reconciliation_discrepancies.dedupe_key.uniqueness': 2 });
    const report = await makeService().run();
    expect(report.passed).toBe(false);
    expect(report.criticalFailures).toBe(1);
  });

  it('detects a critical freshness violation in ledger_checkpoints', async () => {
    routeQueries({ 'ledger_checkpoints.verified.freshness': 1 });
    const report = await makeService().run();
    const result = report.results.find(
      (r) => r.contractName === 'ledger_checkpoints.verified.freshness',
    )!;
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(report.criticalFailures).toBe(1);
  });

  it('records a warning but not critical failure for referential integrity', async () => {
    routeQueries({ 'contract_events.loan_id.referential_integrity': 5 });
    const report = await makeService().run();
    expect(report.passed).toBe(true);
    expect(report.criticalFailures).toBe(0);
    expect(report.warnings).toBe(1);
    const result = report.results.find(
      (r) => r.contractName === 'contract_events.loan_id.referential_integrity',
    )!;
    expect(result.severity).toBe('warning');
  });

  it('accumulates multiple critical failures correctly', async () => {
    routeQueries({
      'loan_history.loan_id.nullability': 1,
      'loan_history.principal_amount.range': 4,
      'reconciliation_discrepancies.amounts.range': 2,
    });
    const report = await makeService().run();
    expect(report.passed).toBe(false);
    expect(report.criticalFailures).toBe(3);
  });

  it('records a failed result when a check throws — does not abort the run', async () => {
    mockQuery.mockImplementation(async (sql: string, values: unknown[]) => {
      if (sql.includes('INSERT INTO data_quality_contract_runs')) return { rows: [] };
      if (sql.includes('/* dqc:loan_history.principal_amount.range */')) {
        throw new Error('relation does not exist');
      }
      return { rows: [{ v: '0' }] };
    });
    const report = await makeService().run();
    const errored = report.results.find(
      (r) => r.contractName === 'loan_history.principal_amount.range',
    )!;
    expect(errored.passed).toBe(false);
    expect(errored.violationCount).toBe(0);
    expect(errored.detail).toContain('loan_history.principal_amount.range');
    // Other contracts still run
    expect(
      report.results.filter(
        (r) => r.contractName !== 'loan_history.principal_amount.range' && r.passed,
      ).length,
    ).toBeGreaterThan(0);
  });
});

// ── C. assertNoBlockingFailures ──────────────────────────────────────────────

describe('C. assertNoBlockingFailures', () => {
  beforeEach(() => jest.clearAllMocks());

  it('resolves silently when all blocking contracts pass', async () => {
    routeQueries();
    const svc = makeService();
    for (const rt of ['protocol_stats', 'settlement_exceptions', 'discrepancy_ledger'] as const) {
      await expect(svc.assertNoBlockingFailures(rt)).resolves.toBeUndefined();
    }
  });

  it('throws AppError 503 when a critical contract blocking protocol_stats fails', async () => {
    routeQueries({ 'loan_history.principal_amount.range': 2 });
    await expect(makeService().assertNoBlockingFailures('protocol_stats')).rejects.toMatchObject({
      statusCode: 503,
      message: expect.stringContaining('loan_history.principal_amount.range'),
    });
  });

  it('throws 503 for all report types when ledger freshness fails', async () => {
    routeQueries({ 'ledger_checkpoints.verified.freshness': 1 });
    const svc = makeService();
    for (const rt of ['protocol_stats', 'settlement_exceptions', 'discrepancy_ledger'] as const) {
      await expect(svc.assertNoBlockingFailures(rt)).rejects.toMatchObject({ statusCode: 503 });
    }
  });

  it('does NOT throw when only warnings fail', async () => {
    routeQueries({
      'loan_history.interest_rate_bps.range': 1,
      'loan_history.freshness': 1,
    });
    await expect(
      makeService().assertNoBlockingFailures('protocol_stats'),
    ).resolves.toBeUndefined();
  });

  it('runs only contracts relevant to the requested report type', async () => {
    const calledSqls: string[] = [];
    mockQuery.mockImplementation(async (sql: string) => {
      calledSqls.push(sql);
      if (sql.includes('INSERT INTO data_quality_contract_runs')) return { rows: [] };
      return { rows: [{ v: '0' }] };
    });
    await makeService().assertNoBlockingFailures('settlement_exceptions');
    const relevantNames = DATA_QUALITY_CONTRACTS.filter((c) =>
      c.blocksReportTypes.includes('settlement_exceptions'),
    ).map((c) => c.name);
    const checkSqls = calledSqls.filter((s) => !s.includes('INSERT'));
    for (const sql of checkSqls) {
      const matched = relevantNames.some((n) => sql.includes(`/* dqc:${n} */`));
      expect(matched).toBe(true);
    }
  });
});

// ── D. Persistence — append-only ─────────────────────────────────────────────

describe('D. Persistence', () => {
  beforeEach(() => jest.clearAllMocks());

  it('two runs produce two separate rows per contract (no upsert)', async () => {
    const inserts = routeQueries();
    const svc = makeService();
    await svc.run();
    await svc.run();
    expect(inserts.length).toBe(DATA_QUALITY_CONTRACTS.length * 2);
  });

  it('records the correct violation_count in the persisted row', async () => {
    const inserts = routeQueries({ 'loan_history.principal_amount.range': 7 });
    await makeService().run();
    const persisted = inserts.find(
      (i) => i.contractName === 'loan_history.principal_amount.range',
    );
    expect(persisted).toBeDefined();
    expect(persisted!.passed).toBe(false);
    expect(persisted!.count).toBe(7);
  });

  it('continues the run when persistence throws', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO data_quality_contract_runs')) throw new Error('DB down');
      return { rows: [{ v: '0' }] };
    });
    const report = await makeService().run();
    expect(report.passed).toBe(true);
  });
});

// ── E. Dependency failure ─────────────────────────────────────────────────────

describe('E. Dependency failure', () => {
  beforeEach(() => jest.clearAllMocks());

  it('fails all contracts closed when every query throws — never throws itself', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));
    const report = await makeService().run();
    expect(report.results.every((r) => !r.passed)).toBe(true);
    expect(report.criticalFailures).toBeGreaterThan(0);
    expect(report.runId).toBeDefined();
  });

  it('assertNoBlockingFailures throws 503 when DB is unavailable', async () => {
    mockQuery.mockRejectedValue(new Error('timeout'));
    await expect(
      makeService().assertNoBlockingFailures('protocol_stats'),
    ).rejects.toMatchObject({ statusCode: 503 });
  });
});

// ── F. Selective run ──────────────────────────────────────────────────────────

describe('F. Selective run', () => {
  beforeEach(() => jest.clearAllMocks());

  it('runs only the named contracts when contractNames is supplied', async () => {
    routeQueries();
    const subset = ['loan_history.loan_id.nullability', 'contract_events.event_id.uniqueness'];
    const report = await makeService().run(subset);
    expect(report.results.length).toBe(2);
    expect(report.results.map((r) => r.contractName).sort()).toEqual(subset.sort());
  });

  it('returns an empty result set for an unrecognised contract name', async () => {
    routeQueries();
    const report = await makeService().run(['not.a.real.contract']);
    expect(report.results.length).toBe(0);
    expect(report.passed).toBe(true);
  });
});

// ── G. Registry integrity ─────────────────────────────────────────────────────

describe('G. Registry integrity', () => {
  it('every contract has required fields with valid check types and severities', () => {
    for (const c of DATA_QUALITY_CONTRACTS) {
      expect(c.name).toBeTruthy();
      expect(c.table).toBeTruthy();
      expect(['nullability', 'uniqueness', 'referential_integrity', 'range', 'freshness']).toContain(
        c.checkType,
      );
      expect(['info', 'warning', 'critical']).toContain(c.severity);
      expect(c.sql).toMatch(/\/\* dqc:/);
      expect(Array.isArray(c.blocksReportTypes)).toBe(true);
    }
  });

  it('every contract name is unique', () => {
    const names = DATA_QUALITY_CONTRACTS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('blocksReportTypes only contains valid report type strings', () => {
    const valid = new Set(['protocol_stats', 'settlement_exceptions', 'discrepancy_ledger']);
    for (const c of DATA_QUALITY_CONTRACTS) {
      for (const rt of c.blocksReportTypes) {
        expect(valid).toContain(rt);
      }
    }
  });

  it('every critical contract SQL embeds its own name as a dqc comment', () => {
    for (const c of DATA_QUALITY_CONTRACTS.filter((x) => x.severity === 'critical')) {
      expect(c.sql).toContain(`/* dqc:${c.name} */`);
    }
  });

  it('the registry digest is a stable 64-char hex', () => {
    const d = dataQualityRegistryDigest();
    expect(d).toMatch(/^[a-f0-9]{64}$/);
    expect(dataQualityRegistryDigest()).toBe(d);
  });

  it('only critical contracts appear in blocksReportTypes', () => {
    for (const c of DATA_QUALITY_CONTRACTS) {
      if (c.blocksReportTypes.length > 0) {
        expect(c.severity).toBe('critical');
      }
    }
  });
});

// ── H. Registry sync ──────────────────────────────────────────────────────────

describe('H. Registry sync', () => {
  beforeEach(() => jest.clearAllMocks());

  it('syncs without throwing', async () => {
    routeQueries();
    await expect(makeService().syncRegistry()).resolves.toBeUndefined();
  });

  it('issues one upsert per contract', async () => {
    const upserts: string[] = [];
    mockQuery.mockImplementation(async (sql: string, values: unknown[]) => {
      if (sql.includes('INSERT INTO data_quality_contracts')) upserts.push(String(values[0]));
      return { rows: [] };
    });
    await makeService().syncRegistry();
    expect(upserts.length).toBe(DATA_QUALITY_CONTRACTS.length);
    expect(new Set(upserts).size).toBe(DATA_QUALITY_CONTRACTS.length);
  });
});
