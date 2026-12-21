import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import {
  DataFreshnessTrackingService,
  FRESHNESS_OBJECTIVES,
  FRESHNESS_TRACKING_VERSION,
  DATA_CLASSES,
  type FreshnessQueryFn,
  type DataClass,
} from '../dataFreshnessTrackingService.js';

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
const mockQuery = jest.fn<FreshnessQueryFn>();

function makeService() {
  return new DataFreshnessTrackingService({
    queryFn: mockQuery as FreshnessQueryFn,
    now: () => NOW,
  });
}

// ── A. Successful path — fresh data ──────────────────────────────────────────

describe('A. Successful path — fresh data', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns status=fresh when both delays are within objectives', async () => {
    // Both lags well within the 300s objective for loans
    mockQuery.mockResolvedValue({
      rows: [{ source_lag_seconds: 30, active_lag_seconds: 10 }],
    });

    const report = await makeService().measureFreshness('loans');

    expect(report.status).toBe('fresh');
    expect(report.delays?.sourceToProjectionSeconds).toBe(30);
    expect(report.delays?.projectionToApiSeconds).toBe(10);
    expect(report.dataClass).toBe('loans');
    expect(report.version).toBe(FRESHNESS_TRACKING_VERSION);
    expect(typeof report.statusReason).toBe('string');
    expect(report.statusReason.length).toBeGreaterThan(0);
    expect(report.objective).toBe(FRESHNESS_OBJECTIVES['loans']);
    expect(report.trackedAt).toBe(NOW.toISOString());
  });

  it('measureAllFreshness returns fresh overall when all classes are fresh', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ source_lag_seconds: 10, active_lag_seconds: 5 }],
    });

    const agg = await makeService().measureAllFreshness();

    expect(agg.overallStatus).toBe('fresh');
    expect(agg.staleCount).toBe(0);
    expect(agg.unavailableCount).toBe(0);
    expect(agg.errorCount).toBe(0);
    expect(agg.dataClassCount).toBe(DATA_CLASSES.length);
    expect(agg.reports.length).toBe(DATA_CLASSES.length);
  });
});

// ── B. Stale detection ────────────────────────────────────────────────────────

describe('B. Stale detection', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns status=stale when source-to-projection lag exceeds objective', async () => {
    // loans objective is 300s; return 400s lag
    mockQuery.mockResolvedValue({
      rows: [{ source_lag_seconds: 400, active_lag_seconds: 20 }],
    });

    const report = await makeService().measureFreshness('loans');

    expect(report.status).toBe('stale');
    expect(report.statusReason).toMatch(/400/);
    expect(report.statusReason).toMatch(/300/);
  });

  it('returns status=stale when projection-to-API lag exceeds objective', async () => {
    // loans projToApiMax is 60s; source lag is fine but active lag is 120s
    mockQuery.mockResolvedValue({
      rows: [{ source_lag_seconds: 50, active_lag_seconds: 120 }],
    });

    const report = await makeService().measureFreshness('loans');

    expect(report.status).toBe('stale');
    expect(report.statusReason).toMatch(/120/);
  });

  it('overallStatus is stale when any data class is stale', async () => {
    let callCount = 0;
    mockQuery.mockImplementation(async () => {
      callCount++;
      // Make the first class (ledger_checkpoints) stale, rest fresh
      return callCount === 1
        ? { rows: [{ source_lag_seconds: 9999, active_lag_seconds: 9999 }] }
        : { rows: [{ source_lag_seconds: 10, active_lag_seconds: 5 }] };
    });

    const agg = await makeService().measureAllFreshness();

    expect(agg.overallStatus).toBe('stale');
    expect(agg.staleCount).toBeGreaterThanOrEqual(1);
  });
});

// ── C. Unavailable detection ──────────────────────────────────────────────────

describe('C. Unavailable — empty table, not zero lag', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns status=unavailable (not fresh) when query returns null lags', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ source_lag_seconds: null, active_lag_seconds: null }],
    });

    const report = await makeService().measureFreshness('loans');

    expect(report.status).toBe('unavailable');
    expect(report.delays).toBeNull();
    expect(report.statusReason).toMatch(/not a zero-lag reading|No data available|No rows exist/);
  });

  it('returns status=unavailable when no rows returned at all', async () => {
    mockQuery.mockResolvedValue({ rows: [] });

    const report = await makeService().measureFreshness('remittances');

    expect(report.status).toBe('unavailable');
    expect(report.delays).toBeNull();
  });

  it('overallStatus is unavailable (not fresh) when all classes have no data', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ source_lag_seconds: null, active_lag_seconds: null }],
    });

    const agg = await makeService().measureAllFreshness();

    expect(agg.overallStatus).toBe('unavailable');
    expect(agg.unavailableCount).toBe(DATA_CLASSES.length);
    // Confirm it is NOT fresh — the core requirement of #736
    expect(agg.overallStatus).not.toBe('fresh');
  });
});

// ── D. Error handling ─────────────────────────────────────────────────────────

