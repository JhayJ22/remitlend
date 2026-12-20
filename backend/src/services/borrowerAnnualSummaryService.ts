import { createHash } from 'node:crypto';
import { query } from '../db/connection.js';
import { escapeCsvCell } from './lenderPortfolioExportService.js';

export const ANNUAL_SUMMARY_SCHEMA_VERSION = '1.0.0';

export const FINALIZED_LOAN_EVENT_TYPES = [
  'LoanApproved',
  'LoanRepaid',
  'LoanDefaulted',
  'LoanLiquidated',
  'LoanCancelled',
] as const;

export type FinalizedLoanEventType = (typeof FINALIZED_LOAN_EVENT_TYPES)[number];

export class BorrowerAnnualSummaryError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'BorrowerAnnualSummaryError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface AnnualBorrowerLineItem {
  eventId: string;
  loanId: string;
  eventType: FinalizedLoanEventType;
  occurredAtIso: string;
  ledgerSequence: number;
  txHash: string;
  assetCode: string;
  principalStroops: string;
  interestStroops: string;
  feeStroops: string;
  totalAmountStroops: string;
}

export interface AnnualBorrowerSummary {
  schemaVersion: string;
  classification: 'INFORMATIONAL_ONLY';
  summaryLabel: string;
  borrowerAddress: string;
  taxYear: number;
  periodStartIso: string;
  periodEndIso: string;
  generatedAtIso: string;
  jurisdictionalDisclosure: string;
  assumptions: string[];
  totals: {
    loansCount: number;
    eventCount: number;
    totalPrincipalBorrowedStroops: string;
    totalPrincipalRepaidStroops: string;
    totalInterestPaidStroops: string;
    totalFeesPaidStroops: string;
    netPrincipalBalanceChangeStroops: string;
  };
  lineItems: AnnualBorrowerLineItem[];
  sha256Digest: string;
}

export type AnnualSummaryQueryFn = (
  text: string,
  values?: unknown[],
) => Promise<{ rows: Array<Record<string, unknown>> }>;

function toBigIntStroops(val: unknown): bigint {
  if (val === null || val === undefined || val === '') return 0n;
  const s = String(val).trim();
  if (!/^-?\d+$/.test(s)) {
    throw new BorrowerAnnualSummaryError(
      500,
      'INVALID_INTEGER_AMOUNT',
      `Non-integer amount encountered in finalized loan event: ${s}`,
    );
  }
  return BigInt(s);
}

export function assertValidTaxYear(
  year: number,
  maxYear: number = new Date().getUTCFullYear(),
): number {
  if (!Number.isInteger(year) || year < 2020 || year > maxYear) {
    throw new BorrowerAnnualSummaryError(
      400,
      'INVALID_TAX_YEAR',
      `year must be an integer between 2020 and ${maxYear}`,
    );
  }
  return year;
}

export class BorrowerAnnualSummaryService {
  private readonly queryFn: AnnualSummaryQueryFn;
  private readonly now: () => Date;

  constructor(deps: { queryFn?: AnnualSummaryQueryFn; now?: () => Date } = {}) {
    this.queryFn = deps.queryFn ?? ((text, values = []) => query(text, values));
    this.now = deps.now ?? (() => new Date());
  }

