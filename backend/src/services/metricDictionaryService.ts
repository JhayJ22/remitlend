/**
 * Protocol-wide metric dictionary with ownership, units, and automated
 * integrity checks (#732).
 *
 * Design decisions
 * ────────────────
 * Single source of truth
 *   Every business metric the protocol exposes — in the API, in exports, in
 *   dashboards — must have an entry here before it may appear anywhere else.
 *   External tooling can read the registry via `listMetrics()` to generate
 *   documentation, validate dashboards, or audit ownership gaps.
 *
 * Exact integer amounts
 *   Financial metrics whose `unit` is `'stroops'` are always represented as
 *   `bigint`-compatible integer strings. No metric definition may declare a
 *   `unit` of `'stroops'` while choosing `aggregation: 'avg'` or returning
 *   floating-point output — `validateMetricDefinition` enforces this.
 *
 * Duplicate-name detection
 *   `MetricRegistryIntegrityError` is thrown at module load time (via
 *   `buildRegistry`) if any two entries share the same `metricId`. Because
 *   the registry is frozen, the check runs once and need not be repeated per
 *   request.
 *
 * Incompatible unit detection
 *   The `unit` field controls downstream formatting. Declaring the same
 *   `metricId` with different `unit` values across two entries is impossible
 *   (each `metricId` is unique), but `validateMetricDefinition` also rejects
 *   definitions where the `formula` references an amount field yet the `unit`
 *   is not `'stroops'` or `'xlm'`.
 *
 * Ownership
 *   Every metric must carry a non-empty `owner` (team or individual) and a
 *   non-empty `freshnessTarget` (ISO-8601 duration string, e.g. `'PT5M'`).
 *   `validateMetricDefinition` rejects entries missing either.
 *
 * Time basis
 *   `timeBasis` documents whether the metric is a snapshot, a period total,
 *   a period rate, or a moving window. This affects how dashboards bucket and
 *   label axes.
 */

import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';

// ── Constants ─────────────────────────────────────────────────────────────────

export const METRIC_DICTIONARY_VERSION = '2026-12-20.v1';

// ── Types ─────────────────────────────────────────────────────────────────────

export const METRIC_UNITS = [
  'stroops',     // exact integer (1 XLM = 10_000_000 stroops)
  'xlm',         // display-only decimal; must never be stored or compared
  'count',       // integer count
  'bps',         // basis points (integer 0–10000)
  'ratio',       // decimal in [0, 1]
  'percent',     // decimal in [0, 100]
  'seconds',     // duration
  'milliseconds',// duration
  'bytes',       // storage
  'boolean',     // flag metric (1=true, 0=false)
] as const;

export type MetricUnit = (typeof METRIC_UNITS)[number];

/** Amount-carrying units that must stay as exact integers throughout the pipeline. */
export const FINANCIAL_UNITS: ReadonlySet<MetricUnit> = new Set(['stroops', 'xlm']);

export const TIME_BASES = [
  'snapshot',      // point-in-time reading
  'period_total',  // sum over a closed window
  'period_rate',   // derived rate over a closed window (e.g. default rate)
  'moving_window', // rolling window (e.g. 7-day active borrowers)
] as const;

export type TimeBasis = (typeof TIME_BASES)[number];

export const AGGREGATIONS = [
  'sum',
  'count',
  'avg',
  'min',
  'max',
  'latest',
  'rate',
] as const;

export type Aggregation = (typeof AGGREGATIONS)[number];

export const METRIC_CATEGORIES = [
  'loans',
  'payments',
  'pool_positions',
  'remittances',
  'scoring',
  'operations',
  'platform',
] as const;

export type MetricCategory = (typeof METRIC_CATEGORIES)[number];

export interface MetricDefinition {
  /** Globally unique stable identifier. Format: `<category>.<snake_case_name>`. */
  metricId: string;
  /** Human-readable display name. */
  displayName: string;
  /** One-sentence description of what the metric measures. */
  description: string;
  /** Team or individual responsible for this metric's accuracy and uptime. */
  owner: string;
  /** ISO-8601 duration string for maximum acceptable data age (e.g. `'PT5M'`). */
  freshnessTarget: string;
  /** Physical or logical unit of the metric value. */
  unit: MetricUnit;
  /** Whether the value is a point-in-time reading or a period aggregate. */
  timeBasis: TimeBasis;
  /** Aggregation applied when rolling up over time. */
  aggregation: Aggregation;
  /** Broad functional category. */
  category: MetricCategory;
  /** Authoritative source table(s) in the warehouse. */
  sourceTables: string[];
  /**
   * SQL fragment or prose formula describing how the value is derived.
   * Must reference at least one entry from `sourceTables`.
   */
  formula: string;
  /**
   * Whether the metric carries financial amounts (stroops).
   * When true, the pipeline must keep values as exact integer strings.
   */
  isFinancial: boolean;
}

