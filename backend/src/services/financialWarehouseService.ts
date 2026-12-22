/**
 * Reconciled financial warehouse models (#733).
 *
 * Provides versioned fact and dimension models for loans, payments, pool
 * positions, and remittances. Each model carries full source lineage and
 * reconciles its aggregate balances against authoritative ledger checkpoints
 * before the result is returned.
 *
 * Design decisions
 * ────────────────
 * Exact integer amounts
 *   Monetary columns backed by `contract_events.amount` and the
 *   `loan_history` money columns are PostgreSQL `NUMERIC(38,0)` integer
 *   stroops (see migration 1802000000000_money_stroops_integer). Their sums
 *   are read with `::text` and aggregated in TypeScript with `BigInt` — no
 *   float ever touches a financial value.
 *   `remittances.amount` is `NUMERIC(20,7)` (scale-7 stroops). Its sums stay
 *   exact decimal strings; comparisons use `toScaledStroops` (BigInt at
 *   scale 7) so reconciliation never truncates a fractional stroop.
 *
 * Source lineage
 *   Every snapshot embeds a `lineage` block recording the authoritative
 *   ledger checkpoint ledger number, the DB snapshot timestamp, the model
 *   schema version, and the source tables consulted. Consumers must treat a
 *   snapshot as suspect when `lineage.checkpointStatus === 'suspect'`.
 *
 * Ledger reconciliation
 *   `reconcileAgainstCheckpoint` compares the warehouse aggregate for a data
 *   class against the authoritative total recorded in
 *   `warehouse_reconciliation_checkpoints`. When drift exceeds
 *   `WAREHOUSE_MAX_DRIFT_STROOPS` it throws `ReconciliationDriftError`
 *   rather than returning mismatched data.
 *
 * Pool positions
 *   There is no persisted pool table; the authoritative pool position
 *   stream is the set of `Deposit`, `Withdraw`, `EmergencyWithdraw`, and
 *   `YieldDistributed` events in `contract_events` (the same source used by
 *   lenderDiversificationService and yieldHistoryService). Deposits per
 *   lender are `SUM(Deposit) − SUM(Withdraw + EmergencyWithdraw)`; yield is
 *   `SUM(YieldDistributed)`; the pool identity is the event `contract_id`.
 *
 * Idempotency / retry safety
 *   All methods are read-only projections; no financial side effects occur.
 *
 * Access control
 *   The HTTP/GraphQL layer must require the `analytics` or `admin` role
 *   before exposing any snapshot produced here.
 */

import { query } from '../db/connection.js';
import logger from '../utils/logger.js';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';

// ── Constants ─────────────────────────────────────────────────────────────────

export const WAREHOUSE_MODEL_VERSION = '2026-12-21.v1';

/** Scale used by scale-7 money columns (`remittances.amount`). */
export const REMITTANCE_MONEY_SCALE = 7;

/**
 * Maximum permissible difference (in stroops) between the warehouse aggregate
 * and the authoritative ledger checkpoint total. Exceeding this triggers a
 * `ReconciliationDriftError` rather than returning mismatched data.
 *
 * Defaults to 0 (exact match). Operators may relax it via
 * `WAREHOUSE_MAX_DRIFT_STROOPS` to accommodate in-flight events during the
 * reconciliation window.
 */
export const MAX_RECONCILIATION_DRIFT_STROOPS: bigint = BigInt(
  process.env.WAREHOUSE_MAX_DRIFT_STROOPS ?? '0',
);

/** Event types that make up the authoritative pool-position stream. */
export const POOL_POSITION_EVENT_TYPES = [
  'Deposit',
  'Withdraw',
  'EmergencyWithdraw',
  'YieldDistributed',
] as const;

/** Authoritative repayment event type for the payment fact model. */
export const REPAYMENT_EVENT_TYPE = 'LoanRepaid';

// ── Errors ────────────────────────────────────────────────────────────────────

export class ReconciliationDriftError extends Error {
  readonly code = 'RECONCILIATION_DRIFT';
  readonly dataClass: string;
  readonly warehouseTotal: string;
  readonly checkpointTotal: string;
  readonly driftStroops: string;

