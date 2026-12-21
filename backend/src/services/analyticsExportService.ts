import { createHash, randomBytes } from 'node:crypto';
import { query } from '../db/connection.js';
import logger from '../utils/logger.js';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import { SCALE_DECIMALS, MODE, DISPLAY_DP } from '../money/policy.generated.js';
import { computeProtocolStats, computeExceptionSummary } from './analyticsService.js';
import {
  ANALYTICS_EXPORT_AMOUNT_FIELDS,
  ANALYTICS_EXPORT_MAX_BYTES,
  ANALYTICS_EXPORT_MAX_FUTURE_MS,
  ANALYTICS_EXPORT_MAX_ROWS,
  ANALYTICS_EXPORT_MAX_WINDOW_DAYS,
  ANALYTICS_EXPORT_REDACTION_POLICIES,
  type AnalyticsExportBucket,
  type AnalyticsExportFormat,
  type AnalyticsExportLineage,
  type AnalyticsExportLineageSource,
  type AnalyticsExportMoneyUnits,
  type AnalyticsExportReportType,
  type AnalyticsExportRequest,
  type AnalyticsExportResolvedFilters,
} from '../schemas/analyticsExportSchemas.js';

/**
 * Generates the canonical bytes for a regulated analytics report (#737).
 *
 * The payload is produced server-side so its digest is computed before
 * signing: a manifest is never issued for bytes the backend has not seen.
 * Alongside the payload this service captures the lineage the manifest signs:
 * source checkpoints (indexer ledger checkpoints, latest indexed contract
 * event, projection-table watermark, database snapshot time), the money unit
 * policy for every amount field, and the redaction policy applied to
 * subject-level identifiers.
 */

export interface AnalyticsExportMoneyUnitsLocal {
  // Re-exported via schema; keep this stub so callers don't need to change imports.
}

export { type AnalyticsExportLineage, type AnalyticsExportLineageSource, type AnalyticsExportMoneyUnits };

export interface GeneratedAnalyticsExport {
  reportType: AnalyticsExportReportType;
  format: AnalyticsExportFormat;
  filters: AnalyticsExportResolvedFilters;
  payload: string;
  contentType: string;
  filename: string;
  rowCount: number;
  sha256: string;
  generatedAt: string;
  lineage: AnalyticsExportLineage;
}

interface QueryResultLike {
  rows: Array<Record<string, unknown>>;
}

export type AnalyticsExportQueryFn = (
  text: string,
  values: unknown[],
) => Promise<QueryResultLike>;

export interface AnalyticsExportServiceDeps {
  queryFn?: AnalyticsExportQueryFn | undefined;
  now?: (() => Date) | undefined;
  computeStats?: typeof computeProtocolStats | undefined;
  computeExceptions?: typeof computeExceptionSummary | undefined;
  pseudonym?: ((subject: string) => string) | undefined;
  pepper?: string | undefined;
  maxBytes?: number | undefined;
}

/** Resolves the shared salt used for requester binding and subject pseudonyms. */
export function resolveAnalyticsExportPepper(): string {
  const configured = process.env.ANALYTICS_EXPORT_PEPPER;
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') {
    logger.warn('Analytics export pepper is ephemeral; configure ANALYTICS_EXPORT_PEPPER');
  }
  return randomBytes(32).toString('hex');
}