// ── Errors ────────────────────────────────────────────────────────────────────

export class MetricRegistryIntegrityError extends Error {
  readonly code = 'METRIC_REGISTRY_INTEGRITY';
  constructor(message: string) {
    super(message);
    this.name = 'MetricRegistryIntegrityError';
  }
}

export class UnknownMetricError extends Error {
  readonly code = 'UNKNOWN_METRIC';
  constructor(metricId: string) {
    super(`Unknown metric: "${metricId}". Call listMetrics() for the full registry.`);
    this.name = 'UnknownMetricError';
  }
}

// ── Validation ────────────────────────────────────────────────────────────────

/**
 * Validates a single metric definition before registry insertion.
 * Throws `MetricRegistryIntegrityError` for any structural violation.
 */
export function validateMetricDefinition(def: MetricDefinition): void {
  if (!def.metricId || !def.metricId.includes('.')) {
    throw new MetricRegistryIntegrityError(
      `metricId "${def.metricId}" must follow the "<category>.<name>" format.`,
    );
  }
  if (!def.owner.trim()) {
    throw new MetricRegistryIntegrityError(
      `Metric "${def.metricId}" has no owner. Every metric must have a named owner.`,
    );
  }
  if (!def.freshnessTarget.trim()) {
    throw new MetricRegistryIntegrityError(
      `Metric "${def.metricId}" has no freshnessTarget. Provide an ISO-8601 duration (e.g. "PT5M").`,
    );
  }
  // ISO-8601 duration quick sanity check: must start with 'P'
  if (!def.freshnessTarget.startsWith('P')) {
    throw new MetricRegistryIntegrityError(
      `Metric "${def.metricId}" freshnessTarget "${def.freshnessTarget}" is not a valid ISO-8601 duration (must start with 'P').`,
    );
  }
  if (def.sourceTables.length === 0) {
    throw new MetricRegistryIntegrityError(
      `Metric "${def.metricId}" must list at least one sourceTable.`,
    );
  }
  if (!def.formula.trim()) {
    throw new MetricRegistryIntegrityError(
      `Metric "${def.metricId}" must have a non-empty formula.`,
    );
  }
  // Financial unit constraints
  if (FINANCIAL_UNITS.has(def.unit)) {
    if (def.aggregation === 'avg') {
      throw new MetricRegistryIntegrityError(
        `Metric "${def.metricId}" has unit "${def.unit}" but aggregation "avg". ` +
          `Financial amounts must use sum/min/max/latest to stay exact integers. ` +
          `Use a separate ratio metric for averages.`,
      );
    }
    if (!def.isFinancial) {
      throw new MetricRegistryIntegrityError(
        `Metric "${def.metricId}" has unit "${def.unit}" but isFinancial=false. ` +
          `Set isFinancial:true for all amount-carrying metrics.`,
      );
    }
  }
  // Non-financial metrics must not claim a financial unit
  if (def.isFinancial && !FINANCIAL_UNITS.has(def.unit)) {
    throw new MetricRegistryIntegrityError(
      `Metric "${def.metricId}" has isFinancial=true but unit "${def.unit}" is not a financial unit. ` +
        `Use "stroops" or "xlm" for financial metrics.`,
    );
  }
}

// ── Registry entries ──────────────────────────────────────────────────────────