  constructor(
    dataClass: string,
    warehouseTotal: string,
    checkpointTotal: string,
    driftStroops: string,
  ) {
    super(
      `Warehouse reconciliation drift for "${dataClass}": ` +
        `warehouse=${warehouseTotal} stroops, checkpoint=${checkpointTotal} stroops, ` +
        `drift=${driftStroops} stroops exceeds allowed maximum of ${MAX_RECONCILIATION_DRIFT_STROOPS} stroops.`,
    );
    this.name = 'ReconciliationDriftError';
    this.dataClass = dataClass;
    this.warehouseTotal = warehouseTotal;
    this.checkpointTotal = checkpointTotal;
    this.driftStroops = driftStroops;
  }
}

// ── Shared types ──────────────────────────────────────────────────────────────

export interface WarehouseLineage {
  modelVersion: string;
  /** Latest verified ledger sequence number from `ledger_checkpoints`. */
  latestVerifiedLedger: string;
  /** `'verified'` when no suspect gaps exist; `'suspect'` otherwise. */
  checkpointStatus: 'verified' | 'suspect';
  /** DB-server snapshot timestamp at query execution time. */
  snapshotAt: string;
  /** Source tables consulted for this snapshot. */
  sourceTables: string[];
}

export interface ReconciliationResult {
  dataClass: string;
  warehouseTotalStroops: string;
  checkpointTotalStroops: string;
  driftStroops: string;
  reconciled: boolean;
  reconciledAt: string;
}

// ── Dimension models ──────────────────────────────────────────────────────────

/**
 * Loan status dimension — the statuses the warehouse recognises. Values match
 * the loan domain state machine used by loanHistoryService.
 */
export const LOAN_STATUS_DIMENSION = {
  pending: 'Pending',
  approved: 'Approved',
  active: 'Active',
  repaid: 'Repaid',
  defaulted: 'Defaulted',
  disputed: 'Disputed',
  liquidated: 'Liquidated',
  cancelled: 'Cancelled',
} as const;

export type LoanStatus = keyof typeof LOAN_STATUS_DIMENSION;

/** Corridor dimension entry (currency pair with activity counts). */
export interface CorridorDimension {
  corridor: string;
  fromCurrency: string;
  toCurrency: string;
  remittanceCount: number;
}

// ── Fact models ───────────────────────────────────────────────────────────────

export interface LoanFactRow {
  loanId: string;
  borrowerKey: string;
  /** Exact integer stroop string (NUMERIC(38,0)). */
  principalAmountStroops: string;
  /** Exact integer stroop string; null until repayment begins. */
  principalPaidStroops: string | null;
  /** Exact integer stroop string; null until repayment begins. */
  interestPaidStroops: string | null;
  interestRateBps: number;
  status: string;
  originatedAt: string;
  updatedAt: string;
  corridor: string | null;
  /** Borrower's latest credit score, or null if not yet scored. */
  latestScore: number | null;
}

export interface LoanFactSnapshot {
  from: string;
  to: string;
  modelVersion: string;
  lineage: WarehouseLineage;
  totals: {
    count: number;
    totalOriginatedStroops: string;
    totalRepaidStroops: string;
    totalInterestCollectedStroops: string;
    totalOutstandingStroops: string;
  };
  byStatus: Record<string, { count: number; totalStroops: string }>;
  byCorridor: Record<string, { count: number; defaultRate: number }>;
  rows: LoanFactRow[];
  reconciliation: ReconciliationResult;
}

export interface PaymentFactRow {
  eventId: string;
  loanId: string | null;
  borrowerKey: string | null;
  /** Exact integer stroop string (NUMERIC(38,0)). */
  amountStroops: string;
  eventType: string;
  ledger: number;
  occurredAt: string;
  corridor: string | null;
}

export interface PaymentFactSnapshot {
  from: string;
  to: string;
  modelVersion: string;
  lineage: WarehouseLineage;
  totals: {
    count: number;
    totalAmountStroops: string;
  };
  byEventType: Record<string, { count: number; totalStroops: string }>;
  rows: PaymentFactRow[];
  reconciliation: ReconciliationResult;
}

export interface PoolPositionFactRow {
  /** Position identity = lender address (pool positions are address-scoped). */
  positionId: string;
  lenderKey: string;
  poolAddress: string;
  /** Exact integer stroop string. */
  depositedAmountStroops: string;
  /** Exact integer stroop string. */
  yieldDistributedStroops: string;
  status: string;
  depositedAt: string;
  updatedAt: string;
}

