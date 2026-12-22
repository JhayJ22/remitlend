import type { Request, Response } from 'express';
import { query } from '../db/connection.js';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { getLoanConfig } from '../config/loanConfig.js';
import {
  parseKeysetParams,
  buildKeysetClause,
  encodeCursor,
  decodeCursor,
} from '../utils/pagination.js';
import logger from '../utils/logger.js';
import { decimalToNumber, fromStroopsNumber, toStroops } from '../money/decimal.js';
import {
  LEDGER_CLOSE_SECONDS,
  DEFAULT_TERM_LEDGERS,
  DEFAULT_INTEREST_RATE_BPS,
} from '../services/loanAmortizationService.js';

// Re-exported for backward compatibility (unit tests import roundToCents from
// here). The implementation lives in money/decimal.ts.
export { roundToCents } from '../money/decimal.js';

// ─── Thin re-exports of extracted modules (issue #41) ─────────────────────────
// The loan controller was split into focused modules so no controller file
// exceeds the 500-line guideline:
//   - loanDisputeController.ts   → dispute logic (contestDefault)
//   - loanAmortizationController.ts → amortization preview/schedule handlers
//   - loanTxController.ts        → unsigned-transaction builders + submit
export { contestDefault } from './loanDisputeController.js';
export {
  previewLoanAmortizationSchedule,
  getLoanAmortizationSchedule,
} from './loanAmortizationController.js';
export {
  createTestLoan,
  buildCancelLoanTx,
  buildRejectLoanTx,
  markLoanDefaulted,
  submitTransaction,
} from './loanLifecycleController.js';
export {
  requestLoan,
  repayLoan,
  depositCollateral,
  releaseCollateral,
  refinanceLoan,
  extendLoan,
  buildLiquidateLoan,
} from './loanTxController.js';

type BorrowerLoan = {
  loanId: number;
  principal: number;
  accruedInterest: number | null;
  totalRepaid: number;
  totalOwed: number | null;
  nextPaymentDeadline: string;
  status: 'active' | 'repaid' | 'defaulted' | 'pending_indexing';
  borrower: string;
  approvedAt: string | null;
  latestEventType?: string;
};

const getLatestLedger = async (): Promise<number> => {
  const result = await query(
    'SELECT last_indexed_ledger FROM indexer_state ORDER BY id DESC LIMIT 1',
    [],
  );

  return result.rows[0]?.last_indexed_ledger ?? 0;
};

/**
 * GET /api/loans/config
 */
export const getLoanConfigEndpoint = asyncHandler(async (_req: Request, res: Response) => {
  const loanConfig = getLoanConfig();

  res.json({
    success: true,
    data: {
      minScore: loanConfig.minScore,
      maxAmount: loanConfig.maxAmount,
      interestRatePercent: loanConfig.interestRatePercent,
      creditScoreThreshold: loanConfig.creditScoreThreshold,
    },
  });
});

/**
 * Get active loans for a borrower — keyset pagination (#744).
 *
 * Accepts ?cursor=<opaque> and ?limit=<n>. Legacy ?page=N parameters are
 * accepted but trigger a Deprecation header; the offset value is silently
 * ignored and the caller should switch to cursor-based navigation.
 *
 * GET /api/v1/loans/borrower/:borrower
 */