describe('D. Error handling — query failures', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns status=error (not throw) when the query fails', async () => {
    mockQuery.mockRejectedValue(new Error('DB connection lost'));

    const report = await makeService().measureFreshness('payments');

    expect(report.status).toBe('error');
    expect(report.delays).toBeNull();
    expect(report.statusReason).toMatch(/failed|check service logs/i);
  });

  it('overallStatus is error when any class query fails', async () => {
    let callCount = 0;
    mockQuery.mockImplementation(async () => {
      callCount++;
      if (callCount === 1) throw new Error('timeout');
      return { rows: [{ source_lag_seconds: 10, active_lag_seconds: 5 }] };
    });

    const agg = await makeService().measureAllFreshness();

    expect(agg.overallStatus).toBe('error');
    expect(agg.errorCount).toBeGreaterThanOrEqual(1);
  });

  it('measureAllFreshness never throws even if all queries fail', async () => {
    mockQuery.mockRejectedValue(new Error('total failure'));

    await expect(makeService().measureAllFreshness()).resolves.toBeDefined();
  });
});

// ── E. Objectives and status priority ────────────────────────────────────────

describe('E. Objectives registry', () => {
  it('every DATA_CLASS has a registered objective', () => {
    for (const dc of DATA_CLASSES) {
      expect(FRESHNESS_OBJECTIVES[dc]).toBeDefined();
      expect(FRESHNESS_OBJECTIVES[dc].sourceToProjMaxSeconds).toBeGreaterThan(0);
      expect(FRESHNESS_OBJECTIVES[dc].projToApiMaxSeconds).toBeGreaterThan(0);
      expect(FRESHNESS_OBJECTIVES[dc].rationale.length).toBeGreaterThan(0);
    }
  });

  it('listObjectives returns one entry per data class', () => {
    const objs = makeService().listObjectives();
    expect(objs.length).toBe(DATA_CLASSES.length);
    expect(new Set(objs.map((o) => o.dataClass)).size).toBe(DATA_CLASSES.length);
  });

  it('error beats stale beats unavailable in overallStatus', async () => {
    // Three classes: error, stale, unavailable — expect overall=error
    let callCount = 0;
    mockQuery.mockImplementation(async () => {
      callCount++;
      if (callCount === 1) throw new Error('db error');
      if (callCount === 2)
        return { rows: [{ source_lag_seconds: 9999, active_lag_seconds: 9999 }] };
      return { rows: [{ source_lag_seconds: null, active_lag_seconds: null }] };
    });

    const agg = await makeService().measureAllFreshness();
    expect(agg.overallStatus).toBe('error');
  });
});

// ── F. Validation ─────────────────────────────────────────────────────────────

describe('F. Input validation', () => {
  it('throws AppError for an unknown data class in measureFreshness', async () => {
    await expect(
      makeService().measureFreshness('nonexistent' as DataClass),
    ).rejects.toThrow();
  });

  it('throws AppError for an unknown data class in getMeasurementHistory', async () => {
    await expect(
      makeService().getMeasurementHistory('nonexistent' as DataClass),
    ).rejects.toThrow();
  });
});

// ── G. Persistence ────────────────────────────────────────────────────────────

describe('G. Persistence', () => {
  beforeEach(() => jest.clearAllMocks());

  it('persistReport inserts a row and fails open on error', async () => {
    // Success path
    mockQuery.mockResolvedValue({ rows: [] });

    const svc = makeService();
    const report = await svc.measureFreshness('loans');
    // measureFreshness itself calls queryFn once
    jest.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [] });
    await expect(svc.persistReport(report)).resolves.toBeUndefined();
    expect(mockQuery).toHaveBeenCalledTimes(1);

    // Error path — must not throw
    jest.clearAllMocks();
    mockQuery.mockRejectedValue(new Error('insert failed'));
    await expect(svc.persistReport(report)).resolves.toBeUndefined();
  });

  it('runAndPersistAll calls persistReport for every class', async () => {
    // measurement queries return fresh data
    mockQuery.mockResolvedValue({ rows: [{ source_lag_seconds: 10, active_lag_seconds: 5 }] });

    const agg = await makeService().runAndPersistAll();
    // Each class: 1 measurement query + 1 insert = 2 calls × 6 classes = 12
    expect(mockQuery).toHaveBeenCalledTimes(DATA_CLASSES.length * 2);
    expect(agg.dataClassCount).toBe(DATA_CLASSES.length);
  });

  it('getLatestPersistedMeasurements delegates to the query layer', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ data_class: 'loans', status: 'fresh', tracked_at: NOW.toISOString() }],
    });

    const rows = await makeService().getLatestPersistedMeasurements();
    expect(rows.length).toBe(1);
    expect((rows[0] as Record<string, unknown>)['data_class']).toBe('loans');
  });

  it('getMeasurementHistory caps limit at 200', async () => {
    mockQuery.mockResolvedValue({ rows: [] });

    await makeService().getMeasurementHistory('loans', 5000);
    const call = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(call[1]).toContain(200); // limit capped
  });
});