export interface PoolPositionFactSnapshot {
  snapshotAt: string;
  modelVersion: string;
  lineage: WarehouseLineage;
  totals: {
    count: number;
    totalDepositedStroops: string;
    totalYieldDistributedStroops: string;
    utilisationRate: number | null;
  };
  byPool: Record<
    string,
    { lenderCount: number; totalDepositedStroops: string; totalYieldStroops: string }
  >;
  rows: PoolPositionFactRow[];
  reconciliation: ReconciliationResult;
}

export interface RemittanceFactRow {
  remittanceId: string;
  senderId: string;
  /** Exact scale-7 stroop decimal string (NUMERIC(20,7)). */
  amountStroops: string;
  fromCurrency: string;
  toCurrency: string;
  corridor: string;
  status: string;
  createdAt: string;
}

export interface RemittanceFactSnapshot {
  from: string;
  to: string;
  modelVersion: string;
  lineage: WarehouseLineage;
  totals: {
    count: number;
    totalAmountStroops: string;
    uniqueCorridors: number;
    uniqueSenders: number;
  };
  byCorridor: Record<string, { count: number; totalStroops: string }>;
  rows: RemittanceFactRow[];
  reconciliation: ReconciliationResult;
}

// ── Dependency injection ──────────────────────────────────────────────────────

interface QueryResultLike {
  rows: Array<Record<string, unknown>>;
}

export type WarehouseQueryFn = (text: string, values: unknown[]) => Promise<QueryResultLike>;

export interface FinancialWarehouseServiceDeps {
  queryFn?: WarehouseQueryFn;
  now?: () => Date;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function safeStr(v: unknown): string {
  return v === null || v === undefined ? '0' : String(v);
}

function isoOrNull(v: unknown): string {
  return v ? new Date(String(v)).toISOString() : '';
}

function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

/**
 * Parses a numeric money string into a BigInt scaled by `scale` fractional
 * digits, so scale-7 remittance amounts and integer stroop sums compare on
 * the same exact integer axis. Fractional digits beyond `scale` are rejected
 * rather than silently truncated.
 */
export function toScaledStroops(value: string, scale = 0): bigint {
  const trimmed = value.trim();
  const neg = trimmed.startsWith('-');
  const body = neg ? trimmed.slice(1) : trimmed;
  const [intPart, fracPartRaw = ''] = body.split('.');
  if (!/^\d*$/.test(intPart) || !/^\d*$/.test(fracPartRaw)) {
    throw new ReconciliationDriftError('parse', value, '0', '0');
  }
  const fracPart = fracPartRaw.slice(0, scale).padEnd(scale, '0');
  if (fracPartRaw.slice(scale).length > 0 && /^[0-9]+$/.test(fracPartRaw.slice(scale))) {
    // Digits beyond the column scale cannot occur for NUMERIC(20,7); guard anyway.
    throw new ReconciliationDriftError('parse', value, '0', '0');
  }
  const scaled = BigInt(intPart || '0') * 10n ** BigInt(scale) + BigInt(fracPart || '0');
  return neg ? -scaled : scaled;
}

/** Signed scaled difference; abs applied by callers for drift. */
function scaledDiff(a: string, b: string, scale: number): bigint {
  return toScaledStroops(a, scale) - toScaledStroops(b, scale);
}

function abs(v: bigint): bigint {
  return v < 0n ? -v : v;
}

// ── Service ───────────────────────────────────────────────────────────────────

export class FinancialWarehouseService {
  private readonly queryFn: WarehouseQueryFn;
  private readonly now: () => Date;

  constructor(deps: FinancialWarehouseServiceDeps = {}) {
    this.queryFn = deps.queryFn ?? ((text, values) => query(text, values));
    this.now = deps.now ?? (() => new Date());
  }

  // ── Lineage capture ──────────────────────────────────────────────────────

