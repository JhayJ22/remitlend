import { createHash, randomUUID } from 'node:crypto';
import { query } from '../db/connection.js';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import logger from '../utils/logger.js';

/**
 * Data quality contracts for critical financial tables (#739).
 *
 * Defines nullability, uniqueness, referential integrity, range, and freshness
 * checks for financial datasets. A run evaluates all enabled contracts and
 * records each result in the append-only data_quality_contract_runs table.
 * assertNoBlockingFailures() blocks downstream report publication with 503
 * when a critical contract fails rather than shipping stale or corrupted data.
 *
 * Design principles:
 * - All amount checks use SQL integer arithmetic (amount <> trunc(amount));
 *   no JavaScript Number is ever used for financial comparisons.
 * - Each contract is a named, versioned SQL expression returning a single
 *   integer row count of violations. Zero violations = pass.
 * - Contracts are static (the registry lives here) but persisted in the DB
 *   so external tooling can audit which contracts are active.
 * - Run results are append-only immutable evidence (guarded by a DB trigger).
 */

export type ContractCheckType =
  | 'nullability'
  | 'uniqueness'
  | 'referential_integrity'
  | 'range'
  | 'freshness';

export type ContractSeverity = 'info' | 'warning' | 'critical';

export type AnalyticsReportType =
  | 'protocol_stats'
  | 'settlement_exceptions'
  | 'discrepancy_ledger';

export interface ContractDefinition {
  name: string;
  table: string;
  checkType: ContractCheckType;
  severity: ContractSeverity;
  /** SQL returning one row with integer-string column `v`. Zero = pass. */
  sql: string;
  description: string;
  /**
   * Which analytics report types this contract must pass before publication.
   * Empty array means the contract runs but never blocks publication.
   * Only critical contracts should block.
   */
  blocksReportTypes: AnalyticsReportType[];
}

export interface ContractCheckResult {
  contractName: string;
  table: string;
  checkType: ContractCheckType;
  severity: ContractSeverity;
  passed: boolean;
  violationCount: number;
  detail: string;
}

export interface ContractRunReport {
  runId: string;
  checkedAt: string;
  passed: boolean;
  criticalFailures: number;
  warnings: number;
  results: ContractCheckResult[];
}

interface QueryResultLike {
  rows: Array<Record<string, unknown>>;
}

export type DataQualityQueryFn = (
  text: string,
  values: unknown[],
) => Promise<QueryResultLike>;

export interface DataQualityContractServiceDeps {
  queryFn?: DataQualityQueryFn | undefined;
  now?: (() => Date) | undefined;
  ledgerFreshnessMs?: number | undefined;
  loanFreshnessMs?: number | undefined;
}

const DEFAULT_LEDGER_FRESHNESS_MS = 10 * 60 * 1000;   // 10 min
const DEFAULT_LOAN_FRESHNESS_MS   = 24 * 60 * 60 * 1000; // 24 h

// ── Static contract registry ──────────────────────────────────────────────────
//
// Each SQL embeds /* dqc:<name> */ so tests can route queries by marker.
// Every check returns exactly one row with integer-string column `v`.

