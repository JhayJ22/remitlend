/**
 * Loan period statement generation (#677).
 *
 * Generates a period statement for a loan that reconciles:
 *   opening balance → principal disbursed → interest accrued → fees → payments → closing balance
 *
 * Every line item references the authoritative loan_state_events (or
 * contract_events) row that produced it, so callers can trace each entry
 * back to its source transaction / event.
 *
 * The full statement is serialised to JSON, hashed (SHA-256), and persisted
 * in loan_statements so it can be re-downloaded without regeneration while
 * the hash guards against silent tampering.
 */

import { createHash } from 'node:crypto';
import { query, withTransaction } from '../db/connection.js';
import { getLoanStateEvents } from './loanStateEventStore.js';
import { roundToCents } from '../money/decimal.js';
import { AppError } from '../errors/AppError.js';
import logger from '../utils/logger.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export type LineItemType =
  | 'opening_balance'
  | 'principal'
  | 'interest'
  | 'fee'
  | 'payment'
  | 'closing_balance'
  | 'adjustment';

export interface StatementLineItem {
  entryDate: string;
  entryType: LineItemType;
  description: string;
  principalAmount: number;
  interestAmount: number;
  feeAmount: number;
  paymentAmount: number;
  runningBalance: number;
  sourceEventType: string | null;
  sourceEventId: string | null;
  sourceTxHash: string | null;
}

export interface LoanStatement {
  id: number;
  loanId: number;
  borrowerId: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  openingBalance: number;
  closingBalance: number;
  totalPrincipal: number;
  totalInterest: number;
  totalFees: number;
  totalPayments: number;
  contentHash: string;
  lineItems: StatementLineItem[];
  generatedAt: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function toNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = parseFloat(v);
    return Number.isNaN(n) ? 0 : n;
  }
  return 0;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function rowToStatement(r: Record<string, unknown>, lineItems: StatementLineItem[]): LoanStatement {
  return {
    id: r.id as number,
    loanId: r.loan_id as number,
    borrowerId: r.borrower_id as string,
    periodStart: (r.period_start as Date).toISOString(),
    periodEnd: (r.period_end as Date).toISOString(),
    currency: r.currency as string,
    openingBalance: parseFloat(r.opening_balance as string),
    closingBalance: parseFloat(r.closing_balance as string),
    totalPrincipal: parseFloat(r.total_principal as string),
    totalInterest: parseFloat(r.total_interest as string),
    totalFees: parseFloat(r.total_fees as string),
    totalPayments: parseFloat(r.total_payments as string),
    contentHash: r.content_hash as string,
    lineItems,
    generatedAt: (r.generated_at as Date).toISOString(),
  };
}

// ── Core generation ───────────────────────────────────────────────────────────

/**
 * Build a period statement from the loan's event log.
 *
 * The algorithm:
 * 1. Load all loan_state_events in chronological order.
 * 2. Determine the opening balance = sum of principal disbursements before
 *    periodStart (i.e. the outstanding principal at the start of the window).
 * 3. Walk events within [periodStart, periodEnd] and emit a line item per
 *    event, accumulating running balance.
 * 4. Emit a synthetic closing_balance line at periodEnd.
 * 5. Persist statement + line items in a single transaction.
 */