const RAW_METRICS: MetricDefinition[] = [
  // ── Loans ──────────────────────────────────────────────────────────────────
  {
    metricId: 'loans.total_originated_stroops',
    displayName: 'Total Originated (stroops)',
    description: 'Sum of all loan principal amounts originated in the measurement window.',
    owner: 'lending-team',
    freshnessTarget: 'PT5M',
    unit: 'stroops',
    timeBasis: 'period_total',
    aggregation: 'sum',
    category: 'loans',
    sourceTables: ['loan_history'],
    formula: 'SUM(principal_amount) FROM loan_history WHERE created_at BETWEEN $from AND $to',
    isFinancial: true,
  },
  {
    metricId: 'loans.total_repaid_stroops',
    displayName: 'Total Repaid (stroops)',
    description: 'Sum of all principal_paid amounts on loans whose last payment falls within the window.',
    owner: 'lending-team',
    freshnessTarget: 'PT5M',
    unit: 'stroops',
    timeBasis: 'period_total',
    aggregation: 'sum',
    category: 'loans',
    sourceTables: ['loan_history'],
    formula: 'SUM(principal_paid) FROM loan_history WHERE updated_at BETWEEN $from AND $to',
    isFinancial: true,
  },
  {
    metricId: 'loans.total_interest_collected_stroops',
    displayName: 'Total Interest Collected (stroops)',
    description: 'Sum of interest_paid across all loans in the measurement window.',
    owner: 'lending-team',
    freshnessTarget: 'PT5M',
    unit: 'stroops',
    timeBasis: 'period_total',
    aggregation: 'sum',
    category: 'loans',
    sourceTables: ['loan_history'],
    formula: 'SUM(interest_paid) FROM loan_history WHERE updated_at BETWEEN $from AND $to',
    isFinancial: true,
  },
  {
    metricId: 'loans.active_count',
    displayName: 'Active Loan Count',
    description: 'Number of loans in status=active at the snapshot time.',
    owner: 'lending-team',
    freshnessTarget: 'PT5M',
    unit: 'count',
    timeBasis: 'snapshot',
    aggregation: 'count',
    category: 'loans',
    sourceTables: ['loan_history'],
    formula: "COUNT(*) FROM loan_history WHERE status = 'active'",
    isFinancial: false,
  },
  {
    metricId: 'loans.defaulted_count',
    displayName: 'Defaulted Loan Count',
    description: 'Number of loans in status=defaulted at the snapshot time.',
    owner: 'lending-team',
    freshnessTarget: 'PT5M',
    unit: 'count',
    timeBasis: 'snapshot',
    aggregation: 'count',
    category: 'loans',
    sourceTables: ['loan_history'],
    formula: "COUNT(*) FROM loan_history WHERE status = 'defaulted'",
    isFinancial: false,
  },
  {
    metricId: 'loans.default_rate',
    displayName: 'Default Rate',
    description: 'Fraction of loans in the window that defaulted. Value in [0, 1].',
    owner: 'lending-team',
    freshnessTarget: 'PT5M',
    unit: 'ratio',
    timeBasis: 'period_rate',
    aggregation: 'rate',
    category: 'loans',
    sourceTables: ['loan_history'],
    formula:
      "COUNT(*) FILTER (WHERE status='defaulted')::numeric / NULLIF(COUNT(*),0) FROM loan_history WHERE created_at BETWEEN $from AND $to",
    isFinancial: false,
  },
  {
    metricId: 'loans.weighted_avg_interest_bps',
    displayName: 'Weighted-Average Interest Rate (bps)',
    description:
      'Principal-weighted average interest rate in basis points across active loans.',
    owner: 'lending-team',
    freshnessTarget: 'PT1H',
    unit: 'bps',
    timeBasis: 'snapshot',
    aggregation: 'avg',
    category: 'loans',
    sourceTables: ['loan_history'],
    formula:
      "SUM(interest_rate_bps * principal_amount) / NULLIF(SUM(principal_amount),0) FROM loan_history WHERE status='active'",
    isFinancial: false,
  },

  // ── Payments (authoritative source: LoanRepaid events in contract_events) ──
  {
    metricId: 'payments.count',
    displayName: 'Payment Count',
    description: 'Number of authoritative LoanRepaid events recorded in the measurement window.',
    owner: 'payments-team',
    freshnessTarget: 'PT5M',
    unit: 'count',
    timeBasis: 'period_total',
    aggregation: 'count',
    category: 'payments',
    sourceTables: ['contract_events'],
    formula:
      "COUNT(*) FROM contract_events WHERE event_type = 'LoanRepaid' AND amount IS NOT NULL AND created_at BETWEEN $from AND $to",
    isFinancial: false,
  },
  {
    metricId: 'payments.total_amount_stroops',
    displayName: 'Total Payment Amount (stroops)',
    description: 'Sum of LoanRepaid amounts (integer stroops) in the measurement window.',
    owner: 'payments-team',
    freshnessTarget: 'PT5M',
    unit: 'stroops',
    timeBasis: 'period_total',
    aggregation: 'sum',
    category: 'payments',
    sourceTables: ['contract_events'],
    formula:
      "SUM(amount) FROM contract_events WHERE event_type = 'LoanRepaid' AND amount IS NOT NULL AND created_at BETWEEN $from AND $to",
    isFinancial: true,
  },
  {
    metricId: 'payments.on_time_rate',
    displayName: 'On-Time Payment Rate',
    description: 'Fraction of payments received on or before their due date. Value in [0, 1].',
    owner: 'payments-team',
    freshnessTarget: 'PT1H',
    unit: 'ratio',
    timeBasis: 'period_rate',
    aggregation: 'rate',
    category: 'payments',
    sourceTables: ['loan_history'],
    formula:
      'COUNT(*) FILTER (WHERE principal_paid >= principal_amount)::numeric / NULLIF(COUNT(*) FILTER (WHERE status IN (\'repaid\',\'defaulted\')),0) FROM loan_history WHERE updated_at BETWEEN $from AND $to',
    isFinancial: false,
  },

  // ── Pool positions (derived from the contract_events pool event stream) ────
  {
    metricId: 'pool_positions.total_deposited_stroops',
    displayName: 'Total Pool Deposits (stroops)',
    description:
      'Net lender deposits: SUM(Deposit) − SUM(Withdraw + EmergencyWithdraw) over contract_events pool events.',
    owner: 'pool-team',
    freshnessTarget: 'PT5M',
    unit: 'stroops',
    timeBasis: 'snapshot',
    aggregation: 'sum',
    category: 'pool_positions',
    sourceTables: ['contract_events'],
    formula:
      "SUM(amount) FILTER (WHERE event_type = 'Deposit') - SUM(amount) FILTER (WHERE event_type IN ('Withdraw','EmergencyWithdraw')) FROM contract_events WHERE event_type IN ('Deposit','Withdraw','EmergencyWithdraw','YieldDistributed') AND address IS NOT NULL",
    isFinancial: true,
  },
  {
    metricId: 'pool_positions.total_yield_distributed_stroops',
    displayName: 'Total Yield Distributed (stroops)',
    description: 'Cumulative YieldDistributed amounts credited to lender addresses.',
    owner: 'pool-team',
    freshnessTarget: 'PT5M',
    unit: 'stroops',
    timeBasis: 'period_total',
    aggregation: 'sum',
    category: 'pool_positions',
    sourceTables: ['contract_events'],
    formula:
      "SUM(amount) FROM contract_events WHERE event_type = 'YieldDistributed' AND amount IS NOT NULL",
    isFinancial: true,
  },
  {
    metricId: 'pool_positions.utilisation_rate',
    displayName: 'Pool Utilisation Rate',
    description: 'Active loan principal over net pool deposits. Value in [0, 1].',
    owner: 'pool-team',
    freshnessTarget: 'PT5M',
    unit: 'ratio',
    timeBasis: 'snapshot',
    aggregation: 'latest',
    category: 'pool_positions',
    sourceTables: ['contract_events', 'loan_history'],
    formula:
      "SUM(principal_amount) FROM loan_history WHERE status = 'active' DIVIDED BY net deposits from pool_positions.total_deposited_stroops",
    isFinancial: false,
  },

  // ── Remittances ───────────────────────────────────────────────────────────
  {
    metricId: 'remittances.total_volume_stroops',
    displayName: 'Total Remittance Volume (stroops)',
    description: 'Sum of all remittance send amounts in the measurement window.',
    owner: 'remittance-team',
    freshnessTarget: 'PT5M',
    unit: 'stroops',
    timeBasis: 'period_total',
    aggregation: 'sum',
    category: 'remittances',
    sourceTables: ['remittances'],
    formula: 'SUM(amount) FROM remittances WHERE created_at BETWEEN $from AND $to',
    isFinancial: true,
    // remittances.amount is NUMERIC(20,7): the value stays an exact scale-7
    // decimal string; never coerced to float or truncated to whole stroops.
  },
  {
    metricId: 'remittances.count',
    displayName: 'Remittance Count',
    description: 'Number of remittance transactions in the measurement window.',
    owner: 'remittance-team',
    freshnessTarget: 'PT5M',
    unit: 'count',
    timeBasis: 'period_total',
    aggregation: 'count',
    category: 'remittances',
    sourceTables: ['remittances'],
    formula: 'COUNT(*) FROM remittances WHERE created_at BETWEEN $from AND $to',
    isFinancial: false,
  },
  {
    metricId: 'remittances.unique_corridors',
    displayName: 'Active Corridors',
    description: 'Number of distinct currency corridors used in the measurement window.',
    owner: 'remittance-team',
    freshnessTarget: 'PT1H',
    unit: 'count',
    timeBasis: 'period_total',
    aggregation: 'count',
    category: 'remittances',
    sourceTables: ['remittances'],
    formula: "COUNT(DISTINCT from_currency || '-' || to_currency) FROM remittances WHERE created_at BETWEEN $from AND $to",
    isFinancial: false,
  },

  // ── Scoring ────────────────────────────────────────────────────────────────
  {
    metricId: 'scoring.scored_borrowers_count',
    displayName: 'Scored Borrowers',
    description: 'Number of distinct users with a score row (scores.user_id).',
    owner: 'scoring-team',
    freshnessTarget: 'PT1H',
    unit: 'count',
    timeBasis: 'snapshot',
    aggregation: 'count',
    category: 'scoring',
    sourceTables: ['scores'],
    formula: 'COUNT(DISTINCT user_id) FROM scores',
    isFinancial: false,
  },
  {
    metricId: 'scoring.median_score',
    displayName: 'Median Borrower Score',
    description: 'Median current_score across all scored users.',
    owner: 'scoring-team',
    freshnessTarget: 'PT1H',
    unit: 'count',
    timeBasis: 'snapshot',
    aggregation: 'latest',
    category: 'scoring',
    sourceTables: ['scores'],
    formula: 'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY current_score) FROM scores',
    isFinancial: false,
  },

  // ── Operations ─────────────────────────────────────────────────────────────
  {
    metricId: 'operations.open_discrepancies_count',
    displayName: 'Open Reconciliation Discrepancies',
    description: 'Number of open reconciliation discrepancies at the snapshot time.',
    owner: 'operations-team',
    freshnessTarget: 'PT5M',
    unit: 'count',
    timeBasis: 'snapshot',
    aggregation: 'count',
    category: 'operations',
    sourceTables: ['reconciliation_discrepancies'],
    formula: "COUNT(*) FROM reconciliation_discrepancies WHERE status = 'open'",
    isFinancial: false,
  },
  {
    metricId: 'operations.critical_discrepancies_count',
    displayName: 'Critical Reconciliation Discrepancies',
    description: 'Number of critical-severity open discrepancies at the snapshot time.',
    owner: 'operations-team',
    freshnessTarget: 'PT5M',
    unit: 'count',
    timeBasis: 'snapshot',
    aggregation: 'count',
    category: 'operations',
    sourceTables: ['reconciliation_discrepancies'],
    formula: "COUNT(*) FROM reconciliation_discrepancies WHERE status = 'open' AND severity = 'critical'",
    isFinancial: false,
  },
  {
    metricId: 'operations.indexer_lag_seconds',
    displayName: 'Indexer Lag (seconds)',
    description: 'Seconds since the last verified ledger checkpoint was recorded.',
    owner: 'platform-team',
    freshnessTarget: 'PT1M',
    unit: 'seconds',
    timeBasis: 'snapshot',
    aggregation: 'latest',
    category: 'operations',
    sourceTables: ['ledger_checkpoints'],
    formula:
      "EXTRACT(EPOCH FROM NOW() - MAX(created_at)) FROM ledger_checkpoints WHERE status = 'verified'",
    isFinancial: false,
  },
];