  private async captureLineage(sourceTables: string[]): Promise<WarehouseLineage> {
    const cpRes = await this.queryFn(
      `SELECT
         COALESCE(MAX(range_end), 0)::text AS latest_ledger,
         COUNT(*) FILTER (WHERE status = 'suspect')::int AS suspect_count
       FROM ledger_checkpoints`,
      [],
    );
    const cpRow = cpRes.rows[0] as
      | { latest_ledger?: unknown; suspect_count?: unknown }
      | undefined;

    const snapRes = await this.queryFn('SELECT CURRENT_TIMESTAMP AS snapshot_at', []);
    const snapRow = snapRes.rows[0] as { snapshot_at?: unknown } | undefined;

    return {
      modelVersion: WAREHOUSE_MODEL_VERSION,
      latestVerifiedLedger: safeStr(cpRow?.latest_ledger),
      checkpointStatus: Number(cpRow?.suspect_count ?? 0) > 0 ? 'suspect' : 'verified',
      snapshotAt: snapRow?.snapshot_at
        ? new Date(String(snapRow.snapshot_at)).toISOString()
        : this.now().toISOString(),
      sourceTables,
    };
  }

  // ── Reconciliation ───────────────────────────────────────────────────────

  /**
   * Compares the warehouse aggregate against the authoritative
   * `warehouse_reconciliation_checkpoints` total for the given data class.
   * Throws `ReconciliationDriftError` when drift exceeds the permitted
   * maximum (comparison happens on the exact scaled-integer axis, so
   * fractional stroops are never truncated).
   *
   * When no checkpoint aggregate exists yet (first deploy), the method logs
   * a warning and returns `reconciled: false` without throwing — data stays
   * available but its lineage is explicitly marked unverified.
   */
  async reconcileAgainstCheckpoint(
    dataClass: string,
    warehouseTotalStroops: string,
    moneyScale = 0,
  ): Promise<ReconciliationResult> {
    const reconciledAt = this.now().toISOString();

    let checkpointTotal: string | null = null;

    try {
      const res = await this.queryFn(
        `SELECT aggregate_total_stroops::text AS total
           FROM warehouse_reconciliation_checkpoints
          WHERE data_class = $1
          ORDER BY recorded_at DESC
          LIMIT 1`,
        [dataClass],
      );
      if (res.rows.length > 0) {
        checkpointTotal = safeStr((res.rows[0] as { total?: unknown }).total);
      }
    } catch (err) {
      // Table may not exist on first deploy; fail open with a warning.
      logger.warn('warehouse_reconciliation_checkpoints unavailable; skipping reconciliation', {
        dataClass,
        error: err,
      });
    }

    if (checkpointTotal === null) {
      logger.warn('No reconciliation checkpoint found for data class; lineage unverified', {
        dataClass,
        warehouseTotalStroops,
      });
      return {
        dataClass,
        warehouseTotalStroops,
        checkpointTotalStroops: '0',
        driftStroops: warehouseTotalStroops,
        reconciled: false,
        reconciledAt,
      };
    }

    const drift = abs(scaledDiff(warehouseTotalStroops, checkpointTotal, moneyScale));

    if (drift > MAX_RECONCILIATION_DRIFT_STROOPS) {
      logger.error('WAREHOUSE_RECONCILIATION_DRIFT', {
        alert: 'warehouse_reconciliation_drift',
        dataClass,
        warehouseTotalStroops,
        checkpointTotalStroops: checkpointTotal,
        driftStroops: drift.toString(),
        maxAllowed: MAX_RECONCILIATION_DRIFT_STROOPS.toString(),
      });
      throw new ReconciliationDriftError(
        dataClass,
        warehouseTotalStroops,
        checkpointTotal,
        drift.toString(),
      );
    }

    return {
      dataClass,
      warehouseTotalStroops,
      checkpointTotalStroops: checkpointTotal,
      driftStroops: drift.toString(),
      reconciled: true,
      reconciledAt,
    };
  }

  // ── Loan fact model ──────────────────────────────────────────────────────