export async function generateLoanStatement(opts: {
  loanId: number;
  borrowerId: string;
  periodStart: Date;
  periodEnd: Date;
  currency?: string;
}): Promise<LoanStatement> {
  const { loanId, borrowerId, currency = 'XLM' } = opts;
  const periodStart = opts.periodStart;
  const periodEnd = opts.periodEnd;

  if (periodEnd <= periodStart) {
    throw AppError.badRequest('periodEnd must be after periodStart');
  }

  // Load up to 2000 events (sufficient for practical loan terms).
  const allEvents = await getLoanStateEvents(loanId, { limit: 2000 });

  if (allEvents.length === 0) {
    throw AppError.notFound(`No events found for loan ${loanId}`);
  }

  // ── 1. Compute opening balance ─────────────────────────────────────────────
  let openingBalance = 0;

  for (const ev of allEvents) {
    if (ev.occurredAt >= periodStart) break;

    const amount = toNumber(ev.payload?.amount);

    switch (ev.eventType) {
      case 'LoanApproved':
      case 'LoanRequested':
        if (amount > 0) openingBalance = roundToCents(openingBalance + amount);
        break;
      case 'LoanRepaid':
        if (amount > 0) openingBalance = roundToCents(Math.max(0, openingBalance - amount));
        break;
      case 'LoanRefinanced': {
        const newPrincipal = toNumber(ev.payload?.newPrincipal);
        if (newPrincipal > 0) openingBalance = roundToCents(newPrincipal);
        break;
      }
      default:
        break;
    }
  }

  // ── 2. Walk in-period events ───────────────────────────────────────────────
  const lines: StatementLineItem[] = [];
  let runningBalance = openingBalance;
  let totalPrincipal = 0;
  let totalInterest = 0;
  let totalFees = 0;
  let totalPayments = 0;

  // Opening balance marker.
  lines.push({
    entryDate: periodStart.toISOString(),
    entryType: 'opening_balance',
    description: 'Opening balance',
    principalAmount: 0,
    interestAmount: 0,
    feeAmount: 0,
    paymentAmount: 0,
    runningBalance: openingBalance,
    sourceEventType: null,
    sourceEventId: null,
    sourceTxHash: null,
  });

  for (const ev of allEvents) {
    if (ev.occurredAt < periodStart) continue;
    if (ev.occurredAt > periodEnd) break;

    const amount = toNumber(ev.payload?.amount);
    const interest = toNumber(ev.payload?.interest);
    const fee = toNumber(ev.payload?.fee ?? ev.payload?.fees);
    const txHash = (ev.payload?.txHash ?? ev.payload?.tx_hash ?? null) as string | null;

    let principalAmount = 0;
    let interestAmount = 0;
    let feeAmount = 0;
    let paymentAmount = 0;
    let description = ev.eventType;
    let entryType: LineItemType = 'adjustment';

    switch (ev.eventType) {
      case 'LoanRequested':
      case 'LoanApproved':
        principalAmount = roundToCents(amount);
        runningBalance = roundToCents(runningBalance + principalAmount);
        totalPrincipal = roundToCents(totalPrincipal + principalAmount);
        entryType = 'principal';
        description = ev.eventType === 'LoanApproved' ? 'Loan disbursement' : 'Loan requested';
        break;

      case 'LoanRepaid': {
        // Payments reduce the balance; allocate to interest first then principal.
        const paid = roundToCents(amount);
        const interestPaid = roundToCents(Math.min(interest > 0 ? interest : 0, paid));
        const principalPaid = roundToCents(paid - interestPaid);
        const feePaid = roundToCents(fee > 0 ? fee : 0);

        interestAmount = interestPaid;
        principalAmount = principalPaid;
        feeAmount = feePaid;
        paymentAmount = roundToCents(paid + feePaid);

        runningBalance = roundToCents(Math.max(0, runningBalance - principalPaid));
        totalInterest = roundToCents(totalInterest + interestPaid);
        totalFees = roundToCents(totalFees + feePaid);
        totalPayments = roundToCents(totalPayments + paymentAmount);

        entryType = 'payment';
        description = 'Loan repayment';
        break;
      }

      case 'LoanRefinanced': {
        const newPrincipal = toNumber(ev.payload?.newPrincipal);
        if (newPrincipal > 0) {
          const delta = roundToCents(newPrincipal - runningBalance);
          principalAmount = delta;
          runningBalance = roundToCents(newPrincipal);
          totalPrincipal = roundToCents(totalPrincipal + Math.max(0, delta));
        }
        entryType = 'adjustment';
        description = 'Loan refinanced';
        break;
      }

      case 'LoanExtended':
        entryType = 'adjustment';
        description = 'Loan term extended';
        break;

      case 'LoanDefaulted':
        entryType = 'adjustment';
        description = 'Loan defaulted';
        break;

      case 'CollateralDeposited':
      case 'CollateralReleased':
      case 'CollateralLiquidated':
        // Balance-neutral collateral events are still surfaced for completeness.
        entryType = 'adjustment';
        description = ev.eventType.replace(/([A-Z])/g, ' $1').trim();
        break;

      default:
        entryType = 'adjustment';
        description = ev.eventType.replace(/([A-Z])/g, ' $1').trim();
        break;
    }

    lines.push({
      entryDate: ev.occurredAt.toISOString(),
      entryType,
      description,
      principalAmount,
      interestAmount,
      feeAmount,
      paymentAmount,
      runningBalance,
      sourceEventType: ev.eventType,
      sourceEventId: ev.eventId,
      sourceTxHash: txHash,
    });
  }

  // Closing balance marker.
  const closingBalance = runningBalance;
  lines.push({
    entryDate: periodEnd.toISOString(),
    entryType: 'closing_balance',
    description: 'Closing balance',
    principalAmount: 0,
    interestAmount: 0,
    feeAmount: 0,
    paymentAmount: 0,
    runningBalance: closingBalance,
    sourceEventType: null,
    sourceEventId: null,
    sourceTxHash: null,
  });

  // ── 3. Canonical JSON + hash ───────────────────────────────────────────────
  const statementPayload = {
    loanId,
    borrowerId,
    periodStart: periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
    currency,
    openingBalance,
    closingBalance,
    totalPrincipal,
    totalInterest,
    totalFees,
    totalPayments,
    lineItems: lines,
  };

  const statementJson = JSON.stringify(statementPayload, null, 2);
  const contentHash = sha256(statementJson);

  // ── 4. Persist ─────────────────────────────────────────────────────────────
  return withTransaction(async (client) => {
    const stmtResult = await client.query(
      `INSERT INTO loan_statements
         (loan_id, borrower_id, period_start, period_end, currency,
          opening_balance, closing_balance, total_principal, total_interest,
          total_fees, total_payments, content_hash, statement_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        loanId,
        borrowerId,
        periodStart.toISOString(),
        periodEnd.toISOString(),
        currency,
        openingBalance,
        closingBalance,
        totalPrincipal,
        totalInterest,
        totalFees,
        totalPayments,
        contentHash,
        statementJson,
      ],
    );

    const stmtRow = stmtResult.rows[0];
    if (!stmtRow) throw AppError.internal('Failed to persist loan statement');

    const statementId = stmtRow.id as number;

    // Insert line items.
    for (const line of lines) {
      await client.query(
        `INSERT INTO loan_statement_line_items
           (statement_id, entry_date, entry_type, description,
            principal_amount, interest_amount, fee_amount, payment_amount,
            running_balance, source_event_type, source_event_id, source_tx_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          statementId,
          line.entryDate,
          line.entryType,
          line.description,
          line.principalAmount,
          line.interestAmount,
          line.feeAmount,
          line.paymentAmount,
          line.runningBalance,
          line.sourceEventType,
          line.sourceEventId,
          line.sourceTxHash,
        ],
      );
    }

    logger.withContext().info('Loan statement generated', {
      statementId,
      loanId,
      borrowerId,
      contentHash,
      lineCount: lines.length,
    });

    return rowToStatement(stmtRow, lines);
  });
}

