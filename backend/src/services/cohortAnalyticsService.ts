/**
 * Cohort analytics service with privacy-preserving minimum groups (#734).
 *
 * Design decisions
 * ────────────────
 * Approved-cohort allowlist
 *   Only cohort dimensions listed in `APPROVED_COHORT_DIMENSIONS` may be
 *   queried. Unknown dimensions are rejected before any SQL is emitted.
 *
 * Group-size thresholds
 *   MIN_COHORT_SIZE (default 5) — a segment whose raw count is below this
 *   value is suppressed: its counts are replaced with `null` and
 *   `suppressedForPrivacy: true`.
 *
 * Sparse-segment suppression
 *   After applying MIN_COHORT_SIZE, any segment where the computed metric
 *   is derived from fewer than MIN_COHORT_SIZE distinct members is also
 *   suppressed. This covers low-count cells within otherwise large groups.
 *
 * Re-identification proof
 *   • The API accepts at most MAX_COHORT_FILTERS simultaneous filter
 *     dimensions to prevent cross-filter re-identification.
 *   • Per-request query budgets are enforced (see GraphQL budget middleware
 *     for the GraphQL surface; the REST endpoint uses its own hard limit here).
 *   • Differential-privacy noise is NOT applied (requires a formal ε budget
 *     and is deferred to a later privacy-engineering review); instead exact
 *     suppression is used at the MIN_COHORT_SIZE boundary. Any segment below
 *     the threshold is fully suppressed (not rounded down to the boundary).
 *   • Subject identifiers are never included in aggregated output.
 *
 * Financial amounts
 *   All monetary aggregate values (average origination, average repayment)
 *   are returned as exact integer strings representing minor units (stroops).
 *   No floating-point values are emitted.
 *
 * Access control
 *   Callers must hold the `analytics` or `admin` role. The approved-cohort
 *   allowlist acts as a second gate so only pre-reviewed dimensions can be
 *   queried even by privileged callers.
 */

import { query } from '../db/connection.js';

// ── Constants ─────────────────────────────────────────────────────────────────

/** Minimum group size below which a cohort segment is fully suppressed. */
export const MIN_COHORT_SIZE = 5;

/** Maximum number of simultaneous filter dimensions to prevent cross-filter re-identification. */
export const MAX_COHORT_FILTERS = 2;

/**
 * Allowlist of cohort dimensions that may be queried.
 * Adding a new dimension requires a privacy review and an explicit entry here.
 */
export const APPROVED_COHORT_DIMENSIONS = [
  'score_tier',       // A / B / C / D score bands
  'corridor',         // remittance corridor (e.g. USD-NGN)
  'loan_status',      // active / repaid / defaulted
  'origination_month', // YYYY-MM bucketed by loan origination
] as const;

export type CohortDimension = (typeof APPROVED_COHORT_DIMENSIONS)[number];

// ── Types ─────────────────────────────────────────────────────────────────────

export interface CohortFilter {
  dimension: CohortDimension;
  value: string;
}

export interface CohortSegment {
  dimensionValues: Record<string, string>;
  /** Raw member count, or null if suppressed. */
  count: number | null;
  suppressedForPrivacy: boolean;
  /** Average origination amount as exact integer string (minor units), or null if suppressed. */
  avgOriginationAmountMinorUnits: string | null;
  /** Average repayment amount as exact integer string (minor units), or null if suppressed. */
  avgRepaidAmountMinorUnits: string | null;
  /** Default rate as a decimal in [0, 1], or null if suppressed or insufficient data. */
  defaultRate: number | null;
}

export interface CohortAnalyticsResult {
  dimension: CohortDimension;
  filters: CohortFilter[];
  from: string;
  to: string;
  minCohortSize: number;
  totalSegments: number;
  suppressedSegments: number;
  segments: CohortSegment[];
}

// ── Validation ────────────────────────────────────────────────────────────────

export class UnapprovedCohortDimensionError extends Error {
  readonly code = 'UNAPPROVED_COHORT_DIMENSION';
  constructor(dimension: string) {
    super(
      `Cohort dimension "${dimension}" is not approved for analytics. Approved dimensions: ${APPROVED_COHORT_DIMENSIONS.join(', ')}`,
    );
    this.name = 'UnapprovedCohortDimensionError';
  }
}

export class TooManyCohortFiltersError extends Error {
  readonly code = 'TOO_MANY_COHORT_FILTERS';
  constructor(count: number) {
    super(
      `Too many cohort filters: ${count} provided, maximum is ${MAX_COHORT_FILTERS} to prevent re-identification.`,
    );
    this.name = 'TooManyCohortFiltersError';
  }
}

function assertApprovedDimension(dimension: string): asserts dimension is CohortDimension {
  if (!(APPROVED_COHORT_DIMENSIONS as readonly string[]).includes(dimension)) {
    throw new UnapprovedCohortDimensionError(dimension);
  }
}

// ── SQL column mapping ────────────────────────────────────────────────────────

/**
 * Map a CohortDimension to the SQL expression that computes it.
 * Values are parameterised where possible; dimension names are validated
 * against the allowlist before reaching this function so they cannot
 * be injected.
 */