export const getBorrowerLoans = asyncHandler(async (req: Request, res: Response) => {
  const { borrower } = req.params;

  // ── Deprecation header for legacy ?page=N callers ───────────────────────
  if (typeof req.query.page !== 'undefined') {
    res.set('Deprecation', 'true');
    res.set('Sunset', process.env.API_LEGACY_SUNSET ?? 'Fri, 31 Jul 2027 00:00:00 GMT');
    res.set('Link', '</api/v1/loans/borrower/:borrower>; rel="successor-version"; title="Cursor pagination"');
  }

  // ── Keyset pagination params ─────────────────────────────────────────────
  const snapshotSeqRaw = typeof req.query.snapshot_seq === 'string' ? req.query.snapshot_seq : null;
  const cursorRaw = typeof req.query.cursor === 'string' ? req.query.cursor : null;
  const limitRaw = typeof req.query.limit === 'string' ? req.query.limit : null;
  const { snapshotSeq: parsedSnapshotSeq, cursor: parsedCursor, limit } =
    parseKeysetParams(snapshotSeqRaw, cursorRaw, limitRaw);

  const statusFilter = typeof req.query.status === 'string' ? req.query.status : null;
  const fromParam = typeof req.query.from === 'string' ? new Date(req.query.from) : null;
  const toParam = typeof req.query.to === 'string' ? new Date(req.query.to) : null;

  const decodedCursor = parsedCursor ? decodeCursor(parsedCursor) : null;

  // Pin snapshot seq on first page
  let actualSnapshotSeq = parsedSnapshotSeq;
  if (actualSnapshotSeq === BigInt(0)) {
    const maxSeqResult = await query(
      `SELECT COALESCE(MAX(ce.seq), 0) AS max_seq
         FROM contract_events ce
        WHERE ce.address = $1 AND ce.loan_id IS NOT NULL`,
      [borrower],
    );
    actualSnapshotSeq = BigInt(maxSeqResult.rows[0]?.max_seq ?? 0);
  }

  const currentLedger = await getLatestLedger();

  // ── Parameter assembly (placeholder order follows textual SQL order) ──────
  // 1) borrower (loan_summaries WHERE address = ...)
  // 2) snapshot + keyset seek params (ce_max WHERE ...)
  // 3) current ledger (referenced twice: accrued interest + status CASE)
  // 4) outer filters (status / from / to)
  // 5) LIMIT
  const params: unknown[] = [borrower];
  params.push(...keysetParams);

  const ledgerParam = `$${params.length + 1}`;
  params.push(currentLedger);

  let extraWhere = '';
  if (statusFilter && statusFilter !== 'all') {
    params.push(statusFilter);
    extraWhere += ` AND loan_final.status = $${params.length}`;
  }
  if (fromParam) {
    params.push(fromParam.toISOString());
    extraWhere += ` AND loan_final.approved_at >= $${params.length}`;
  }
  if (toParam) {
    params.push(toParam.toISOString());
    extraWhere += ` AND loan_final.approved_at <= $${params.length}`;
  }

  const limitParam = `$${params.length + 1}`;
  params.push(limit + 1);

  const loansQuery = `
    WITH loan_summaries AS (
      SELECT
        ce.loan_id,
        ce.address,
        MAX(CASE WHEN ce.event_type = 'LoanRequested' THEN ce.amount END)::numeric    AS principal,
        MAX(CASE WHEN ce.event_type = 'LoanApproved'  THEN ce.ledger_closed_at END)   AS approved_at,
        MAX(CASE WHEN ce.event_type = 'LoanApproved'  THEN ce.ledger END)             AS approved_ledger,
        MAX(CASE WHEN ce.event_type = 'LoanApproved'  THEN ce.interest_rate_bps END)  AS rate_bps,
        MAX(CASE WHEN ce.event_type = 'LoanApproved'  THEN ce.term_ledgers END)        AS term_ledgers,
        SUM(CASE WHEN ce.event_type = 'LoanRepaid'    THEN ce.amount::numeric ELSE 0 END) AS total_repaid,
        MAX(CASE WHEN ce.event_type = 'LoanDefaulted' THEN 1 ELSE 0 END)              AS is_defaulted,
        (ARRAY_AGG(ce.event_type ORDER BY COALESCE(ce.ledger,0) DESC, ce.ledger_closed_at DESC, ce.id DESC))[1]
                                                                                          AS latest_event_type,
        MAX(ce.created_at)  AS created_at,
        MAX(ce.seq)         AS seq
      FROM contract_events ce
      WHERE ce.address = $1 AND ce.loan_id IS NOT NULL
      GROUP BY ce.loan_id, ce.address
    ),
    ce_max AS (
      SELECT * FROM loan_summaries WHERE ${keysetWhere}
    ),
    loan_calculations AS (
      SELECT *,
        COALESCE(rate_bps,     ${DEFAULT_INTEREST_RATE_BPS}) AS effective_rate_bps,
        COALESCE(term_ledgers, ${DEFAULT_TERM_LEDGERS})      AS effective_term_ledgers,
        COALESCE(approved_ledger, 0)                         AS effective_approved_ledger
      FROM ce_max
    ),
    loan_fin AS (
      SELECT *,
        (principal * effective_rate_bps * GREATEST(0, ${ledgerParam} - effective_approved_ledger))
            / (10000 * effective_term_ledgers) AS accrued_interest
      FROM loan_calculations
    ),
    loan_final AS (
      SELECT *,
        (principal + accrued_interest - total_repaid) AS total_owed,
        CASE WHEN approved_at IS NOT NULL
             THEN (approved_at + (effective_term_ledgers * ${LEDGER_CLOSE_SECONDS} || ' seconds')::interval)
             ELSE NOW()
        END AS next_payment_deadline,
        CASE
          WHEN approved_ledger IS NULL OR approved_ledger = 0 OR ${ledgerParam} < approved_ledger
            THEN 'pending_indexing'
          WHEN is_defaulted = 1 THEN 'defaulted'
          WHEN (principal + accrued_interest - total_repaid) > 0.01 THEN 'active'
          ELSE 'repaid'
        END AS status
      FROM loan_fin
    )
    SELECT *
    FROM loan_final
    WHERE 1=1${extraWhere}
    ORDER BY created_at DESC, seq DESC
    LIMIT ${limitParam}
  `;

  const result = await query(loansQuery, params);
  const rows = result.rows;
  const hasNext = rows.length > limit;
  const trimmedRows = hasNext ? rows.slice(0, limit) : rows;

  const loans: BorrowerLoan[] = trimmedRows.map((row: Record<string, unknown>) => {
    const isPending = row.status === 'pending_indexing';
    return {
      loanId: Number(row.loan_id),
      principal: decimalToNumber(row.principal),
      accruedInterest: isPending ? null : decimalToNumber(row.accrued_interest),
      totalRepaid: decimalToNumber(row.total_repaid),
      totalOwed: isPending ? null : decimalToNumber(row.total_owed),
      nextPaymentDeadline: new Date(row.next_payment_deadline as string).toISOString(),
      status: row.status as 'active' | 'repaid' | 'defaulted' | 'pending_indexing',
      borrower: row.address as string,
      approvedAt: row.approved_at ? new Date(row.approved_at as string).toISOString() : null,
      ...(typeof row.latest_event_type === 'string'
        ? { latestEventType: row.latest_event_type as string }
        : {}),
    };
  });

  let nextCursor: string | null = null;
  if (hasNext && trimmedRows.length > 0) {
    const last = trimmedRows[trimmedRows.length - 1];
    nextCursor = encodeCursor(
      new Date(last.created_at),
      BigInt(last.seq),
    );
  }

  res.json({
    success: true,
    data: { borrower, loans },
    pageInfo: {
      hasNext,
      nextCursor,
      snapshotSeq: actualSnapshotSeq.toString(),
      limit,
    },
  });
});
/**
 * Get detailed loan history and current stats
 *
 * GET /api/loans/:loanId
 */