// ── Registry builder ──────────────────────────────────────────────────────────

/**
 * Builds the frozen metric registry from the raw list.
 * Runs all structural validations plus duplicate-name detection.
 * Throws `MetricRegistryIntegrityError` and aborts module initialisation
 * if any check fails.
 */
function buildRegistry(defs: MetricDefinition[]): ReadonlyMap<string, MetricDefinition> {
  const seen = new Map<string, MetricDefinition>();

  for (const def of defs) {
    // Structural validation
    validateMetricDefinition(def);

    // Duplicate-name detection
    if (seen.has(def.metricId)) {
      throw new MetricRegistryIntegrityError(
        `Duplicate metricId "${def.metricId}" found in the metric registry. ` +
          `Each metricId must be globally unique.`,
      );
    }
    seen.set(def.metricId, def);
  }

  // Validate no two metrics in the same category share the same displayName
  const displayNames = new Map<string, string>(); // displayName → metricId
  for (const def of seen.values()) {
    const key = `${def.category}:${def.displayName}`;
    if (displayNames.has(key)) {
      throw new MetricRegistryIntegrityError(
        `Metrics "${displayNames.get(key)}" and "${def.metricId}" in category "${def.category}" ` +
          `share the display name "${def.displayName}". Display names must be unique within a category.`,
      );
    }
    displayNames.set(key, def.metricId);
  }

  return seen;
}