  /**
   * Builds a versioned loan fact snapshot for the given time window.
   * Amounts come from the integer-stroop `loan_history` money columns;
   * per-borrower corridor and score are lateral joins onto the authoritative
   * remittance and score projections.
   */
  async getLoanFactSnapshot(from: Date, to: Date): Promise<LoanFactSnapshot> {
    if (from >= to) {
      throw AppError.badRequest('from must be before to', ErrorCode.VALIDATION_ERROR, 'from');
    }

    const range: [string, string] = [from.toISOString(), to.toISOString()];

    const [rowsRes, statusRes, corridorRes, lineage] = await Promise.all([
      this.queryFn(
        `SELECT
           l.loan_id::text            AS loan_id,
           l.borrower_public_key      AS borrower_key,
           l.principal_amount::text   AS principal_amount_stroops,
           l.principal_paid::text     AS principal_paid_stroops,
           l.interest_paid::text      AS interest_paid_stroops,
           l.interest_rate_bps        AS interest_rate_bps,
           l.status,
           l.created_at                AS originated_at,
           l.updated_at,
           r.corridor                  AS corridor,
           s.current_score             AS latest_score
         FROM loan_history l
         LEFT JOIN LATERAL (
           SELECT from_currency || '-' || to_currency AS corridor
             FROM remittances
            WHERE sender_id = l.borrower_public_key
            ORDER BY created_at DESC LIMIT 1
         ) r ON TRUE
         LEFT JOIN LATERAL (
           SELECT current_score
             FROM scores
            WHERE user_id = l.borrower_public_key
            ORDER BY updated_at DESC LIMIT 1
         ) s ON TRUE
         WHERE l.created_at >= $1 AND l.created_at <= $2
         ORDER BY l.created_at DESC`,
        range,
      ),
      this.queryFn(
        `SELECT
           status,
           COUNT(*)::int AS count,
           COALESCE(SUM(principal_amount), 0)::text AS total_stroops
         FROM loan_history
         WHERE created_at >= $1 AND created_at <= $2
         GROUP BY status`,
        range,
      ),
      this.queryFn(
        `SELECT
           COALESCE(r.corridor, 'UNKNOWN') AS corridor,
           COUNT(*)::int AS count,
           ROUND(
             COUNT(*) FILTER (WHERE l.status = 'defaulted')::numeric /
             NULLIF(COUNT(*), 0),
             4
           )::float AS default_rate
         FROM loan_history l
         LEFT JOIN LATERAL (
           SELECT from_currency || '-' || to_currency AS corridor
             FROM remittances
            WHERE sender_id = l.borrower_public_key
            ORDER BY created_at DESC LIMIT 1
         ) r ON TRUE
         WHERE l.created_at >= $1 AND l.created_at <= $2
         GROUP BY 1`,
        range,
      ),
      this.captureLineage(['loan_history', 'remittances', 'scores']),
    ]);

    const rows: LoanFactRow[] = (rowsRes.rows as Array<Record<string, unknown>>).map((r) => ({
      loanId: safeStr(r.loan_id),
      borrowerKey: safeStr(r.borrower_key),
      principalAmountStroops: safeStr(r.principal_amount_stroops),
      principalPaidStroops: strOrNull(r.principal_paid_stroops),
      interestPaidStroops: strOrNull(r.interest_paid_stroops),
      interestRateBps: Number(r.interest_rate_bps ?? 0),
      status: safeStr(r.status),
      originatedAt: isoOrNull(r.originated_at),
      updatedAt: isoOrNull(r.updated_at),
      corridor: strOrNull(r.corridor),
      latestScore: r.latest_score !== null && r.latest_score !== undefined ? Number(r.latest_score) : null,
    }));

    const byStatus: Record<string, { count: number; totalStroops: string }> = {};
    let totalOriginated = 0n;
    for (const r of statusRes.rows as Array<Record<string, unknown>>) {
      const statusKey = safeStr(r.status);
      const count = Number(r.count ?? 0);
      const total = safeStr(r.total_stroops);
      byStatus[statusKey] = { count, totalStroops: total };
      totalOriginated += BigInt(total);
    }

    const byCorridor: Record<string, { count: number; defaultRate: number }> = {};
    for (const r of corridorRes.rows as Array<Record<string, unknown>>) {
      byCorridor[safeStr(r.corridor)] = {
        count: Number(r.count ?? 0),
        defaultRate: Number(r.default_rate ?? 0),
      };
    }

    let totalRepaid = 0n;
    let totalInterest = 0n;
    for (const row of rows) {
      if (row.principalPaidStroops) totalRepaid += BigInt(row.principalPaidStroops);
      if (row.interestPaidStroops) totalInterest += BigInt(row.interestPaidStroops);
    }
    const totalOutstanding = totalOriginated - totalRepaid;

    const reconciliation = await this.reconcileAgainstCheckpoint(
      'loans.originated',
      totalOriginated.toString(),
    );

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      modelVersion: WAREHOUSE_MODEL_VERSION,
      lineage,
      totals: {
        count: rows.length,
        totalOriginatedStroops: totalOriginated.toString(),
        totalRepaidStroops: totalRepaid.toString(),
        totalInterestCollectedStroops: totalInterest.toString(),
        totalOutstandingStroops: totalOutstanding >= 0n ? totalOutstanding.toString() : '0',
      },
      byStatus,
      byCorridor,
      rows,
      reconciliation,
    };
  }