export const getLoanDetails = asyncHandler(async (req: Request, res: Response) => {
  const { loanId } = req.params;

  const eventsResult = await query(
    `SELECT id, event_type, amount, ledger, ledger_closed_at, tx_hash, interest_rate_bps, term_ledgers
       FROM contract_events
       WHERE loan_id = $1
       ORDER BY ledger_closed_at ASC, ledger ASC, id ASC`,
    [loanId],
  );

  if (eventsResult.rows.length === 0) {
    throw AppError.notFound('Loan not found', ErrorCode.LOAN_NOT_FOUND, 'loanId');
  }

  const events = eventsResult.rows;
  const currentLedger = await getLatestLedger();
  const requestEvent = events.find(
    (event: Record<string, unknown>) => event.event_type === 'LoanRequested',
  );
  const approvalEvents = events.filter(
    (event: Record<string, unknown>) => event.event_type === 'LoanApproved',
  );
  // A re-indexed or re-emitted LoanApproved produces several rows for the same
  // on-chain event. Collapse them by transaction hash so downstream logic — and
  // the logs — only ever see one approval per transaction. This makes duplicate
  // handling idempotent instead of just noisy.
  const dedupedApprovalEvents = Array.from(
    new Map(
      approvalEvents.map((event: Record<string, unknown>) => [
        (event.tx_hash as string | null) ?? `${String(event.ledger)}:${String(event.id)}`,
        event,
      ]),
    ).values(),
  );
  // Only genuinely distinct approval transactions are worth a warning; a plain
  // duplicate from re-indexing is expected and handled silently above.
  if (dedupedApprovalEvents.length > 1) {
    logger.withContext().warn('Multiple distinct LoanApproved transactions for loan', {
      loanId,
      approvalTxCount: dedupedApprovalEvents.length,
    });
  }
  const approvalEvent =
    dedupedApprovalEvents.length > 0
      ? dedupedApprovalEvents[dedupedApprovalEvents.length - 1]
      : undefined;
  const repaymentEvents = events.filter(
    (event: Record<string, unknown>) => event.event_type === 'LoanRepaid',
  );

  const principal = decimalToNumber(requestEvent?.amount);
  const totalRepaidStroops = repaymentEvents.reduce(
    (sum: bigint, event: Record<string, unknown>) =>
      sum + toStroops((event.amount as string) || '0'),
    0n,
  );
  const totalRepaid = fromStroopsNumber(totalRepaidStroops);

  const rateBps = approvalEvent?.interest_rate_bps || DEFAULT_INTEREST_RATE_BPS;
  const termLedgers = approvalEvent?.term_ledgers || DEFAULT_TERM_LEDGERS;
  const approvedLedger = approvalEvent?.ledger || 0;

  // Check for open dispute
  const disputeResult = await query(
    `SELECT created_at FROM loan_disputes WHERE loan_id = $1 AND status = 'open' ORDER BY created_at ASC LIMIT 1`,
    [loanId],
  );
  let freezeLedger: number | null = null;
  if (disputeResult.rows.length > 0) {
    // Find the ledger closest to dispute creation
    const disputeCreatedAt = new Date(disputeResult.rows[0].created_at);
    // Find the ledger that closed just before or at disputeCreatedAt
    const ledgerResult = await query(
      `SELECT ledger, ledger_closed_at FROM contract_events WHERE loan_id = $1 AND ledger_closed_at <= $2 ORDER BY ledger_closed_at DESC LIMIT 1`,
      [loanId, disputeCreatedAt],
    );
    freezeLedger = ledgerResult.rows.length > 0 ? ledgerResult.rows[0].ledger : null;
  }

  let elapsedLedgers: number;
  if (freezeLedger !== null) {
    elapsedLedgers = Math.max(0, freezeLedger - approvedLedger);
  } else {
    elapsedLedgers = Math.max(0, currentLedger - approvedLedger);
  }

  const isDefaulted = events.some(
    (event: Record<string, unknown>) => event.event_type === 'LoanDefaulted',
  );

  const isPending = approvedLedger <= 0 || currentLedger < approvedLedger;

  const accruedInterest = isPending
    ? 0
    : (principal * rateBps * elapsedLedgers) / (10000 * termLedgers);
  const totalOwed = principal + accruedInterest - totalRepaid;

  res.json({
    success: true,
    loanId,
    summary: {
      principal,
      accruedInterest: isPending ? null : accruedInterest,
      totalRepaid,
      totalOwed: isPending ? null : totalOwed,
      interestRate: rateBps / 10000,
      termLedgers,
      elapsedLedgers,
      status: isPending
        ? 'pending_indexing'
        : isDefaulted
          ? 'defaulted'
          : totalOwed > 0.01
            ? 'active'
            : 'repaid',
      requestedAt: requestEvent?.ledger_closed_at,
      approvedAt: approvalEvent?.ledger_closed_at,
      events: events.map((event: Record<string, unknown>) => ({
        type: event.event_type,
        amount: event.amount,
        timestamp: event.ledger_closed_at,
        tx: event.tx_hash,
      })),
      disputeFrozen: freezeLedger !== null,
    },
  });
});
