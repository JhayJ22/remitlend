/**
 * Financial data freshness tracking from source event to user view (#736).
 *
 * Measures source-to-projection delay and projection-to-API delay per data
 * class, defines freshness objectives, and exposes stale-state indicators
 * without misreporting unavailable data as zero.
 *
 * Design decisions
 * ────────────────
 * Two-stage pipeline model
 *   Every piece of financial data travels through two stages before it
 *   reaches the user:
 *
 *     1. Source-to-projection (S→P): a canonical event lands on-chain or in
 *        an upstream system; the indexer writes it into the projection table
 *        (e.g. loan_history, contract_events, remittances).
 *     2. Projection-to-API (P→A): the projection table row is read and
 *        included in an API response or export.  This stage is dominated by
 *        cache TTL and query execution time.
 *
 *   Both delays are measured and compared against per-class freshness
 *   objectives defined in `FRESHNESS_OBJECTIVES`.
 *
 * Never misreport unavailable data as zero
 *   When a table is empty or the query returns no rows, the service returns
 *   `FreshnessStatus.UNAVAILABLE` rather than `FreshnessStatus.FRESH` (zero
 *   delay) or `FreshnessStatus.STALE` (infinity).  Callers must surface
 *   `UNAVAILABLE` as a distinct indicator so the UI can display "data not
 *   yet available" rather than a misleading 0-second lag or a false stale
 *   warning.
 *
 * Stale-state indicators without side effects
 *   `measureFreshness` is a read-only projection query. It never modifies
 *   financial state.  The returned `FreshnessReport` carries a typed
 *   `status` field that UI and alerting systems use to gate display.
 *
 * Access control
 *   The service itself is access-control-free; the HTTP/GraphQL layer must
 *   require the `analytics` or `admin` role before exposing reports.
 *
 * Idempotency
 *   All methods are pure reads; repeated calls with the same inputs return
 *   the same result class (modulo clock advance).
 */

import { query } from '../db/connection.js';
import logger from '../utils/logger.js';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';

// ── Constants ─────────────────────────────────────────────────────────────────

export const FRESHNESS_TRACKING_VERSION = '2026-12-20.v1';

// ── Types ─────────────────────────────────────────────────────────────────────

export const DATA_CLASSES = [
  'loans',
  'payments',
  'pool_positions',
  'remittances',
  'scores',
  'ledger_checkpoints',
] as const;

export type DataClass = (typeof DATA_CLASSES)[number];

/**
 * Typed status values.
 *
 * FRESH       — delay is within the freshness objective.
 * STALE       — delay exceeds the objective; data exists but is old.
 * UNAVAILABLE — the source table has no rows or the query returned no
 *               usable timestamp; must NOT be treated as FRESH or STALE.
 * ERROR       — the measurement query itself failed; treat as UNAVAILABLE
 *               for display purposes and alert for investigation.
 */
export const FRESHNESS_STATUSES = ['fresh', 'stale', 'unavailable', 'error'] as const;
export type FreshnessStatus = (typeof FRESHNESS_STATUSES)[number];

export interface FreshnessObjective {
  dataClass: DataClass;
  /**
   * Maximum acceptable source-to-projection delay in seconds before the
   * data class is considered stale.
   */
  sourceToProjMaxSeconds: number;
  /**
   * Maximum acceptable projection-to-API delay in seconds before the
   * data class is considered stale. Typically the cache TTL.
   */
  projToApiMaxSeconds: number;
  /** Human-readable description of why these objectives were chosen. */
  rationale: string;
}

export interface FreshnessDelayMeasurement {
  /**
   * Age of the most recently written row in the projection table, in
   * seconds. `null` when the table has no rows (UNAVAILABLE).
   */
  sourceToProjectionSeconds: number | null;
  /**
   * Maximum age of any open/active row in the projection table compared to
   * the current time — a proxy for how stale the "live" view is.
   * `null` when no active rows exist (UNAVAILABLE).
   */
  projectionToApiSeconds: number | null;
  /** Wall-clock time when this measurement was taken. */
  measuredAt: string;
}

