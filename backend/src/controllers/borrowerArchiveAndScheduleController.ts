import type { Request, Response } from 'express';
import { query } from '../db/connection.js';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { DEFAULT_INTEREST_RATE_BPS } from '../services/loanAmortizationService.js';
import { STROOP_SCALE, toStroops } from '../money/decimal.js';
import {
  BorrowerArchiveError,
  getBorrowerLoanArchive,
  type TerminalLoanStatus,
} from '../services/borrowerLoanArchiveService.js';
import {
  RepaymentSchedulePreviewError,
  acceptRepaymentSchedulePreview,
  generateRepaymentSchedulePreviews,
  type ScheduleAlternativeId,
  type ScheduleLoanSnapshot,
} from '../services/repaymentSchedulePreviewService.js';

function serializeArchiveItem(item: Awaited<ReturnType<typeof getBorrowerLoanArchive>>['items'][number]) {
  return {
    loanId: item.loanId,
    borrowerAddress: item.borrowerAddress,
    authoritativeStatus: item.authoritativeStatus,
    principalStroops: item.principalStroops.toString(),
    interestStroops: item.interestStroops.toString(),
    totalRepaidStroops: item.totalRepaidStroops.toString(),
    settlementReference: item.settlementReference,
    approvedAt: item.approvedAt,
    closedAt: item.closedAt,
  };
}

function serializeBigIntJson<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
  ) as T;
}

/**
 * GET /api/v1/loans/borrower/:borrower/archive
 * Returns a searchable, keyset-paginated archive of terminal/closed loans.
 */
export const getBorrowerLoanArchiveEndpoint = asyncHandler(async (req: Request, res: Response) => {
  const borrower = req.params.borrower as string;
  const actorAddress = req.user?.publicKey ?? '';

  try {
    const page = await getBorrowerLoanArchive({
      borrowerAddress: borrower,
      actorAddress,
      status: typeof req.query.status === 'string' ? (req.query.status as TerminalLoanStatus | 'all') : 'all',
      search: typeof req.query.q === 'string' ? req.query.q : undefined,
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      cursor: typeof req.query.cursor === 'string' ? req.query.cursor : null,
    });

    res.json({
      success: true,
      data: {
        borrower: page.borrowerAddress,
        items: page.items.map(serializeArchiveItem),
      },
      pageInfo: page.pageInfo,
    });
  } catch (err) {
    if (err instanceof BorrowerArchiveError) {
      throw new AppError(err.message, err.statusCode, ErrorCode.VALIDATION_ERROR);
    }
    throw err;
  }
});

async function loadLoanSnapshotForSchedule(loanId: number): Promise<ScheduleLoanSnapshot> {
  const result = await query(
    `SELECT event_type, address, amount, interest_rate_bps, term_ledgers, ledger_closed_at
       FROM contract_events
      WHERE loan_id = $1
      ORDER BY ledger_closed_at ASC, ledger ASC, id ASC`,
    [loanId],
  );

  if (result.rows.length === 0) {
    throw AppError.notFound('Loan not found', ErrorCode.LOAN_NOT_FOUND, 'loanId');
  }

  const rows = result.rows as Array<Record<string, unknown>>;
  const requestEvent = rows.find((r) => r.event_type === 'LoanRequested');
  const approvalEvent = rows.find((r) => r.event_type === 'LoanApproved');
  const isDefaulted = rows.some((r) => r.event_type === 'LoanDefaulted');
  const isLiquidated = rows.some((r) => r.event_type === 'LoanLiquidated');
  const isCancelled = rows.some(
    (r) => r.event_type === 'LoanCancelled' || r.event_type === 'LoanRejected',
  );

  const borrowerAddress = String(requestEvent?.address ?? rows[0]?.address ?? '');
  const rawPrincipal = String(requestEvent?.amount ?? '0');
  const principalStroops = /^\d+$/.test(rawPrincipal)
    ? BigInt(rawPrincipal) * STROOP_SCALE
    : toStroops(rawPrincipal);

  const repaidStroops = rows
    .filter((r) => r.event_type === 'LoanRepaid')
    .reduce((acc, r) => {
      const raw = String(r.amount ?? '0');
      return acc + (/^\d+$/.test(raw) ? BigInt(raw) * STROOP_SCALE : toStroops(raw));
    }, 0n);

  const remainingPrincipalStroops =
    principalStroops > repaidStroops ? principalStroops - repaidStroops : 0n;

  let status: ScheduleLoanSnapshot['status'] = 'active';
  if (!approvalEvent) status = 'pending_indexing';
  else if (isLiquidated) status = 'liquidated';
  else if (isCancelled) status = 'cancelled';
  else if (isDefaulted) status = 'defaulted';
  else if (remainingPrincipalStroops === 0n) status = 'repaid';

  return {
    loanId,
    borrowerAddress,
    status,
    remainingPrincipalStroops,
    baseInterestRateBps: Number(approvalEvent?.interest_rate_bps ?? DEFAULT_INTEREST_RATE_BPS),
    remainingTermDays: 30,
    startDateIso: approvalEvent?.ledger_closed_at
      ? new Date(String(approvalEvent.ledger_closed_at)).toISOString()
      : new Date().toISOString(),
  };
}

/**
 * POST /api/v1/loans/:loanId/schedule-previews
 * Generates canonical repayment schedule alternatives without mutating loan state.
 */
export const previewBorrowerRepaymentSchedulesEndpoint = asyncHandler(
  async (req: Request, res: Response) => {
    const loanId = Number(req.params.loanId);
    const actorAddress = req.user?.publicKey ?? '';
    const { alternatives } = req.body as { alternatives?: ScheduleAlternativeId[] };

    const snapshot = await loadLoanSnapshotForSchedule(loanId);

    try {
      const preview = generateRepaymentSchedulePreviews({
        loan: snapshot,
        actorAddress,
        requestedAlternatives: alternatives,
      });

      res.json({
        success: true,
        data: serializeBigIntJson(preview),
      });
    } catch (err) {
      if (err instanceof RepaymentSchedulePreviewError) {
        throw new AppError(err.message, err.statusCode, ErrorCode.VALIDATION_ERROR);
      }
      throw err;
    }
  },
);

/**
 * POST /api/v1/loans/:loanId/schedule-previews/accept
 * Records explicit borrower acceptance of a previewed schedule alternative.
 */
export const acceptBorrowerRepaymentScheduleEndpoint = asyncHandler(
  async (req: Request, res: Response) => {
    const loanId = Number(req.params.loanId);
    const actorAddress = req.user?.publicKey ?? '';
    const { previewId, selectedAlternative, termsDigest, explicitlyAccepted, idempotencyKey } =
      req.body as {
        previewId: string;
        selectedAlternative: ScheduleAlternativeId;
        termsDigest: string;
        explicitlyAccepted: boolean;
        idempotencyKey?: string;
      };

    const resolvedIdempotencyKey =
      idempotencyKey ?? req.header('Idempotency-Key') ?? `${previewId}:${selectedAlternative}`;

    try {
      const acceptance = acceptRepaymentSchedulePreview({
        previewId,
        loanId,
        borrowerAddress: actorAddress,
        actorAddress,
        selectedAlternative,
        termsDigest,
        explicitlyAccepted,
        idempotencyKey: resolvedIdempotencyKey,
      });

      res.json({
        success: true,
        data: acceptance,
      });
    } catch (err) {
      if (err instanceof RepaymentSchedulePreviewError) {
        throw new AppError(err.message, err.statusCode, ErrorCode.VALIDATION_ERROR);
      }
      throw err;
    }
  },
);