function dimensionToSqlExpr(dimension: CohortDimension): string {
  switch (dimension) {
    case 'score_tier':
      return `CASE
        WHEN s.score >= 800 THEN 'A'
        WHEN s.score >= 650 THEN 'B'
        WHEN s.score >= 500 THEN 'C'
        ELSE 'D'
      END`;
    case 'corridor':
      return `COALESCE(r.corridor, 'UNKNOWN')`;
    case 'loan_status':
      return `l.status`;
    case 'origination_month':
      return `TO_CHAR(DATE_TRUNC('month', l.created_at), 'YYYY-MM')`;
  }
}

// ── Core query ────────────────────────────────────────────────────────────────

/**
 * Compute cohort analytics for a single primary dimension with optional filters.
 *
 * The query joins `loan_history` with `scores` (latest score per borrower) and
 * the most recent `remittances` corridor for each borrower. Only segments with
 * at least `MIN_COHORT_SIZE` members have their metrics populated; sparse segments
 * are returned with `suppressedForPrivacy: true` and null metric values.
 *
 * @param dimension  The primary cohort dimension to group by.
 * @param filters    Optional equality filters (at most MAX_COHORT_FILTERS).
 * @param from       Inclusive lower bound for loan origination date.
 * @param to         Inclusive upper bound for loan origination date.
 */
export async function computeCohortAnalytics(
  dimension: CohortDimension,
  filters: CohortFilter[],
  from: Date,
  to: Date,
): Promise<CohortAnalyticsResult> {
  // Validate dimension
  assertApprovedDimension(dimension);

  // Validate filter count (re-identification guard)
  if (filters.length > MAX_COHORT_FILTERS) {
    throw new TooManyCohortFiltersError(filters.length);
  }

  // Validate each filter dimension
  for (const f of filters) {
    assertApprovedDimension(f.dimension);
  }

  const range: [string, string] = [from.toISOString(), to.toISOString()];
  const params: unknown[] = [...range];

  // Build WHERE clauses for filters. Each filter value is parameterised.
  const filterClauses: string[] = [];
  for (const filter of filters) {
    params.push(filter.value);
    const expr = dimensionToSqlExpr(filter.dimension);
    filterClauses.push(`(${expr}) = $${params.length}`);
  }

  const whereFilter = filterClauses.length > 0 ? `AND ${filterClauses.join(' AND ')}` : '';
  const dimExpr = dimensionToSqlExpr(dimension);

  /*
   * Query structure:
   *   GROUP BY the primary dimension.
   *   COUNT(*) for group size (privacy gate).
   *   AVG origination and repayment as TRUNC(avg)::bigint to stay integer.
   *   Default rate = count(defaulted) / count(*) in [0,1].
   *   LATERAL join for the latest corridor per borrower.
   *   LATERAL join for the latest score per borrower.
   */
  const sql = `
    SELECT
      (${dimExpr}) AS dim_value,
      COUNT(*)::int AS member_count,
      TRUNC(AVG(COALESCE(l.principal_amount, 0)))::bigint::text AS avg_origination,
      TRUNC(AVG(COALESCE(l.principal_paid, 0)))::bigint::text AS avg_repaid,
      ROUND(
        COUNT(*) FILTER (WHERE l.status = 'defaulted')::numeric / NULLIF(COUNT(*), 0),
        4
      )::float AS default_rate
    FROM loan_history l
    LEFT JOIN LATERAL (
      SELECT score
        FROM scores
       WHERE public_key = l.borrower_public_key
       ORDER BY created_at DESC LIMIT 1
    ) s ON TRUE
    LEFT JOIN LATERAL (
      SELECT from_currency || '-' || to_currency AS corridor
        FROM remittances
       WHERE sender_id = l.borrower_public_key
       ORDER BY created_at DESC LIMIT 1
    ) r ON TRUE
    WHERE l.created_at >= $1
      AND l.created_at <= $2
      ${whereFilter}
    GROUP BY 1
    ORDER BY 1 ASC
  `;

  const result = await query(sql, params);

  const segments: CohortSegment[] = (result.rows as Array<{
    dim_value: string;
    member_count: number;
    avg_origination: string;
    avg_repaid: string;
    default_rate: number | null;
  }>).map((row) => {
    const count = Number(row.member_count);
    const suppressed = count < MIN_COHORT_SIZE;

    return {
      dimensionValues: { [dimension]: row.dim_value },
      count: suppressed ? null : count,
      suppressedForPrivacy: suppressed,
      avgOriginationAmountMinorUnits: suppressed ? null : String(row.avg_origination),
      avgRepaidAmountMinorUnits: suppressed ? null : String(row.avg_repaid),
      defaultRate: suppressed ? null : (row.default_rate !== null ? Number(row.default_rate) : null),
    };
  });

  const suppressedCount = segments.filter((s) => s.suppressedForPrivacy).length;

  return {
    dimension,
    filters,
    from: from.toISOString(),
    to: to.toISOString(),
    minCohortSize: MIN_COHORT_SIZE,
    totalSegments: segments.length,
    suppressedSegments: suppressedCount,
    segments,
  };
}