export interface FreshnessReport {
  dataClass: DataClass;
  status: FreshnessStatus;
  /** Populated for STALE and FRESH; null for UNAVAILABLE and ERROR. */
  delays: FreshnessDelayMeasurement | null;
  objective: FreshnessObjective;
  /**
   * Human-readable explanation of the status. Never null — always present
   * so UI can display a meaningful tooltip without conditionals.
   */
  statusReason: string;
  trackedAt: string;
  version: string;
}

export interface AggregatedFreshnessReport {
  trackedAt: string;
  version: string;
  overallStatus: FreshnessStatus;
  dataClassCount: number;
  staleCount: number;
  unavailableCount: number;
  errorCount: number;
  reports: FreshnessReport[];
}

// ── Freshness objectives ──────────────────────────────────────────────────────

/**
 * Per-class freshness objectives. These are the authoritative SLOs for
 * data freshness; altering them is a breaking change and requires a version
 * bump on `FRESHNESS_TRACKING_VERSION`.
 */
export const FRESHNESS_OBJECTIVES: Record<DataClass, FreshnessObjective> = {
  loans: {
    dataClass: 'loans',
    sourceToProjMaxSeconds: 300,   // 5 min — indexer lag SLO
    projToApiMaxSeconds: 60,       // 1 min — cache TTL
    rationale: 'Loan state changes (disbursement, repayment, default) must appear in the API within 5 minutes of on-chain confirmation.',
  },
  payments: {
    dataClass: 'payments',
    sourceToProjMaxSeconds: 300,   // 5 min
    projToApiMaxSeconds: 60,
    rationale: 'LoanRepaid events must be reflected in the API within 5 minutes to prevent duplicate-payment risk.',
  },
  pool_positions: {
    dataClass: 'pool_positions',
    sourceToProjMaxSeconds: 300,   // 5 min
    projToApiMaxSeconds: 60,
    rationale: 'Deposit/Withdraw/YieldDistributed events must be current within 5 minutes for lender yield calculations.',
  },
  remittances: {
    dataClass: 'remittances',
    sourceToProjMaxSeconds: 300,   // 5 min
    projToApiMaxSeconds: 60,
    rationale: 'Remittance status must be reflected within 5 minutes to avoid duplicate send actions.',
  },
  scores: {
    dataClass: 'scores',
    sourceToProjMaxSeconds: 3600,  // 1 hour — scoring is batch
    projToApiMaxSeconds: 300,      // 5 min
    rationale: 'Borrower scores update in batch; 1-hour freshness is acceptable. API must serve the latest batch within 5 minutes.',
  },
  ledger_checkpoints: {
    dataClass: 'ledger_checkpoints',
    sourceToProjMaxSeconds: 60,    // 1 min — the indexer writes checkpoints very frequently
    projToApiMaxSeconds: 30,
    rationale: 'Ledger checkpoints must be verified within 1 minute; a gap indicates the indexer is down.',
  },
};

// ── SQL per data class ────────────────────────────────────────────────────────

/**
 * Per-class SQL fragments that measure the two freshness stages:
 *
 *   source_lag_seconds (S→P)
 *     Age of the newest row the projection has written: NOW() − MAX(<write ts>).
 *     When the indexer or writer stalls, this age grows past the objective and
 *     the class flips to STALE.
 *
 *   active_lag_seconds (P→A)
 *     Worst observed write delay inside the projection: MAX(write ts − event
 *     occurrence ts). For event-backed classes the occurrence timestamp is
 *     `ledger_closed_at` (on-chain close) or `observed_at`; for `loan_history`
 *     the request timestamp `requested_at` is the occurrence proxy. This
 *     bounds how far behind the served view can be even while writes continue.
 *
 * Each query returns exactly one row with both columns. Both are NULL when
 * the table has no qualifying rows — that maps to UNAVAILABLE, never to a
 * zero-second lag.
 */
const FRESHNESS_QUERIES: Record<
  DataClass,
  { sql: string; params: unknown[] }