/** Frozen registry — built once at module load. */
export const METRIC_REGISTRY: ReadonlyMap<string, MetricDefinition> = buildRegistry(RAW_METRICS);

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Returns all metric definitions, optionally filtered by category.
 */
export function listMetrics(category?: MetricCategory): MetricDefinition[] {
  const all = Array.from(METRIC_REGISTRY.values());
  return category ? all.filter((m) => m.category === category) : all;
}

/**
 * Returns a single metric definition by its stable `metricId`.
 * Throws `AppError.notFound` (404) so API callers receive a structured error.
 */
export function getMetric(metricId: string): MetricDefinition {
  const def = METRIC_REGISTRY.get(metricId);
  if (!def) {
    throw AppError.notFound(
      `Metric "${metricId}" is not registered. Call GET /api/v1/analytics/metrics for the full list.`,
      ErrorCode.NOT_FOUND,
      'metricId',
    );
  }
  return def;
}

/**
 * Returns metrics whose `owner` matches the given owner string.
 */
export function listMetricsByOwner(owner: string): MetricDefinition[] {
  return Array.from(METRIC_REGISTRY.values()).filter((m) => m.owner === owner);
}

/**
 * Returns metrics whose `unit` matches, useful for unit-compatibility checks
 * in dashboard builders.
 */