  // ── Payment fact model ───────────────────────────────────────────────────

  /**
   * Builds a versioned payment fact snapshot from the authoritative
   * `LoanRepaid` events in `contract_events`. Amounts are integer stroops.
   */
  async getPaymentFactSnapshot(from: Date, to: Date): Promise<PaymentFactSnapshot> {
    if (from >= to) {
      throw AppError.badRequest('from must be before to', ErrorCode.VALIDATION_ERROR, 'from');
    }
    const range: [string, string] = [from.toISOString(), to.toISOString()];

    const [rowsRes, aggRes, lineage] = await Promise.all([
      this.queryFn(
        `SELECT
           ce.event_id::text           AS event_id,
           ce.loan_id::text            AS loan_id,
           ce.address                  AS borrower_key,
           ce.amount::text             AS amount_stroops,
           ce.event_type,
           ce.ledger,
           ce.ledger_closed_at         AS occurred_at,
           r.corridor                  AS corridor
         FROM contract_events ce
         LEFT JOIN LATERAL (
           SELECT from_currency || '-' || to_currency AS corridor
             FROM remittances
            WHERE sender_id = ce.address
            ORDER BY created_at DESC LIMIT 1
         ) r ON TRUE
         WHERE ce.created_at >= $1
           AND ce.created_at <= $2
           AND ce.event_type = '${REPAYMENT_EVENT_TYPE}'
           AND ce.amount IS NOT NULL
         ORDER BY ce.created_at DESC`,
        range,
      ),
      this.queryFn(
        `SELECT
           event_type,
           COUNT(*)::int AS count,
           COALESCE(SUM(amount), 0)::text AS total_stroops
         FROM contract_events
         WHERE created_at >= $1 AND created_at <= $2
           AND event_type = '${REPAYMENT_EVENT_TYPE}'
           AND amount IS NOT NULL
         GROUP BY event_type`,
        range,
      ),
      this.captureLineage(['contract_events', 'remittances']),
    ]);

    const rows: PaymentFactRow[] = (rowsRes.rows as Array<Record<string, unknown>>).map((r) => ({
      eventId: safeStr(r.event_id),
      loanId: strOrNull(r.loan_id),
      borrowerKey: strOrNull(r.borrower_key),
      amountStroops: safeStr(r.amount_stroops),
      eventType: safeStr(r.event_type),
      ledger: Number(r.ledger ?? 0),
      occurredAt: isoOrNull(r.occurred_at),
      corridor: strOrNull(r.corridor),
    }));

    const byEventType: Record<string, { count: number; totalStroops: string }> = {};
    let grandTotal = 0n;
    for (const r of aggRes.rows as Array<Record<string, unknown>>) {
      const total = safeStr(r.total_stroops);
      byEventType[safeStr(r.event_type)] = {
        count: Number(r.count ?? 0),
        totalStroops: total,
      };
      grandTotal += BigInt(total);
    }

    const reconciliation = await this.reconcileAgainstCheckpoint(
      'payments.repaid',
      grandTotal.toString(),
    );

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      modelVersion: WAREHOUSE_MODEL_VERSION,
      lineage,
      totals: { count: rows.length, totalAmountStroops: grandTotal.toString() },
      byEventType,
      rows,
      reconciliation,
    };
  }

  // ── Pool position fact model ─────────────────────────────────────────────

  /**
   * Builds a versioned pool position snapshot — a point-in-time view of every
   * lender's net deposit and accumulated yield, derived from the authoritative
   * pool event stream (`Deposit`, `Withdraw`, `EmergencyWithdraw`,
   * `YieldDistributed`) in `contract_events`. The pool identity is the event
   * `contract_id`. Utilisation is active loan principal over total deposits.
   */
  async getPoolPositionFactSnapshot(): Promise<PoolPositionFactSnapshot> {
    const poolTypes = POOL_POSITION_EVENT_TYPES.join("','");

    const [positionsRes, poolAggRes, loanTotalRes, lineage] = await Promise.all([
      this.queryFn(
        `SELECT
           ce.address                                                AS lender_key,
           MAX(ce.contract_id)                                       AS pool_address,
           COALESCE(SUM(ce.amount) FILTER (WHERE ce.event_type = 'Deposit'), 0)::text
             - COALESCE(SUM(ce.amount) FILTER (WHERE ce.event_type IN ('Withdraw','EmergencyWithdraw')), 0)::text
                                                                AS deposited_stroops,
           COALESCE(SUM(ce.amount) FILTER (WHERE ce.event_type = 'YieldDistributed'), 0)::text
                                                                AS yield_stroops,
           MAX(ce.ledger_closed_at)                                  AS last_activity_at,
           COUNT(*)::int                                             AS event_count
         FROM contract_events ce
         WHERE ce.event_type IN ('${poolTypes}')
           AND ce.address IS NOT NULL
         GROUP BY ce.address
         ORDER BY ce.address`,
        [],
      ),
      this.queryFn(
        `SELECT
           contract_id                                                AS pool_address,
           COUNT(DISTINCT address)::int                              AS lender_count,
           COALESCE(SUM(amount) FILTER (WHERE event_type = 'Deposit'), 0)::text
             - COALESCE(SUM(amount) FILTER (WHERE event_type IN ('Withdraw','EmergencyWithdraw')), 0)::text
                                                                AS total_deposited_stroops,
           COALESCE(SUM(amount) FILTER (WHERE event_type = 'YieldDistributed'), 0)::text
                                                                AS total_yield_stroops
         FROM contract_events
         WHERE event_type IN ('${poolTypes}')
           AND address IS NOT NULL
         GROUP BY contract_id
         ORDER BY contract_id`,
        [],
      ),
      this.queryFn(
        `SELECT COALESCE(SUM(principal_amount), 0)::text AS active_loan_total
           FROM loan_history WHERE status = 'active'`,
        [],
      ),
      this.captureLineage(['contract_events', 'loan_history']),
    ]);

    const rows: PoolPositionFactRow[] = (positionsRes.rows as Array<Record<string, unknown>>).map(
      (r) => {
        const lender = safeStr(r.lender_key);
        const lastActivity = isoOrNull(r.last_activity_at);
        return {
          positionId: lender,
          lenderKey: lender,
          poolAddress: safeStr(r.pool_address),
          depositedAmountStroops: safeStr(r.deposited_stroops),
          yieldDistributedStroops: safeStr(r.yield_stroops),
          status: 'active',
          depositedAt: lastActivity,
          updatedAt: lastActivity,
        };
      },
    );

    const byPool: Record<
      string,
      { lenderCount: number; totalDepositedStroops: string; totalYieldStroops: string }
    > = {};
    let totalDeposited = 0n;
    let totalYield = 0n;
    for (const r of poolAggRes.rows as Array<Record<string, unknown>>) {
      const deposited = safeStr(r.total_deposited_stroops);
      const yld = safeStr(r.total_yield_stroops);
      byPool[safeStr(r.pool_address)] = {
        lenderCount: Number(r.lender_count ?? 0),
        totalDepositedStroops: deposited,
        totalYieldStroops: yld,
      };
      totalDeposited += BigInt(deposited);
      totalYield += BigInt(yld);
    }

    const loanTotalRow = loanTotalRes.rows[0] as { active_loan_total?: unknown } | undefined;
    const activeLoanTotal = BigInt(safeStr(loanTotalRow?.active_loan_total));
    const utilisationRate =
      totalDeposited > 0n
        ? Number((activeLoanTotal * 10000n) / totalDeposited) / 10000
        : null;

    const reconciliation = await this.reconcileAgainstCheckpoint(
      'pool_positions.deposited',
      totalDeposited.toString(),
    );

    return {
      snapshotAt: this.now().toISOString(),
      modelVersion: WAREHOUSE_MODEL_VERSION,
      lineage,
      totals: {
        count: rows.length,
        totalDepositedStroops: totalDeposited.toString(),
        totalYieldDistributedStroops: totalYield.toString(),
        utilisationRate,
      },
      byPool,
      rows,
      reconciliation,
    };
  }

  // ── Remittance fact model ────────────────────────────────────────────────

  /**
   * Builds a versioned remittance fact snapshot for the given time window.
   * `remittances.amount` is NUMERIC(20,7): totals stay exact scale-7 decimal
   * strings, and reconciliation compares on the scaled-integer axis.
   */
  async getRemittanceFactSnapshot(from: Date, to: Date): Promise<RemittanceFactSnapshot> {
    if (from >= to) {
      throw AppError.badRequest('from must be before to', ErrorCode.VALIDATION_ERROR, 'from');
    }
    const range: [string, string] = [from.toISOString(), to.toISOString()];

    const [rowsRes, corridorRes, lineage] = await Promise.all([
      this.queryFn(
        `SELECT
           id::text                             AS remittance_id,
           sender_id,
           amount::text                         AS amount_stroops,
           from_currency,
           to_currency,
           from_currency || '-' || to_currency   AS corridor,
           status,
           created_at
         FROM remittances
         WHERE created_at >= $1 AND created_at <= $2
         ORDER BY created_at DESC`,
        range,
      ),
      this.queryFn(
        `SELECT
           from_currency || '-' || to_currency AS corridor,
           COUNT(*)::int AS count,
           COALESCE(SUM(amount), 0)::text AS total_stroops
         FROM remittances
         WHERE created_at >= $1 AND created_at <= $2
         GROUP BY 1
         ORDER BY 1`,
        range,
      ),
      this.captureLineage(['remittances']),
    ]);

    const rows: RemittanceFactRow[] = (rowsRes.rows as Array<Record<string, unknown>>).map(
      (r) => ({
        remittanceId: safeStr(r.remittance_id),
        senderId: safeStr(r.sender_id),
        amountStroops: safeStr(r.amount_stroops),
        fromCurrency: safeStr(r.from_currency),
        toCurrency: safeStr(r.to_currency),
        corridor: safeStr(r.corridor),
        status: safeStr(r.status),
        createdAt: isoOrNull(r.created_at),
      }),
    );

    const byCorridor: Record<string, { count: number; totalStroops: string }> = {};
    let grandTotalScaled = 0n;
    let grandTotalText = '0';
    for (const r of corridorRes.rows as Array<Record<string, unknown>>) {
      const total = safeStr(r.total_stroops);
      byCorridor[safeStr(r.corridor)] = { count: Number(r.count ?? 0), totalStroops: total }; // money-float-ok: count is a row count; totalStroops stays bigint
      grandTotalScaled += toScaledStroops(total, REMITTANCE_MONEY_SCALE);
      grandTotalText = total; // single-corridor fallback; combined text derived below
    }
    // Combined total as an exact scale-7 decimal string: integer part plus
    // padded fractional part, derived from the scaled BigInt sum.
    const scale = BigInt(REMITTANCE_MONEY_SCALE);
    const divisor = 10n ** scale;
    const combinedText =
      grandTotalScaled === 0n
        ? '0'
        : `${(grandTotalScaled / divisor).toString()}.${(grandTotalScaled % divisor)
            .toString()
            .padStart(REMITTANCE_MONEY_SCALE, '0')}`;

    const uniqueSenders = new Set(rows.map((r) => r.senderId)).size;
    const uniqueCorridors = Object.keys(byCorridor).length;

    const reconciliation = await this.reconcileAgainstCheckpoint(
      'remittances.volume',
      combinedText,
      REMITTANCE_MONEY_SCALE,
    );

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      modelVersion: WAREHOUSE_MODEL_VERSION,
      lineage,
      totals: {
        count: rows.length,
        totalAmountStroops: combinedText || grandTotalText,
        uniqueCorridors,
        uniqueSenders,
      },
      byCorridor,
      rows,
      reconciliation,
    };
  }

  // ── Corridor dimension ───────────────────────────────────────────────────

  /**
   * Returns the corridor dimension table: distinct currency pairs observed in
   * the authoritative remittance projection, with activity counts.
   */
  async getCorridorDimension(): Promise<CorridorDimension[]> {
    const res = await this.queryFn(
      `SELECT
         from_currency || '-' || to_currency AS corridor,
         from_currency,
         to_currency,
         COUNT(*)::int AS remittance_count
       FROM remittances
       GROUP BY 1, 2, 3
       ORDER BY 1`,
      [],
    );

    return (res.rows as Array<Record<string, unknown>>).map((r) => ({
      corridor: safeStr(r.corridor),
      fromCurrency: safeStr(r.from_currency),
      toCurrency: safeStr(r.to_currency),
      remittanceCount: Number(r.remittance_count ?? 0), // money-float-ok: row count, not money
    }));
  }
}

export const financialWarehouseService = new FinancialWarehouseService();