// ── Retrieval ─────────────────────────────────────────────────────────────────

export async function getLoanStatement(id: number, borrowerId: string): Promise<LoanStatement> {
  const stmtResult = await query(
    'SELECT * FROM loan_statements WHERE id = $1',
    [id],
  );
  const row = stmtResult.rows[0];
  if (!row) throw AppError.notFound('Loan statement not found');
  if ((row.borrower_id as string) !== borrowerId) throw AppError.notFound('Loan statement not found');

  const lineResult = await query(
    `SELECT * FROM loan_statement_line_items
     WHERE statement_id = $1
     ORDER BY entry_date ASC, id ASC`,
    [id],
  );

  const lineItems: StatementLineItem[] = lineResult.rows.map((r) => ({
    entryDate: (r.entry_date as Date).toISOString(),
    entryType: r.entry_type as LineItemType,
    description: r.description as string,
    principalAmount: parseFloat(r.principal_amount as string),
    interestAmount: parseFloat(r.interest_amount as string),
    feeAmount: parseFloat(r.fee_amount as string),
    paymentAmount: parseFloat(r.payment_amount as string),
    runningBalance: parseFloat(r.running_balance as string),
    sourceEventType: (r.source_event_type as string | null) ?? null,
    sourceEventId: (r.source_event_id as string | null) ?? null,
    sourceTxHash: (r.source_tx_hash as string | null) ?? null,
  }));

  return rowToStatement(row, lineItems);
}

export async function listLoanStatements(
  loanId: number,
  borrowerId: string,
): Promise<LoanStatement[]> {
  const result = await query(
    `SELECT * FROM loan_statements
     WHERE loan_id = $1 AND borrower_id = $2
     ORDER BY period_start DESC`,
    [loanId, borrowerId],
  );

  return result.rows.map((r) => rowToStatement(r, []));
}

/**
 * Returns the raw JSON for a statement as a downloadable string.
 * Verifies the content hash before returning.
 */
export async function downloadLoanStatement(
  id: number,
  borrowerId: string,
): Promise<{ json: string; contentHash: string; filename: string }> {
  const stmtResult = await query(
    'SELECT * FROM loan_statements WHERE id = $1',
    [id],
  );
  const row = stmtResult.rows[0];
  if (!row) throw AppError.notFound('Loan statement not found');
  if ((row.borrower_id as string) !== borrowerId) throw AppError.notFound('Loan statement not found');

  const storedHash = row.content_hash as string;
  const json = row.statement_json as string;
  const computedHash = sha256(json);

  if (computedHash !== storedHash) {
    logger.withContext().error('Loan statement content hash mismatch', {
      id,
      storedHash,
      computedHash,
    });
    throw AppError.internal('Statement integrity check failed');
  }

  const start = (row.period_start as Date).toISOString().slice(0, 10);
  const end = (row.period_end as Date).toISOString().slice(0, 10);
  const filename = `loan-${row.loan_id}-statement-${start}-${end}.json`;

  return { json, contentHash: storedHash, filename };
}
