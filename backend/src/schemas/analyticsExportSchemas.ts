import { z } from 'zod';

/**
 * Lineage-aware export manifests for regulated analytics reports (#737).
 *
 * Every analytics export a regulator or operator may rely on is issued as two
 * artifacts: the canonical report bytes (CSV or JSON) and a signed manifest
 * that binds those exact bytes to the schema version, request filters, source
 * checkpoints captured at generation time, the money unit policy, and the
 * redaction policy applied to subject-level fields.
 */

export const ANALYTICS_EXPORT_MANIFEST_SCHEMA_VERSION = 'analytics-export-manifest/v1';

export const ANALYTICS_EXPORT_REPORT_TYPES = [
  'protocol_stats',
  'settlement_exceptions',
  'discrepancy_ledger',
] as const;

export const ANALYTICS_EXPORT_FORMATS = ['csv', 'json'] as const;

/** Time-bucket granularity, mirroring the analytics query surface. */
export const ANALYTICS_EXPORT_BUCKETS = ['day', 'week', 'month'] as const;

export const ANALYTICS_EXPORT_STATUSES = ['open', 'resolved'] as const;

export const ANALYTICS_EXPORT_SEVERITIES = ['info', 'warning', 'critical'] as const;

/** Longest report window an export may cover (leap-year inclusive). */
export const ANALYTICS_EXPORT_MAX_WINDOW_DAYS = 366;

/** Maximum tolerated future skew on the requested `to` bound. */
export const ANALYTICS_EXPORT_MAX_FUTURE_MS = 60 * 1000;

/** Hard row cap for a single report payload. */
export const ANALYTICS_EXPORT_MAX_ROWS = 100_000;

/** Hard payload size cap (bytes); overridable via ANALYTICS_EXPORT_MAX_BYTES. */
export const ANALYTICS_EXPORT_MAX_BYTES = 2_000_000;

export const ANALYTICS_EXPORT_INSTRUCTIONS = '/docs/ANALYTICS_EXPORT_MANIFESTS.md';

export type AnalyticsExportReportType = (typeof ANALYTICS_EXPORT_REPORT_TYPES)[number];
export type AnalyticsExportFormat = (typeof ANALYTICS_EXPORT_FORMATS)[number];
export type AnalyticsExportBucket = (typeof ANALYTICS_EXPORT_BUCKETS)[number];

/**
 * Redaction policy attached to — and signed over by — every export manifest.
 * `subjectPseudonyms` records how subject-level identifiers appear in the
 * payload: either absent (aggregate-only reports) or replaced by a daily
 * rotating salted SHA-256 pseudonym.
 */
export interface AnalyticsExportRedactionPolicy {
  policyId: string;
  subjectPseudonyms: 'none' | 'sha256-daily-salt';
  redactedFields: string[];
  notes: string;
}

export const ANALYTICS_EXPORT_REDACTION_POLICIES: Record<
  AnalyticsExportReportType,
  AnalyticsExportRedactionPolicy
> = {
  protocol_stats: {
    policyId: 'aggregate-only/v1',
    subjectPseudonyms: 'none',
    redactedFields: ['subject-level records'],
    notes:
      'Protocol aggregates only. No wallet address, loan id, or subject-level row is present in the payload.',
  },
  settlement_exceptions: {
    policyId: 'subject-hash/v1',
    subjectPseudonyms: 'sha256-daily-salt',
    redactedFields: ['recent[].subjectRef'],
    notes:
      'Recent exception rows carry a daily rotating salted SHA-256 pseudonym instead of the raw subject reference.',
  },
  discrepancy_ledger: {
    policyId: 'subject-hash/v1',
    subjectPseudonyms: 'sha256-daily-salt',
    redactedFields: ['loanId'],
    notes:
      'The CSV loanId column carries a daily rotating salted SHA-256 pseudonym instead of the raw subject reference. Comparison values stay exact integer strings.',
  },
};

/**
 * Authorization floor per report type, enforced at issuance and at download.
 * `null` means any authenticated principal may request the report.
 */
export const ANALYTICS_EXPORT_REQUIRED_ROLES: Record<AnalyticsExportReportType, 'admin' | null> = {
  protocol_stats: null,
  settlement_exceptions: 'admin',
  discrepancy_ledger: 'admin',
};

/**
 * Fields of the export payload that carry money amounts. Amounts are exact
 * integer strings in the smallest on-chain unit (stroops); the manifest
 * declares the unit, scale, and rounding policy so a verifier never has to
 * guess how to interpret a number.
 */
export const ANALYTICS_EXPORT_AMOUNT_FIELDS: Record<AnalyticsExportReportType, string[]> = {
  protocol_stats: ['volumeByBucket[].totalOriginated', 'volumeByBucket[].totalRepaid'],
  settlement_exceptions: [],
  discrepancy_ledger: ['expectedValue', 'actualValue'],
};

export const analyticsExportFiltersSchema = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    bucket: z.enum(ANALYTICS_EXPORT_BUCKETS).optional(),
    status: z.enum(ANALYTICS_EXPORT_STATUSES).optional(),
    severity: z.enum(ANALYTICS_EXPORT_SEVERITIES).optional(),
  })
  .default({});

export const analyticsExportRequestSchema = z.object({
  reportType: z.enum(ANALYTICS_EXPORT_REPORT_TYPES),
  format: z.enum(ANALYTICS_EXPORT_FORMATS).default('csv'),
  filters: analyticsExportFiltersSchema,
});

export type AnalyticsExportFiltersInput = z.input<typeof analyticsExportFiltersSchema>;
export type AnalyticsExportRequest = z.infer<typeof analyticsExportRequestSchema>;

/** Fully-resolved filter set stored in (and signed over by) the manifest. */
export interface AnalyticsExportMoneyUnits {
  unit: 'stroops';
  representation: 'integer-strings' | 'not-applicable';
  scale: number;
  roundingMode: string;
  displayDp: number;
  amountFields: string[];
}

export interface AnalyticsExportLineageSource {
  source: string;
  checkpoint: string;
  status: 'verified' | 'suspect' | 'unavailable';
}

export interface AnalyticsExportLineage {
  sourceCheckpoints: AnalyticsExportLineageSource[];
  moneyUnits: AnalyticsExportMoneyUnits;
  redactionPolicy: AnalyticsExportRedactionPolicy;
}

export interface AnalyticsExportResolvedFilters {
  from: string;
  to: string;
  bucket?: AnalyticsExportBucket;
  status?: (typeof ANALYTICS_EXPORT_STATUSES)[number];
  severity?: (typeof ANALYTICS_EXPORT_SEVERITIES)[number];
}
