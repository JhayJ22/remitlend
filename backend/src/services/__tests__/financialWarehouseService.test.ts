import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import {
  FinancialWarehouseService,
  ReconciliationDriftError,
  WAREHOUSE_MODEL_VERSION,
  POOL_POSITION_EVENT_TYPES,
  type WarehouseQueryFn,
} from '../financialWarehouseService.js';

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
const FROM = new Date('2026-05-01T00:00:00.000Z');
const TO = new Date('2026-06-01T00:00:00.000Z');

const mockQuery = jest.fn<WarehouseQueryFn>();

function makeService() {
  return new FinancialWarehouseService({
    queryFn: mockQuery as unknown as WarehouseQueryFn,
    now: () => NOW,
  });
}

// ── Shared mock helpers ───────────────────────────────────────────────────────

const mockCheckpoint = (suspectCount = 0, latestLedger = '100') => ({
  rows: [{ latest_ledger: latestLedger, suspect_count: suspectCount }],
});
const mockSnapshot = () => ({ rows: [{ snapshot_at: NOW.toISOString() }] });
const mockReconciliation = (total = '0') => ({ rows: [{ total }] });

/** Central router replicating the service's query dispatch by SQL shape. */
function routeWarehouseSql(sql: string): { rows: Array<Record<string, unknown>> } {
  // Lineage: ledger checkpoint window
  if (sql.includes('ledger_checkpoints') && sql.includes('suspect_count')) {
    return mockCheckpoint();
  }
  if (sql.includes('CURRENT_TIMESTAMP')) return mockSnapshot();
  if (sql.includes('warehouse_reconciliation_checkpoints')) {
    // Default: no checkpoint recorded yet (first deploy) → lineage unverified.
    return { rows: [] };
  }

  // ── Loan snapshot queries ────────────────────────────────────────────────
  if (sql.includes('FROM loan_history l') && sql.includes('latest_score')) {
    return {
      rows: [
        {
          loan_id: 'L1',
          borrower_key: 'GBORROWER1',
          principal_amount_stroops: '300000',
          principal_paid_stroops: '200000',
          interest_paid_stroops: '10000',
          interest_rate_bps: 500,
          status: 'active',
          originated_at: FROM.toISOString(),
          updated_at: FROM.toISOString(),
          corridor: 'USD-NGN',
          latest_score: 720,
        },
      ],
    };
  }
  if (sql.includes('GROUP BY status')) {
    return { rows: [{ status: 'active', count: 1, total_stroops: '300000' }] };
  }
  if (sql.includes('COALESCE(r.corridor')) {
    return { rows: [{ corridor: 'USD-NGN', count: 1, default_rate: 0.0 }] };
  }

  // ── Payment snapshot queries ─────────────────────────────────────────────
  if (sql.includes('occurred_at')) {
    return {
      rows: [
        {
          event_id: 'E1',
          loan_id: 'L1',
          borrower_key: 'GBORROWER1',
          amount_stroops: '150000',
          event_type: 'LoanRepaid',
          ledger: 42,
          occurred_at: FROM.toISOString(),
          corridor: 'USD-NGN',
        },
      ],
    };
  }
  if (sql.includes('GROUP BY event_type')) {
    return { rows: [{ event_type: 'LoanRepaid', count: 1, total_stroops: '150000' }] };
  }

  // ── Pool position snapshot queries ───────────────────────────────────────
  // Order matters: the per-pool aggregate aliases (total_deposited_stroops /
  // total_yield_stroops) contain the positions-row aliases as substrings.
  if (sql.includes('total_deposited_stroops')) {
    return {
      rows: [
        {
          pool_address: 'POOL_A',
          lender_count: 1,
          total_deposited_stroops: '1000000',
          total_yield_stroops: '50000',
        },
      ],
    };
  }
  if (sql.includes('deposited_stroops')) {
    return {
      rows: [
        {
          lender_key: 'GLENDER1',
          pool_address: 'POOL_A',
          deposited_stroops: '1000000',
          yield_stroops: '50000',
          last_activity_at: FROM.toISOString(),
          event_count: 3,
        },
      ],
    };
  }
  if (sql.includes('active_loan_total')) {
    return { rows: [{ active_loan_total: '750000' }] };
  }

  // ── Remittance snapshot queries ──────────────────────────────────────────
  if (sql.includes('remittance_id')) {
    return {
      rows: [
        {
          remittance_id: 'R1',
          sender_id: 'GSENDER1',
          amount_stroops: '200000',
          from_currency: 'USD',
          to_currency: 'NGN',
          corridor: 'USD-NGN',
          status: 'completed',
          created_at: FROM.toISOString(),
        },
      ],
    };
  }
  if (sql.includes('GROUP BY 1')) {
    return { rows: [{ corridor: 'USD-NGN', count: 1, total_stroops: '200000' }] };
  }

  return { rows: [] };
}