export const DATA_QUALITY_CONTRACTS: ContractDefinition[] = [
  // ── loan_history: nullability ─────────────────────────────────────────────
  {
    name: 'loan_history.loan_id.nullability',
    table: 'loan_history',
    checkType: 'nullability',
    severity: 'critical',
    description: 'Every loan_history row must have a non-null loan_id.',
    blocksReportTypes: ['protocol_stats'],
    sql: `/* dqc:loan_history.loan_id.nullability */
          SELECT COUNT(*)::text AS v FROM loan_history WHERE loan_id IS NULL`,
  },
  {
    name: 'loan_history.borrower_public_key.nullability',
    table: 'loan_history',
    checkType: 'nullability',
    severity: 'critical',
    description: 'Every loan_history row must have a non-empty borrower_public_key.',
    blocksReportTypes: ['protocol_stats'],
    sql: `/* dqc:loan_history.borrower_public_key.nullability */
          SELECT COUNT(*)::text AS v
            FROM loan_history
           WHERE borrower_public_key IS NULL OR borrower_public_key = ''`,
  },
  {
    name: 'loan_history.status.nullability',
    table: 'loan_history',
    checkType: 'nullability',
    severity: 'critical',
    description: 'Every loan_history row must have a non-null status.',
    blocksReportTypes: ['protocol_stats'],
    sql: `/* dqc:loan_history.status.nullability */
          SELECT COUNT(*)::text AS v FROM loan_history WHERE status IS NULL`,
  },

  // ── loan_history: range ───────────────────────────────────────────────────
  {
    name: 'loan_history.principal_amount.range',
    table: 'loan_history',
    checkType: 'range',
    severity: 'critical',
    description:
      'principal_amount must be a positive integer number of stroops ' +
      '(no fractional values, no zeros, no negatives).',
    blocksReportTypes: ['protocol_stats'],
    sql: `/* dqc:loan_history.principal_amount.range */
          SELECT COUNT(*)::text AS v
            FROM loan_history
           WHERE principal_amount IS NULL
              OR principal_amount <= 0
              OR principal_amount <> trunc(principal_amount)`,
  },
  {
    name: 'loan_history.paid_lte_principal.range',
    table: 'loan_history',
    checkType: 'range',
    severity: 'critical',
    description: 'principal_paid must not exceed principal_amount on any row.',
    blocksReportTypes: ['protocol_stats'],
    sql: `/* dqc:loan_history.paid_lte_principal.range */
          SELECT COUNT(*)::text AS v
            FROM loan_history
           WHERE principal_paid IS NOT NULL AND principal_paid > principal_amount`,
  },
  {
    name: 'loan_history.paid_amounts.range',
    table: 'loan_history',
    checkType: 'range',
    severity: 'critical',
    description:
      'principal_paid, interest_paid, and accrued_interest must be ' +
      'non-negative integer stroop values when present.',
    blocksReportTypes: ['protocol_stats'],
    sql: `/* dqc:loan_history.paid_amounts.range */
          SELECT COUNT(*)::text AS v
            FROM loan_history
           WHERE (principal_paid    IS NOT NULL AND (principal_paid    < 0 OR principal_paid    <> trunc(principal_paid)))
              OR (interest_paid     IS NOT NULL AND (interest_paid     < 0 OR interest_paid     <> trunc(interest_paid)))
              OR (accrued_interest  IS NOT NULL AND (accrued_interest  < 0 OR accrued_interest  <> trunc(accrued_interest)))`,
  },
  {
    name: 'loan_history.interest_rate_bps.range',
    table: 'loan_history',
    checkType: 'range',
    severity: 'warning',
    description: 'interest_rate_bps must be in the valid range 0–10000 (0–100% APR).',
    blocksReportTypes: [],
    sql: `/* dqc:loan_history.interest_rate_bps.range */
          SELECT COUNT(*)::text AS v
            FROM loan_history
           WHERE interest_rate_bps < 0 OR interest_rate_bps > 10000`,
  },

  // ── loan_history: freshness ───────────────────────────────────────────────
  {
    name: 'loan_history.freshness',
    table: 'loan_history',
    checkType: 'freshness',
    severity: 'warning',
    description:
      'Warns when the most recently updated loan_history row is ' +
      'older than 24 hours, suggesting the indexer has stopped writing.',
    blocksReportTypes: [],
    sql: `/* dqc:loan_history.freshness */
          SELECT CASE
                   WHEN COUNT(*) > 0
                    AND MAX(updated_at) < NOW() - INTERVAL '86400 seconds'
                   THEN '1' ELSE '0'
                 END AS v
            FROM loan_history`,
  },

  // ── reconciliation_discrepancies: uniqueness ──────────────────────────────
  {
    name: 'reconciliation_discrepancies.dedupe_key.uniqueness',
    table: 'reconciliation_discrepancies',
    checkType: 'uniqueness',
    severity: 'critical',
    description:
      'dedupe_key must be globally unique. Duplicates indicate the ' +
      'immutability trigger or UNIQUE constraint has been bypassed.',
    blocksReportTypes: ['settlement_exceptions', 'discrepancy_ledger'],
    sql: `/* dqc:reconciliation_discrepancies.dedupe_key.uniqueness */
          SELECT COUNT(*)::text AS v
            FROM (
              SELECT dedupe_key
                FROM reconciliation_discrepancies
               GROUP BY dedupe_key
              HAVING COUNT(*) > 1
            ) dup`,
  },

  // ── reconciliation_discrepancies: range ───────────────────────────────────
  {
    name: 'reconciliation_discrepancies.amounts.range',
    table: 'reconciliation_discrepancies',
    checkType: 'range',
    severity: 'critical',
    description:
      'contract_value, indexed_value, and db_value must be non-negative ' +
      'integers (stroops). These are numeric(40,0) columns.',
    blocksReportTypes: ['settlement_exceptions', 'discrepancy_ledger'],
    sql: `/* dqc:reconciliation_discrepancies.amounts.range */
          SELECT COUNT(*)::text AS v
            FROM reconciliation_discrepancies
           WHERE contract_value < 0
              OR indexed_value  < 0
              OR db_value       < 0
              OR contract_value <> trunc(contract_value)
              OR indexed_value  <> trunc(indexed_value)
              OR db_value       <> trunc(db_value)`,
  },

  // ── reconciliation_discrepancies: nullability ─────────────────────────────
  {
    name: 'reconciliation_discrepancies.required_fields.nullability',
    table: 'reconciliation_discrepancies',
    checkType: 'nullability',
    severity: 'critical',
    description:
      'subject_ref, discrepancy_class, asset, and unit must be non-null and non-empty.',
    blocksReportTypes: ['settlement_exceptions', 'discrepancy_ledger'],
    sql: `/* dqc:reconciliation_discrepancies.required_fields.nullability */
          SELECT COUNT(*)::text AS v
            FROM reconciliation_discrepancies
           WHERE subject_ref IS NULL OR subject_ref = ''
              OR discrepancy_class IS NULL OR discrepancy_class = ''
              OR asset IS NULL OR asset = ''
              OR unit IS NULL OR unit = ''`,
  },

  // ── reconciliation_discrepancies: freshness ───────────────────────────────
  {
    name: 'reconciliation_discrepancies.open.freshness',
    table: 'reconciliation_discrepancies',
    checkType: 'freshness',
    severity: 'warning',
    description:
      'Warns when the most recently observed open discrepancy is ' +
      'older than 48 hours without update.',
    blocksReportTypes: [],
    sql: `/* dqc:reconciliation_discrepancies.open.freshness */
          SELECT CASE
                   WHEN COUNT(*) > 0
                    AND MAX(last_observed_at) FILTER (WHERE status = 'open')
                        < NOW() - INTERVAL '172800 seconds'
                   THEN '1' ELSE '0'
                 END AS v
            FROM reconciliation_discrepancies`,
  },

  // ── ledger_checkpoints: range ─────────────────────────────────────────────
  {
    name: 'ledger_checkpoints.range_end.range',
    table: 'ledger_checkpoints',
    checkType: 'range',
    severity: 'critical',
    description: 'range_end must be >= range_start on every ledger checkpoint row.',
    blocksReportTypes: ['protocol_stats', 'settlement_exceptions', 'discrepancy_ledger'],
    sql: `/* dqc:ledger_checkpoints.range_end.range */
          SELECT COUNT(*)::text AS v
            FROM ledger_checkpoints
           WHERE range_end < range_start`,
  },

  // ── ledger_checkpoints: freshness ─────────────────────────────────────────
  {
    name: 'ledger_checkpoints.verified.freshness',
    table: 'ledger_checkpoints',
    checkType: 'freshness',
    severity: 'critical',
    description:
      'A verified ledger checkpoint must have been recorded in the last 10 minutes. ' +
      'No recent verified checkpoint means the indexer may be down.',
    blocksReportTypes: ['protocol_stats', 'settlement_exceptions', 'discrepancy_ledger'],
    sql: `/* dqc:ledger_checkpoints.verified.freshness */
          SELECT CASE
                   WHEN COUNT(*) = 0
                     OR MAX(created_at) FILTER (WHERE status = 'verified')
                        < NOW() - INTERVAL '600 seconds'
                   THEN '1' ELSE '0'
                 END AS v
            FROM ledger_checkpoints`,
  },

  // ── contract_events: uniqueness ───────────────────────────────────────────
  {
    name: 'contract_events.event_id.uniqueness',
    table: 'contract_events',
    checkType: 'uniqueness',
    severity: 'critical',
    description:
      'event_id must be globally unique in contract_events. Duplicates ' +
      'cause double-counting in protocol stats and settlement reports.',
    blocksReportTypes: ['protocol_stats'],
    sql: `/* dqc:contract_events.event_id.uniqueness */
          SELECT COUNT(*)::text AS v
            FROM (
              SELECT event_id
                FROM contract_events
               GROUP BY event_id
              HAVING COUNT(*) > 1
            ) dup`,
  },

  // ── contract_events: range ────────────────────────────────────────────────
  {
    name: 'contract_events.amount.range',
    table: 'contract_events',
    checkType: 'range',
    severity: 'critical',
    description:
      'When present, contract_events.amount must be a whole integer ' +
      '(no fractional stroops). Fractional amounts corrupt protocol volume stats.',
    blocksReportTypes: ['protocol_stats'],
    sql: `/* dqc:contract_events.amount.range */
          SELECT COUNT(*)::text AS v
            FROM contract_events
           WHERE amount IS NOT NULL AND amount <> trunc(amount)`,
  },
  {
    name: 'contract_events.ledger.range',
    table: 'contract_events',
    checkType: 'range',
    severity: 'warning',
    description: 'contract_events.ledger must be a positive integer.',
    blocksReportTypes: [],
    sql: `/* dqc:contract_events.ledger.range */
          SELECT COUNT(*)::text AS v
            FROM contract_events
           WHERE ledger <= 0`,
  },

  // ── contract_events: referential integrity ────────────────────────────────
  {
    name: 'contract_events.loan_id.referential_integrity',
    table: 'contract_events',
    checkType: 'referential_integrity',
    severity: 'warning',
    description:
      'contract_events rows that carry a loan_id should have a ' +
      'corresponding loan_history row.',
    blocksReportTypes: [],
    sql: `/* dqc:contract_events.loan_id.referential_integrity */
          SELECT COUNT(*)::text AS v
            FROM contract_events ce
           WHERE ce.loan_id IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM loan_history lh WHERE lh.loan_id = ce.loan_id
             )`,
  },
];