> = {
  loans: {
    sql: `SELECT
            EXTRACT(EPOCH FROM (NOW() - MAX(updated_at)))::float
              AS source_lag_seconds,
            EXTRACT(EPOCH FROM MAX(updated_at - COALESCE(requested_at, updated_at)))::float
              AS active_lag_seconds
          FROM loan_history`,
    params: [],
  },
  payments: {
    sql: `SELECT
            EXTRACT(EPOCH FROM (NOW() - MAX(created_at)))::float
              AS source_lag_seconds,
            EXTRACT(EPOCH FROM MAX(created_at - ledger_closed_at))::float
              AS active_lag_seconds
          FROM contract_events
          WHERE event_type = 'LoanRepaid'`,
    params: [],
  },
  pool_positions: {
    sql: `SELECT
            EXTRACT(EPOCH FROM (NOW() - MAX(created_at)))::float
              AS source_lag_seconds,
            EXTRACT(EPOCH FROM MAX(created_at - ledger_closed_at))::float
              AS active_lag_seconds
          FROM contract_events
          WHERE event_type IN ('Deposit','Withdraw','EmergencyWithdraw','YieldDistributed')`,
    params: [],
  },
  remittances: {
    sql: `SELECT
            EXTRACT(EPOCH FROM (NOW() - MAX(created_at)))::float
              AS source_lag_seconds,
            EXTRACT(EPOCH FROM MAX(created_at - COALESCE(observed_at, created_at)))::float
              AS active_lag_seconds
          FROM remittances`,
    params: [],
  },
  scores: {
    sql: `SELECT
            EXTRACT(EPOCH FROM (NOW() - MAX(updated_at)))::float
              AS source_lag_seconds,
            EXTRACT(EPOCH FROM (NOW() - MAX(updated_at)))::float
              AS active_lag_seconds
          FROM scores`,
    params: [],
  },
  ledger_checkpoints: {
    sql: `SELECT
            EXTRACT(EPOCH FROM (NOW() - MAX(created_at)
              FILTER (WHERE status = 'verified')))::float AS source_lag_seconds,
            EXTRACT(EPOCH FROM (NOW() - MAX(created_at)))::float AS active_lag_seconds
          FROM ledger_checkpoints`,
    params: [],
  },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function computeStatus(
  delays: FreshnessDelayMeasurement | null,
  objective: FreshnessObjective,
  queryFailed: boolean,
): { status: FreshnessStatus; reason: string } {
  if (queryFailed) {
    return { status: 'error', reason: 'Freshness measurement query failed; check service logs.' };
  }
  if (delays === null) {
    return {
      status: 'unavailable',
      reason: `No data available in the "${objective.dataClass}" projection table. This is not a zero-lag reading — data has not yet been written.`,
    };
  }

  const { sourceToProjectionSeconds, projectionToApiSeconds } = delays;

  if (sourceToProjectionSeconds === null) {
    return {
      status: 'unavailable',
      reason: `No rows exist in the "${objective.dataClass}" projection table. Cannot measure source-to-projection lag.`,
    };
  }

  if (sourceToProjectionSeconds > objective.sourceToProjMaxSeconds) {
    return {
      status: 'stale',
      reason:
        `Source-to-projection lag for "${objective.dataClass}" is ` +
        `${Math.round(sourceToProjectionSeconds)}s, which exceeds the ` +
        `${objective.sourceToProjMaxSeconds}s objective. The indexer may be behind or stopped.`,
    };
  }

  if (
    projectionToApiSeconds !== null &&
    projectionToApiSeconds > objective.projToApiMaxSeconds
  ) {
    return {
      status: 'stale',
      reason:
        `Projection-to-API lag for "${objective.dataClass}" is ` +
        `${Math.round(projectionToApiSeconds)}s, which exceeds the ` +
        `${objective.projToApiMaxSeconds}s objective. Cache may be stale or the query is slow.`,
    };
  }

  return {
    status: 'fresh',
    reason: `"${objective.dataClass}" data is within freshness objectives (` +
      `source→projection: ${Math.round(sourceToProjectionSeconds)}s ≤ ${objective.sourceToProjMaxSeconds}s, ` +
      `projection→API: ${projectionToApiSeconds !== null ? Math.round(projectionToApiSeconds) + 's' : 'n/a'} ≤ ${objective.projToApiMaxSeconds}s).`,
  };
}

/** Derives the worst-case single status from an array of per-class statuses. */
function aggregateStatus(statuses: FreshnessStatus[]): FreshnessStatus {
  if (statuses.includes('error')) return 'error';
  if (statuses.includes('stale')) return 'stale';
  if (statuses.includes('unavailable')) return 'unavailable';
  return 'fresh';
}

// ── Dependency injection ──────────────────────────────────────────────────────

interface QueryResultLike {
  rows: Array<Record<string, unknown>>;
}

export type FreshnessQueryFn = (text: string, params: unknown[]) => Promise<QueryResultLike>;

export interface DataFreshnessTrackingServiceDeps {
  queryFn?: FreshnessQueryFn;
  now?: () => Date;
}

// ── Service ───────────────────────────────────────────────────────────────────

export class DataFreshnessTrackingService {
  private readonly queryFn: FreshnessQueryFn;
  private readonly now: () => Date;

  constructor(deps: DataFreshnessTrackingServiceDeps = {}) {
    this.queryFn = deps.queryFn ?? ((text, params) => query(text, params));
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Measures freshness for a single data class and returns a typed report.
   * Never throws — query errors are captured and returned as `status: 'error'`
   * so a single broken table does not block the full dashboard.
   */
  async measureFreshness(dataClass: DataClass): Promise<FreshnessReport> {
    if (!DATA_CLASSES.includes(dataClass)) {
      throw AppError.badRequest(
        `Unknown data class "${dataClass}". Supported: ${DATA_CLASSES.join(', ')}`,
        ErrorCode.VALIDATION_ERROR,
        'dataClass',
      );
    }

    const objective = FRESHNESS_OBJECTIVES[dataClass];
    const trackedAt = this.now().toISOString();
    const { sql, params } = FRESHNESS_QUERIES[dataClass];

    let delays: FreshnessDelayMeasurement | null = null;
    let queryFailed = false;

    try {
      const result = await this.queryFn(sql, params);
      const row = result.rows[0] as
        | { source_lag_seconds?: unknown; active_lag_seconds?: unknown }
        | undefined;

      const sourceLag =
        row?.source_lag_seconds !== null && row?.source_lag_seconds !== undefined
          ? Number(row.source_lag_seconds)
          : null;

      const activeLag =
        row?.active_lag_seconds !== null && row?.active_lag_seconds !== undefined
          ? Number(row.active_lag_seconds)
          : null;

      // Both null means table has no qualifying rows → UNAVAILABLE
      if (sourceLag === null && activeLag === null) {
        delays = null;
      } else {
        delays = {
          sourceToProjectionSeconds: sourceLag,
          projectionToApiSeconds: activeLag,
          measuredAt: trackedAt,
        };
      }
    } catch (err) {
      queryFailed = true;
      logger.warn('Freshness measurement query failed', { dataClass, error: err });
    }

    const { status, reason } = computeStatus(delays, objective, queryFailed);

    if (status === 'stale') {
      logger.warn('DATA_FRESHNESS_STALE', {
        alert: 'data_freshness_stale',
        dataClass,
        sourceToProjectionSeconds: delays?.sourceToProjectionSeconds,
        projectionToApiSeconds: delays?.projectionToApiSeconds,
        objectiveSourceSeconds: objective.sourceToProjMaxSeconds,
        objectiveApiSeconds: objective.projToApiMaxSeconds,
      });
    }

    return {
      dataClass,
      status,
      delays,
      objective,
      statusReason: reason,
      trackedAt,
      version: FRESHNESS_TRACKING_VERSION,
    };
  }

  /**
   * Measures freshness for all registered data classes in parallel and
   * returns an aggregated report with an `overallStatus` derived from the
   * worst individual status.
   *
   * Individual failures are captured as `status: 'error'` entries and never
   * cause this method to throw.
   */
  async measureAllFreshness(): Promise<AggregatedFreshnessReport> {
    const trackedAt = this.now().toISOString();

    const reports = await Promise.all(
      DATA_CLASSES.map((dc) => this.measureFreshness(dc)),
    );

    const overallStatus = aggregateStatus(reports.map((r) => r.status));
    const staleCount = reports.filter((r) => r.status === 'stale').length;
    const unavailableCount = reports.filter((r) => r.status === 'unavailable').length;
    const errorCount = reports.filter((r) => r.status === 'error').length;

    return {
      trackedAt,
      version: FRESHNESS_TRACKING_VERSION,
      overallStatus,
      dataClassCount: reports.length,
      staleCount,
      unavailableCount,
      errorCount,
      reports,
    };
  }

  /**
   * Returns the freshness objectives for all data classes, without
   * executing any measurement queries. Useful for documentation and
   * dashboard configuration endpoints.
   */
  listObjectives(): FreshnessObjective[] {
    return DATA_CLASSES.map((dc) => FRESHNESS_OBJECTIVES[dc]);
  }

  /**
   * Persists a freshness report to the `data_freshness_measurements` table
   * for trending and alerting. Fails open — a persistence failure does not
   * affect the returned report.
   */
  async persistReport(report: FreshnessReport): Promise<void> {
    try {
      await this.queryFn(
        `INSERT INTO data_freshness_measurements
           (data_class, status, source_to_projection_seconds, projection_to_api_seconds,
            objective_source_max_seconds, objective_api_max_seconds, status_reason, tracked_at, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          report.dataClass,
          report.status,
          report.delays?.sourceToProjectionSeconds ?? null,
          report.delays?.projectionToApiSeconds ?? null,
          report.objective.sourceToProjMaxSeconds,
          report.objective.projToApiMaxSeconds,
          report.statusReason,
          report.trackedAt,
          report.version,
        ],
      );
    } catch (err) {
      logger.warn('Failed to persist freshness measurement', {
        dataClass: report.dataClass,
        error: err,
      });
    }
  }

  /**
   * Runs `measureAllFreshness` and persists every report. Designed to be
   * called from a periodic cron job.
   */
  async runAndPersistAll(): Promise<AggregatedFreshnessReport> {
    const agg = await this.measureAllFreshness();
    await Promise.all(agg.reports.map((r) => this.persistReport(r)));
    return agg;
  }

  /**
   * Returns the most recent persisted freshness measurement for each data
   * class, ordered by data class name. Useful for dashboard snapshots without
   * triggering live measurement queries.
   */
  async getLatestPersistedMeasurements(): Promise<Array<Record<string, unknown>>> {
    const result = await this.queryFn(
      `SELECT DISTINCT ON (data_class)
              data_class, status, source_to_projection_seconds,
              projection_to_api_seconds, objective_source_max_seconds,
              objective_api_max_seconds, status_reason, tracked_at, version
         FROM data_freshness_measurements
        ORDER BY data_class, tracked_at DESC`,
      [],
    );
    return result.rows as Array<Record<string, unknown>>;
  }

  /**
   * Returns historical measurements for a single data class, newest first.
   * Bounded at 200 rows.
   */
  async getMeasurementHistory(
    dataClass: DataClass,
    limit = 50,
  ): Promise<Array<Record<string, unknown>>> {
    if (!DATA_CLASSES.includes(dataClass)) {
      throw AppError.badRequest(
        `Unknown data class "${dataClass}"`,
        ErrorCode.VALIDATION_ERROR,
        'dataClass',
      );
    }
    const result = await this.queryFn(
      `SELECT status, source_to_projection_seconds, projection_to_api_seconds,
              status_reason, tracked_at
         FROM data_freshness_measurements
        WHERE data_class = $1
        ORDER BY tracked_at DESC
        LIMIT $2`,
      [dataClass, Math.min(limit, 200)],
    );
    return result.rows as Array<Record<string, unknown>>;
  }
}

export const dataFreshnessTrackingService = new DataFreshnessTrackingService();