/** Daily rotating salted digest; never exposes the raw subject or wallet. */
export function deriveDailyPseudonym(
  pepper: string,
  domain: 'requester' | 'subject',
  value: string,
  day: string,
): string {
  return createHash('sha256').update(`${pepper}\n${domain}\n${day}\n${value}`).digest('hex');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function csvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  if (raw.includes('"') || raw.includes(',') || raw.includes('\n') || raw.includes('\r')) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

function toCsv(columns: string[], rows: Array<Array<string | number>>): string {
  const lines = [columns.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  return `${lines.join('\n')}\n`;
}

function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function failUnavailable(context: string, error: unknown): never {
  logger.error('Analytics export dependency failure', { context, error });
  throw AppError.serviceUnavailable(
    'Analytics report generation is unavailable',
    ErrorCode.SERVICE_UNAVAILABLE,
  );
}

type ProtocolStatsResult = Awaited<ReturnType<typeof computeProtocolStats>>;
type ExceptionSummaryResult = Awaited<ReturnType<typeof computeExceptionSummary>>;

export class AnalyticsExportService {
  private readonly queryFn: AnalyticsExportQueryFn;
  private readonly now: () => Date;
  private readonly computeStats: typeof computeProtocolStats;
  private readonly computeExceptions: typeof computeExceptionSummary;
  private readonly pseudonym: (subject: string) => string;
  private readonly maxBytes: number;

  constructor(deps: AnalyticsExportServiceDeps = {}) {
    this.queryFn = deps.queryFn ?? ((text, values) => query(text, values));
    this.now = deps.now ?? (() => new Date());
    this.computeStats = deps.computeStats ?? computeProtocolStats;
    this.computeExceptions = deps.computeExceptions ?? computeExceptionSummary;
    this.maxBytes =
      deps.maxBytes ??
      Number(process.env.ANALYTICS_EXPORT_MAX_BYTES ?? ANALYTICS_EXPORT_MAX_BYTES);

    const pepper =
      deps.pepper ?? process.env.ANALYTICS_EXPORT_PEPPER ?? resolveAnalyticsExportPepper();
    this.pseudonym =
      deps.pseudonym ??
      ((subject: string) =>
        deriveDailyPseudonym(pepper, 'subject', subject, this.now().toISOString().slice(0, 10)));
  }

  /** Resolves request filters into the canonical window recorded in the manifest. */
  resolveFilters(input: AnalyticsExportRequest): AnalyticsExportResolvedFilters {
    const minute = 60_000;
    const now = this.now();
    const raw = input.filters ?? {};
    const to = raw.to ? new Date(raw.to) : new Date(Math.floor(now.getTime() / minute) * minute);
    const from = raw.from ? new Date(raw.from) : new Date(to.getTime() - 30 * 24 * 3600 * 1000);

    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw AppError.badRequest(
        'filters.from and filters.to must be ISO-8601 timestamps',
        ErrorCode.VALIDATION_ERROR,
        'filters.from',
      );
    }
    if (from.getTime() >= to.getTime()) {
      throw AppError.badRequest(
        'filters.from must be before filters.to',
        ErrorCode.VALIDATION_ERROR,
        'filters.from',
      );
    }
    const windowDays = (to.getTime() - from.getTime()) / (24 * 3600 * 1000);
    if (windowDays > ANALYTICS_EXPORT_MAX_WINDOW_DAYS) {
      throw AppError.badRequest(
        `Report window must not exceed ${ANALYTICS_EXPORT_MAX_WINDOW_DAYS} days`,
        ErrorCode.VALIDATION_ERROR,
        'filters.to',
      );
    }
    if (to.getTime() > now.getTime() + ANALYTICS_EXPORT_MAX_FUTURE_MS) {
      throw AppError.badRequest(
        'filters.to is in the future',
        ErrorCode.VALIDATION_ERROR,
        'filters.to',
      );
    }

    const resolved: AnalyticsExportResolvedFilters = {
      from: from.toISOString(),
      to: to.toISOString(),
    };
    const bucket = raw.bucket ?? (input.reportType === 'protocol_stats' ? 'day' : undefined);
    if (bucket) resolved.bucket = bucket as AnalyticsExportBucket;
    if (raw.status) resolved.status = raw.status;
    if (raw.severity) resolved.severity = raw.severity;
    return resolved;
  }

  async generate(input: AnalyticsExportRequest): Promise<GeneratedAnalyticsExport> {
    const filters = this.resolveFilters(input);
    const generatedAt = this.now().toISOString();

    let payload: string;
    let rowCount: number;

    switch (input.reportType) {
      case 'protocol_stats': {
        const report = await this.buildProtocolStats(filters);
        payload = input.format === 'json' ? toJson(report.stats) : report.csv;
        rowCount = report.rowCount;
        break;
      }
      case 'settlement_exceptions': {
        const report = await this.buildExceptionSummary(filters);
        payload = input.format === 'json' ? toJson(report.summary) : report.csv;
        rowCount = report.rowCount;
        break;
      }
      case 'discrepancy_ledger': {
        const report = await this.buildDiscrepancyLedger(filters);
        payload = input.format === 'json' ? toJson(report.rows) : report.csv;
        rowCount = report.rowCount;
        break;
      }
      default:
        throw AppError.badRequest(
          'Unsupported report type',
          ErrorCode.VALIDATION_ERROR,
          'reportType',
        );
    }

    if (rowCount > ANALYTICS_EXPORT_MAX_ROWS) {
      throw AppError.badRequest(
        `Report exceeds the ${ANALYTICS_EXPORT_MAX_ROWS}-row export cap`,
        ErrorCode.VALIDATION_ERROR,
      );
    }
    const byteLength = Buffer.byteLength(payload, 'utf8');
    if (byteLength > this.maxBytes) {
      throw AppError.badRequest(
        `Report exceeds the ${this.maxBytes}-byte export cap`,
        ErrorCode.VALIDATION_ERROR,
      );
    }

    const contentType =
      input.format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8';
    const filename = `${input.reportType}-${filters.from.slice(0, 10)}_${filters.to.slice(0, 10)}.${input.format}`;

    return {
      reportType: input.reportType,
      format: input.format,
      filters,
      payload,
      contentType,
      filename,
      rowCount,
      sha256: sha256(payload),
      generatedAt,
      lineage: {
        sourceCheckpoints: await this.captureSourceCheckpoints(input.reportType, filters),
        moneyUnits: this.moneyUnitsFor(input.reportType),
        redactionPolicy: ANALYTICS_EXPORT_REDACTION_POLICIES[input.reportType],
      },
    };
  }

  /**
   * Captures the lineage checkpoints signed into the manifest. Every capture
   * query must succeed: an export whose lineage cannot be proven is rejected
   * with 503 rather than shipped with a silent gap.
   */
  private async captureSourceCheckpoints(
    reportType: AnalyticsExportReportType,
    filters: AnalyticsExportResolvedFilters,
  ): Promise<AnalyticsExportLineageSource[]> {
    try {
      const checkpointRes = await this.queryFn(
        `SELECT COALESCE(MAX(range_end), 0)::text AS latest,
                COUNT(*) FILTER (WHERE status = 'suspect')::int AS suspect
           FROM ledger_checkpoints`,
        [],
      );
      const checkpointRow = checkpointRes.rows[0] as
        | { latest?: string | number; suspect?: string | number }
        | undefined;

      const eventRes = await this.queryFn(
        'SELECT COALESCE(MAX(ledger), 0)::text AS latest FROM contract_events',
        [],
      );
      const eventRow = eventRes.rows[0] as { latest?: string | number } | undefined;

      const snapshotRes = await this.queryFn('SELECT CURRENT_TIMESTAMP AS snapshot_at', []);
      const snapshotRow = snapshotRes.rows[0] as { snapshot_at?: string | Date } | undefined;
      const snapshotAt = snapshotRow?.snapshot_at
        ? new Date(snapshotRow.snapshot_at).toISOString()
        : this.now().toISOString();

      const projection =
        reportType === 'protocol_stats'
          ? { table: 'loan_history', column: 'created_at' }
          : { table: 'reconciliation_discrepancies', column: 'detected_at' };
      const projectionRes = await this.queryFn(
        `SELECT COALESCE(MAX(${projection.column})::text, '') AS latest, COUNT(*)::int AS rows
           FROM ${projection.table}
          WHERE ${projection.column} >= $1 AND ${projection.column} <= $2`,
        [new Date(filters.from), new Date(filters.to)],
      );
      const projectionRow = projectionRes.rows[0] as
        | { latest?: string | null; rows?: string | number }
        | undefined;

      return [
        {
          source: 'ledger_checkpoints',
          checkpoint: `ledger:${String(checkpointRow?.latest ?? 0)}`,
          status: Number(checkpointRow?.suspect ?? 0) > 0 ? 'suspect' : 'verified',
        },
        {
          source: 'contract_events',
          checkpoint: `ledger:${String(eventRow?.latest ?? 0)}`,
          status: 'verified',
        },
        {
          source: 'postgres',
          checkpoint: `snapshot:${snapshotAt}`,
          status: 'verified',
        },
        {
          source: projection.table,
          checkpoint: `rows:${String(projectionRow?.rows ?? 0)}@${projectionRow?.latest || 'empty'}`,
          status: 'verified',
        },
      ];
    } catch (error) {
      return failUnavailable('lineage capture', error);
    }
  }

  private moneyUnitsFor(reportType: AnalyticsExportReportType): AnalyticsExportMoneyUnits {
    const amountFields = ANALYTICS_EXPORT_AMOUNT_FIELDS[reportType];
    return {
      unit: 'stroops',
      representation: amountFields.length > 0 ? 'integer-strings' : 'not-applicable',
      scale: SCALE_DECIMALS,
      roundingMode: MODE,
      displayDp: DISPLAY_DP,
      amountFields,
    };
  }

  private async buildProtocolStats(
    filters: AnalyticsExportResolvedFilters,
  ): Promise<{ stats: ProtocolStatsResult; csv: string; rowCount: number }> {
    const bucket: AnalyticsExportBucket = filters.bucket ?? 'day';
    let stats: ProtocolStatsResult | undefined;
    try {
      stats = await this.computeStats(new Date(filters.from), new Date(filters.to), bucket);
    } catch (error) {
      failUnavailable('protocol stats computation', error);
    }
    if (!stats) failUnavailable('protocol stats computation', new Error('no result'));

    const rows: Array<Array<string | number>> = [];
    for (const [status, count] of Object.entries(stats.loansByStatus ?? {})) {
      rows.push(['loansByStatus', status, count, '', '', '', '']);
    }
    for (const point of stats.volumeByBucket ?? []) {
      rows.push([
        'volumeByBucket',
        point.timestamp,
        point.totalOriginated,
        point.totalRepaid,
        '',
        '',
        '',
      ]);
    }
    for (const [corridor, rate] of Object.entries(stats.defaultRateByCorridor ?? {})) {
      rows.push(['defaultRateByCorridor', corridor, rate, '', '', '', '']);
    }
    for (const band of stats.scoreDistribution ?? []) {
      rows.push(['scoreDistribution', band.bucket, band.count, '', '', '', '']);
    }

    return {
      stats,
      csv: toCsv(['section', 'label', 'value', 'value2', 'value3', 'value4', 'value5'], rows),
      rowCount: rows.length,
    };
  }

  private async buildExceptionSummary(
    filters: AnalyticsExportResolvedFilters,
  ): Promise<{ summary: Record<string, unknown>; csv: string; rowCount: number }> {
    let summary: ExceptionSummaryResult | undefined;
    try {
      summary = await this.computeExceptions(new Date(filters.from), new Date(filters.to));
    } catch (error) {
      failUnavailable('exception summary computation', error);
    }
    if (!summary) failUnavailable('exception summary computation', new Error('no result'));

    const rows: Array<Array<string | number>> = [];
    for (const bucket of summary.bySource ?? []) {
      rows.push([
        'bySource',
        bucket.source,
        bucket.ageBucket,
        bucket.open,
        bucket.resolved,
        bucket.critical,
        '',
      ]);
    }
    for (const recent of summary.recent ?? []) {
      rows.push([
        'recent',
        String(recent.id),
        this.pseudonym(recent.subjectRef),
        recent.source,
        recent.severity,
        recent.status,
        recent.detectedAt ?? '',
      ]);
    }

    const redacted = {
      ...summary,
      recent: (summary.recent ?? []).map((recent) => ({
        ...recent,
        subjectRef: this.pseudonym(recent.subjectRef),
      })),
    };

    return {
      summary: redacted as Record<string, unknown>,
      csv: toCsv(['section', 'idOrSource', 'subjectOrAge', 'value1', 'value2', 'value3', 'value4'], rows),
      rowCount: rows.length,
    };
  }

  private async buildDiscrepancyLedger(
    filters: AnalyticsExportResolvedFilters,
  ): Promise<{ rows: Array<Record<string, string | number>>; csv: string; rowCount: number }> {
    const conditions: string[] = ['detected_at >= $1', 'detected_at <= $2'];
    const values: unknown[] = [new Date(filters.from), new Date(filters.to)];
    if (filters.status) {
      values.push(filters.status);
      conditions.push(`status = $${values.length}`);
    }
    if (filters.severity) {
      values.push(filters.severity);
      conditions.push(`severity = $${values.length}`);
    }

    let result: QueryResultLike | undefined;
    try {
      result = await this.queryFn(
        `SELECT id, subject_ref, discrepancy_class, contract_value, db_value, severity, status, detected_at
           FROM reconciliation_discrepancies
          WHERE ${conditions.join(' AND ')}
          ORDER BY detected_at DESC, id DESC`,
        values,
      );
    } catch (error) {
      failUnavailable('discrepancy ledger read', error);
    }
    if (!result) failUnavailable('discrepancy ledger read', new Error('no result'));

    const records = result.rows.map((row) => ({
      id: Number(row.id),
      subjectHash: this.pseudonym(String(row.subject_ref)),
      type: String(row.discrepancy_class),
      expectedValue: String(row.contract_value),
      actualValue: String(row.db_value),
      severity: String(row.severity),
      status: String(row.status),
      detectedAt: row.detected_at ? new Date(row.detected_at).toISOString() : '',
    }));

    return {
      rows: records,
      csv: toCsv(
        [
          'id',
          'subjectHash',
          'type',
          'expectedValue',
          'actualValue',
          'severity',
          'status',
          'detectedAt',
        ],
        records.map((r) => [
          r.id as string | number,
          r.subjectHash as string | number,
          r.type as string | number,
          r.expectedValue as string | number,
          r.actualValue as string | number,
          r.severity as string | number,
          r.status as string | number,
          r.detectedAt as string | number,
        ]),
      ),
      rowCount: records.length,
    };
  }
}

export const analyticsExportService = new AnalyticsExportService();