// ── A. Loan fact snapshot ─────────────────────────────────────────────────────

describe('A. getLoanFactSnapshot', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockImplementation(async (sql: string) => routeWarehouseSql(sql));
  });

  it('returns correct totals, status breakdown, and lineage', async () => {
    const snap = await makeService().getLoanFactSnapshot(FROM, TO);

    expect(snap.modelVersion).toBe(WAREHOUSE_MODEL_VERSION);
    expect(snap.totals.count).toBe(1);
    expect(snap.totals.totalOriginatedStroops).toBe('300000');
    expect(snap.totals.totalRepaidStroops).toBe('200000');
    expect(snap.totals.totalInterestCollectedStroops).toBe('10000');
    expect(snap.totals.totalOutstandingStroops).toBe('100000');
    expect(snap.byStatus['active']?.totalStroops).toBe('300000');
    expect(snap.byCorridor['USD-NGN']?.defaultRate).toBe(0);
    expect(snap.rows[0]?.loanId).toBe('L1');
    expect(snap.rows[0]?.latestScore).toBe(720);
    expect(snap.rows[0]?.corridor).toBe('USD-NGN');
    expect(snap.lineage.checkpointStatus).toBe('verified');
    expect(snap.lineage.sourceTables).toEqual(['loan_history', 'remittances', 'scores']);
    // No checkpoint row exists in the default router → unverified lineage flag
    expect(snap.reconciliation.reconciled).toBe(false);
  });

  it('marks lineage as suspect when checkpoint has gaps', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('ledger_checkpoints') && sql.includes('suspect_count')) {
        return mockCheckpoint(1);
      }
      return routeWarehouseSql(sql);
    });

    const snap = await makeService().getLoanFactSnapshot(FROM, TO);
    expect(snap.lineage.checkpointStatus).toBe('suspect');
  });

  it('reconciles when the checkpoint matches the warehouse total', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('warehouse_reconciliation_checkpoints')) {
        return mockReconciliation('300000');
      }
      return routeWarehouseSql(sql);
    });

    const snap = await makeService().getLoanFactSnapshot(FROM, TO);
    expect(snap.reconciliation.reconciled).toBe(true);
    expect(snap.reconciliation.driftStroops).toBe('0');
    expect(snap.reconciliation.checkpointTotalStroops).toBe('300000');
  });

  it('throws AppError when from >= to', async () => {
    await expect(makeService().getLoanFactSnapshot(TO, FROM)).rejects.toThrow();
    await expect(makeService().getLoanFactSnapshot(FROM, FROM)).rejects.toThrow();
  });
});

// ── B. Payment fact snapshot ──────────────────────────────────────────────────