// ── Contracts by report type ──────────────────────────────────────────────────

function contractsBlockingReport(
  reportType: AnalyticsReportType,
): ContractDefinition[] {
  return DATA_QUALITY_CONTRACTS.filter((c) =>
    c.blocksReportTypes.includes(reportType),
  );
}

// ── Service ───────────────────────────────────────────────────────────────────

export class DataQualityContractService {
  private readonly queryFn: DataQualityQueryFn;
  private readonly now: () => Date;

  constructor(deps: DataQualityContractServiceDeps = {}) {
    this.queryFn = deps.queryFn ?? ((text, values) => query(text, values));
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Runs every enabled contract (or a named subset) and persists each result.
   * Never throws — query errors on individual contracts are captured as failed
   * results rather than aborting the whole run.
   */
  async run(contractNames?: string[]): Promise<ContractRunReport> {
    const runId = randomUUID();
    const checkedAt = this.now().toISOString();
    const contracts = DATA_QUALITY_CONTRACTS.filter(
      (c) => !contractNames || contractNames.includes(c.name),
    );

    const results: ContractCheckResult[] = [];

    for (const contract of contracts) {
      let passed = false;
      let violationCount = 0;
      let detail: string;

      try {
        const r = await this.queryFn(contract.sql, []);
        const raw = r.rows[0] as { v?: string | number } | undefined;
        violationCount = Number(raw?.v ?? 0);
        passed = violationCount === 0;
        detail = passed
          ? `${contract.name} OK`
          : `${violationCount} violation(s) in ${contract.table} (${contract.checkType})`;

        if (!passed && contract.severity === 'critical') {
          logger.error('DATA_QUALITY_CONTRACT_FAILED', {
            alert: 'data_quality_contract_critical',
            contractName: contract.name,
            table: contract.table,
            checkType: contract.checkType,
            violationCount,
          });
        }
      } catch (err) {
        passed = false;
        violationCount = 0;
        detail = `Check error for ${contract.name}: ${
          err instanceof Error ? err.message : String(err)
        }`;
        logger.warn('Data quality contract check threw an error', {
          contractName: contract.name,
          error: err,
        });
      }

      results.push({
        contractName: contract.name,
        table: contract.table,
        checkType: contract.checkType,
        severity: contract.severity,
        passed,
        violationCount,
        detail,
      });

      // Persist result — append-only.
      try {
        await this.queryFn(
          `INSERT INTO data_quality_contract_runs
             (contract_name, run_id, passed, violation_count, detail)
           VALUES ($1, $2, $3, $4, $5)`,
          [contract.name, runId, passed, violationCount, detail],
        );
      } catch (persistErr) {
        logger.error('Failed to persist data quality contract run result', {
          contractName: contract.name,
          runId,
          error: persistErr,
        });
      }
    }

    const criticalFailures = results.filter(
      (r) => !r.passed && r.severity === 'critical',
    ).length;
    const warnings = results.filter(
      (r) => !r.passed && r.severity === 'warning',
    ).length;

    return { runId, checkedAt, passed: criticalFailures === 0, criticalFailures, warnings, results };
  }

  /**
   * Runs only contracts relevant to the given report type. Throws
   * AppError.serviceUnavailable (503) when any critical contract fails,
   * preventing publication without partial financial side effects.
   */
  async assertNoBlockingFailures(reportType: AnalyticsReportType): Promise<void> {
    const relevant = contractsBlockingReport(reportType).map((c) => c.name);
    if (relevant.length === 0) return;

    const report = await this.run(relevant);
    if (!report.passed) {
      const failing = report.results.filter(
        (r) => !r.passed && r.severity === 'critical',
      );
      throw AppError.serviceUnavailable(
        `Analytics export blocked: ${failing.length} critical data quality contract(s) failed` +
          ` for report type '${reportType}': ${failing.map((r) => r.contractName).join(', ')}`,
        ErrorCode.SERVICE_UNAVAILABLE,
      );
    }
  }

  /**
   * Syncs the in-process contract registry to data_quality_contracts.
   * Called at startup so external tooling can audit which contracts are active.
   */
  async syncRegistry(): Promise<void> {
    for (const contract of DATA_QUALITY_CONTRACTS) {
      try {
        await this.queryFn(
          `INSERT INTO data_quality_contracts
             (contract_name, table_name, check_type, severity, config)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT (contract_name) DO UPDATE
             SET table_name = EXCLUDED.table_name,
                 check_type = EXCLUDED.check_type,
                 severity   = EXCLUDED.severity,
                 config     = EXCLUDED.config`,
          [
            contract.name,
            contract.table,
            contract.checkType,
            contract.severity,
            JSON.stringify({ description: contract.description }),
          ],
        );
      } catch (err) {
        logger.warn('Failed to sync data quality contract registry entry', {
          contractName: contract.name,
          error: err,
        });
      }
    }
    logger.info('Data quality contract registry synced', {
      count: DATA_QUALITY_CONTRACTS.length,
    });
  }

  /** Returns the latest run result for each contract. */
  async getLatestRunResults(): Promise<Array<Record<string, unknown>>> {
    const result = await this.queryFn(
      `SELECT DISTINCT ON (contract_name)
              contract_name, run_id, passed, violation_count, detail, checked_at
         FROM data_quality_contract_runs
        ORDER BY contract_name, checked_at DESC`,
      [],
    );
    return result.rows as Array<Record<string, unknown>>;
  }

  /** Returns the full run history for a named contract, newest first. */
  async getContractHistory(
    contractName: string,
    limit = 50,
  ): Promise<Array<Record<string, unknown>>> {
    const result = await this.queryFn(
      `SELECT run_id, passed, violation_count, detail, checked_at
         FROM data_quality_contract_runs
        WHERE contract_name = $1
        ORDER BY checked_at DESC
        LIMIT $2`,
      [contractName, Math.min(limit, 200)],
    );
    return result.rows as Array<Record<string, unknown>>;
  }
}

export const dataQualityContractService = new DataQualityContractService();

export function dataQualityRegistryDigest(): string {
  const canonical = DATA_QUALITY_CONTRACTS.map((c) =>
    JSON.stringify({ name: c.name, checkType: c.checkType, severity: c.severity }),
  ).join('\n');
  return createHash('sha256').update(canonical).digest('hex');
}