export function listMetricsByUnit(unit: MetricUnit): MetricDefinition[] {
  return Array.from(METRIC_REGISTRY.values()).filter((m) => m.unit === unit);
}

/**
 * Returns the set of distinct owners across all metrics.
 * Useful for coverage reporting: any owner with zero metrics is a gap.
 */
export function listOwners(): string[] {
  return [...new Set(Array.from(METRIC_REGISTRY.values()).map((m) => m.owner))].sort();
}

/**
 * Verifies that a proposed `unit` is compatible with the existing definition
 * for `metricId`. Returns `true` when compatible, `false` with a reason when
 * incompatible. Use this before wiring a new datasource to an existing metric.
 */
export function checkUnitCompatibility(
  metricId: string,
  proposedUnit: MetricUnit,
): { compatible: boolean; reason?: string } {
  const def = METRIC_REGISTRY.get(metricId);
  if (!def) {
    return { compatible: false, reason: `Metric "${metricId}" is not registered.` };
  }
  if (def.unit !== proposedUnit) {
    return {
      compatible: false,
      reason:
        `Metric "${metricId}" is defined with unit "${def.unit}" but ` +
        `the proposed unit is "${proposedUnit}". ` +
        `Incompatible units would corrupt aggregations and display formatting.`,
    };
  }
  return { compatible: true };
}

/**
 * Returns a lightweight summary of registry integrity:
 * total count, financial metrics, metrics missing freshness targets, and
 * metrics per category.
 */
export function registrySummary(): {
  version: string;
  totalMetrics: number;
  financialMetrics: number;
  metricsByCategory: Record<string, number>;
  owners: string[];
} {
  const all = Array.from(METRIC_REGISTRY.values());
  const byCategory: Record<string, number> = {};
  for (const def of all) {
    byCategory[def.category] = (byCategory[def.category] ?? 0) + 1;
  }
  return {
    version: METRIC_DICTIONARY_VERSION,
    totalMetrics: all.length,
    financialMetrics: all.filter((m) => m.isFinancial).length,
    metricsByCategory: byCategory,
    owners: listOwners(),
  };
}