describe('B. getPaymentFactSnapshot', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockImplementation(async (sql: string) => routeWarehouseSql(sql));
  });

  it('returns LoanRepaid rows with exact stroop amounts', async () => {
    const snap = await makeService().getPaymentFactSnapshot(FROM, TO);

    expect(snap.totals.count).toBe(1);
    expect(snap.totals.totalAmountStroops).toBe('150000');
    expect(snap.byEventType['LoanRepaid']?.totalStroops).toBe('150000');
    expect(snap.rows[0]?.eventId).toBe('E1');
    expect(snap.rows[0]?.ledger).toBe(42);
    expect(snap.rows[0]?.eventType).toBe('LoanRepaid');
    expect(snap.reconciliation.reconciled).toBe(false);
  });

  it('queries the LoanRepaid event stream from contract_events', async () => {
    await makeService().getPaymentFactSnapshot(FROM, TO);
    const rowCall = mockQuery.mock.calls.find(([sql]) =>
      String(sql).includes('occurred_at'),
    ) as [string, unknown[]] | undefined;
    expect(rowCall).toBeDefined();
    expect(String(rowCall?.[0])).toContain("event_type = 'LoanRepaid'");
  });

  it('throws AppError when from >= to', async () => {
    await expect(makeService().getPaymentFactSnapshot(TO, FROM)).rejects.toThrow();
  });
});

// ── C. Pool position fact snapshot ────────────────────────────────────────────

describe('C. getPoolPositionFactSnapshot', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockImplementation(async (sql: string) => routeWarehouseSql(sql));
  });

  it('derives deposits and yield from the pool event stream', async () => {
    const snap = await makeService().getPoolPositionFactSnapshot();

    expect(snap.totals.count).toBe(1);
    expect(snap.totals.totalDepositedStroops).toBe('1000000');
    expect(snap.totals.totalYieldDistributedStroops).toBe('50000');
    expect(snap.totals.utilisationRate).toBeCloseTo(0.75, 4);
    expect(snap.byPool['POOL_A']?.lenderCount).toBe(1);
    expect(snap.rows[0]?.positionId).toBe('GLENDER1');
    expect(snap.rows[0]?.poolAddress).toBe('POOL_A');
    expect(snap.reconciliation.reconciled).toBe(false);
  });

  it('filters the pool queries to the authoritative pool event types', async () => {
    await makeService().getPoolPositionFactSnapshot();
    const poolCall = mockQuery.mock.calls.find(([sql]) =>
      String(sql).includes('deposited_stroops'),
    ) as [string, unknown[]] | undefined;
    expect(poolCall).toBeDefined();
    for (const t of POOL_POSITION_EVENT_TYPES) {
      expect(String(poolCall?.[0])).toContain(`'${t}'`);
    }
  });

  it('sets utilisationRate to null when no deposits exist', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('active_loan_total')) return { rows: [{ active_loan_total: '0' }] };
      return { rows: [] };
    });

    const snap = await makeService().getPoolPositionFactSnapshot();
    expect(snap.totals.utilisationRate).toBeNull();
    expect(snap.totals.totalDepositedStroops).toBe('0');
  });
});

// ── D. Remittance fact snapshot ───────────────────────────────────────────────

describe('D. getRemittanceFactSnapshot', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockImplementation(async (sql: string) => routeWarehouseSql(sql));
  });

  it('returns volume totals as exact scale-7 strings and corridor breakdown', async () => {
    const snap = await makeService().getRemittanceFactSnapshot(FROM, TO);

    expect(snap.totals.count).toBe(1);
    // Combined total keeps the scale-7 exact representation.
    expect(snap.totals.totalAmountStroops.startsWith('200000')).toBe(true);
    expect(snap.totals.uniqueCorridors).toBe(1);
    expect(snap.totals.uniqueSenders).toBe(1);
    expect(snap.byCorridor['USD-NGN']?.totalStroops).toBe('200000');
    expect(snap.rows[0]?.remittanceId).toBe('R1');
    expect(snap.rows[0]?.amountStroops).toBe('200000');
    expect(snap.reconciliation.reconciled).toBe(false);
  });

  it('reconciles scale-7 remittance totals against an equal checkpoint', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('warehouse_reconciliation_checkpoints')) {
        return mockReconciliation('200000.0000000');
      }
      return routeWarehouseSql(sql);
    });

    const snap = await makeService().getRemittanceFactSnapshot(FROM, TO);
    expect(snap.reconciliation.reconciled).toBe(true);
    expect(snap.reconciliation.driftStroops).toBe('0');
  });

  it('throws AppError when from >= to', async () => {
    await expect(makeService().getRemittanceFactSnapshot(TO, FROM)).rejects.toThrow();
  });
});