  async getAnnualSummary(params: {
    borrowerAddress: string;
    taxYear: number;
  }): Promise<AnnualBorrowerSummary> {
    const nowDate = this.now();
    const taxYear = assertValidTaxYear(params.taxYear, nowDate.getUTCFullYear());
    const periodStartIso = `${taxYear}-01-01T00:00:00.000Z`;
    const periodEndIso = `${taxYear + 1}-01-01T00:00:00.000Z`;

    const result = await this.queryFn(
      `SELECT
         COALESCE(id::text, tx_hash || ':' || loan_id::text) AS event_id,
         loan_id::text AS loan_id,
         event_type,
         ledger_closed_at,
         COALESCE(ledger_sequence, 0) AS ledger_sequence,
         COALESCE(tx_hash, '') AS tx_hash,
         COALESCE(asset_code, 'USDC') AS asset_code,
         COALESCE(principal_amount, amount, '0')::text AS principal_stroops,
         COALESCE(interest_amount, '0')::text AS interest_stroops,
         COALESCE(fee_amount, '0')::text AS fee_stroops,
         COALESCE(amount, '0')::text AS total_amount_stroops
       FROM contract_events
       WHERE address = $1
         AND event_type = ANY($2::text[])
         AND ledger_closed_at >= $3::timestamptz
         AND ledger_closed_at < $4::timestamptz
       ORDER BY ledger_closed_at ASC, ledger_sequence ASC`,
      [params.borrowerAddress, FINALIZED_LOAN_EVENT_TYPES, periodStartIso, periodEndIso],
    );

    let totalPrincipalBorrowed = 0n;
    let totalPrincipalRepaid = 0n;
    let totalInterestPaid = 0n;
    let totalFeesPaid = 0n;
    const loanIds = new Set<string>();
    const lineItems: AnnualBorrowerLineItem[] = [];

    for (const row of result.rows) {
      const eventType = String(row.event_type) as FinalizedLoanEventType;
      if (!FINALIZED_LOAN_EVENT_TYPES.includes(eventType)) continue;

      const loanId = String(row.loan_id);
      loanIds.add(loanId);

      const principalStroops = toBigIntStroops(row.principal_stroops);
      const interestStroops = toBigIntStroops(row.interest_stroops);
      const feeStroops = toBigIntStroops(row.fee_stroops);
      const totalAmountStroops = toBigIntStroops(row.total_amount_stroops);

      if (eventType === 'LoanApproved') {
        totalPrincipalBorrowed += principalStroops;
      } else if (eventType === 'LoanRepaid') {
        totalPrincipalRepaid += principalStroops;
        totalInterestPaid += interestStroops;
        totalFeesPaid += feeStroops;
      } else if (eventType === 'LoanDefaulted' || eventType === 'LoanLiquidated') {
        totalFeesPaid += feeStroops;
      }

      lineItems.push({
        eventId: String(row.event_id),
        loanId,
        eventType,
        occurredAtIso: new Date(String(row.ledger_closed_at)).toISOString(),
        ledgerSequence: Number(row.ledger_sequence ?? 0),
        txHash: String(row.tx_hash ?? ''),
        assetCode: String(row.asset_code ?? 'USDC'),
        principalStroops: principalStroops.toString(),
        interestStroops: interestStroops.toString(),
        feeStroops: feeStroops.toString(),
        totalAmountStroops: totalAmountStroops.toString(),
      });
    }

    const netBalanceChange = totalPrincipalBorrowed - totalPrincipalRepaid;
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          borrowerAddress: params.borrowerAddress,
          taxYear,
          lineItems,
        }),
      )
      .digest('hex');

    return {
      schemaVersion: ANNUAL_SUMMARY_SCHEMA_VERSION,
      classification: 'INFORMATIONAL_ONLY',
      summaryLabel:
        'Informational Annual Borrower Activity & Interest Summary (Not Tax or Legal Advice)',
      borrowerAddress: params.borrowerAddress,
      taxYear,
      periodStartIso,
      periodEndIso,
      generatedAtIso: nowDate.toISOString(),
      jurisdictionalDisclosure:
        'JURISDICTIONAL LIMITATIONS: This summary is provided for informational purposes only and does not constitute tax, accounting, or legal advice, nor is it an official tax form (such as IRS Form 1098/1099). Tax treatment of digital-asset loans, interest deductibility, and reporting obligations vary by jurisdiction. Consult a qualified tax professional in your jurisdiction.',
      assumptions: [
        'All amounts are reported in exact integer stroops (1 unit = 10,000,000 stroops).',
        'Reporting boundaries follow UTC calendar year [Jan 1 00:00:00Z, Jan 1 next year 00:00:00Z).',
        'Sourced exclusively from finalized indexed loan events; pending or unconfirmed transactions are excluded.',
      ],
      totals: {
        loansCount: loanIds.size,
        eventCount: lineItems.length,
        totalPrincipalBorrowedStroops: totalPrincipalBorrowed.toString(),
        totalPrincipalRepaidStroops: totalPrincipalRepaid.toString(),
        totalInterestPaidStroops: totalInterestPaid.toString(),
        totalFeesPaidStroops: totalFeesPaid.toString(),
        netPrincipalBalanceChangeStroops: netBalanceChange.toString(),
      },
      lineItems,
      sha256Digest: digest,
    };
  }

  exportCsv(summary: AnnualBorrowerSummary): string {
    const header = [
      'event_id',
      'loan_id',
      'event_type',
      'occurred_at_iso',
      'ledger_sequence',
      'tx_hash',
      'asset_code',
      'principal_stroops',
      'interest_stroops',
      'fee_stroops',
      'total_amount_stroops',
    ].join(',');

    const rows = summary.lineItems.map((item) =>
      [
        escapeCsvCell(item.eventId),
        escapeCsvCell(item.loanId),
        escapeCsvCell(item.eventType),
        escapeCsvCell(item.occurredAtIso),
        escapeCsvCell(String(item.ledgerSequence)),
        escapeCsvCell(item.txHash),
        escapeCsvCell(item.assetCode),
        escapeCsvCell(item.principalStroops),
        escapeCsvCell(item.interestStroops),
        escapeCsvCell(item.feeStroops),
        escapeCsvCell(item.totalAmountStroops),
      ].join(','),
    );

    const metadataComment = [
      `# ${summary.summaryLabel}`,
      `# Borrower: ${summary.borrowerAddress} | Year: ${summary.taxYear} | Digest: ${summary.sha256Digest}`,
      `# ${summary.jurisdictionalDisclosure}`,
    ];

    return [...metadataComment, header, ...rows].join('\n');
  }
}

export const borrowerAnnualSummaryService = new BorrowerAnnualSummaryService();