// ── E. Reconciliation drift detection ─────────────────────────────────────────

describe('E. Reconciliation drift detection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('throws ReconciliationDriftError when warehouse total drifts from checkpoint', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('ledger_checkpoints') && sql.includes('suspect_count')) {
        return mockCheckpoint();
      }
      if (sql.includes('CURRENT_TIMESTAMP')) return mockSnapshot();
      if (sql.includes('warehouse_reconciliation_checkpoints')) {
        return mockReconciliation('999999'); // differs from warehouse total 300000
      }
      if (sql.includes('FROM loan_history l') && sql.includes('latest_score')) {
        return routeWarehouseSql(sql);
      }
      return routeWarehouseSql(sql);
    });

    await expect(makeService().getLoanFactSnapshot(FROM, TO)).rejects.toThrow(
      ReconciliationDriftError,
    );
  });

  it('throws ReconciliationDriftError for sub-stroop drift (scale-7 exactness)', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('ledger_checkpoints') && sql.includes('suspect_count')) {
        return mockCheckpoint();
      }
      if (sql.includes('CURRENT_TIMESTAMP')) return mockSnapshot();
      if (sql.includes('warehouse_reconciliation_checkpoints')) {
        // One fractional stroop of drift must be detected, not truncated away.
        return mockReconciliation('200000.0000001');
      }
      return routeWarehouseSql(sql);
    });

    await expect(makeService().getRemittanceFactSnapshot(FROM, TO)).rejects.toThrow(
      ReconciliationDriftError,
    );
  });

  it('returns reconciled:false (no throw) when no checkpoint row exists', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('warehouse_reconciliation_checkpoints')) return { rows: [] };
      return routeWarehouseSql(sql);
    });

    const snap = await makeService().getLoanFactSnapshot(FROM, TO);
    expect(snap.reconciliation.reconciled).toBe(false);
    expect(snap.reconciliation.driftStroops).toBe('300000');
  });

  it('returns reconciled:false (no throw) when checkpoint table is unavailable', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('ledger_checkpoints') && sql.includes('suspect_count')) {
        return mockCheckpoint();
      }
      if (sql.includes('CURRENT_TIMESTAMP')) return mockSnapshot();
      if (sql.includes('warehouse_reconciliation_checkpoints')) {
        throw new Error('relation does not exist');
      }
      return routeWarehouseSql(sql);
    });

    const snap = await makeService().getLoanFactSnapshot(FROM, TO);
    expect(snap.reconciliation.reconciled).toBe(false);
  });
});

// ── F. Corridor dimension ─────────────────────────────────────────────────────

describe('F. getCorridorDimension', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns distinct corridors with remittance counts', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        { corridor: 'USD-NGN', from_currency: 'USD', to_currency: 'NGN', remittance_count: 5 },
        { corridor: 'GBP-KES', from_currency: 'GBP', to_currency: 'KES', remittance_count: 2 },
      ],
    });

    const corridors = await makeService().getCorridorDimension();
    expect(corridors).toHaveLength(2);
    expect(corridors[0]?.corridor).toBe('USD-NGN');
    expect(corridors[0]?.remittanceCount).toBe(5);
    expect(corridors[1]?.fromCurrency).toBe('GBP');
  });

  it('returns empty array when no remittances exist', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const corridors = await makeService().getCorridorDimension();
    expect(corridors).toEqual([]);
  });
});
