import { query } from '../db/connection.js';
import { STROOP_SCALE, toStroops } from '../money/decimal.js';

export const TERMINAL_LOAN_STATUSES = [
  'repaid',
  'defaulted',
  'liquidated',
  'cancelled',
] as const;

export type TerminalLoanStatus = (typeof TERMINAL_LOAN_STATUSES)[number];

export interface BorrowerArchiveFilter {
  borrowerAddress: string;
  actorAddress: string;
  status?: TerminalLoanStatus | 'all';
  search?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string | null;
}

export interface ArchivedLoanRecord {
  loanId: number;
  borrowerAddress: string;
  authoritativeStatus: TerminalLoanStatus;
  principalStroops: bigint;
  interestStroops: bigint;
  totalRepaidStroops: bigint;
  settlementReference: {
    txHash: string;
    ledger: number;
    settledAt: string;
    eventType: string;
  };
  approvedAt: string | null;
  closedAt: string;
  seq: string;
}

export interface ArchivedLoanPage {
  borrowerAddress: string;
  items: ArchivedLoanRecord[];
  pageInfo: {
    hasNext: boolean;
    nextCursor: string | null;
    limit: number;
  };
}

export class BorrowerArchiveError extends Error {
  constructor(
    public readonly code:
      | 'OWNERSHIP_VIOLATION'
      | 'INVALID_TERMINAL_STATUS'
      | 'INVALID_DATE_RANGE'
      | 'INVALID_CURSOR'
      | 'INVALID_LIMIT'
      | 'ARCHIVE_DEPENDENCY_UNAVAILABLE',
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = 'BorrowerArchiveError';
  }
}

export interface ArchiveCursorPayload {
  closedAt: string;
  seq: string;
}

export function encodeArchiveCursor(closedAt: string, seq: string): string {
  return Buffer.from(JSON.stringify({ closedAt, seq }), 'utf8').toString('base64url');
}

export function decodeArchiveCursor(cursor: string): ArchiveCursorPayload {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      closedAt?: unknown;
      seq?: unknown;
    };
    if (
      typeof parsed.closedAt !== 'string' ||
      Number.isNaN(Date.parse(parsed.closedAt)) ||
      typeof parsed.seq !== 'string' ||
      !/^\d+$/.test(parsed.seq)
    ) {
      throw new Error('Malformed archive cursor payload');
    }
    return { closedAt: parsed.closedAt, seq: parsed.seq };
  } catch {
    throw new BorrowerArchiveError(
      'INVALID_CURSOR',
      'Archive pagination cursor is malformed or expired',
      400,
    );
  }
}

export function assertBorrowerOwnership(actorAddress: string, borrowerAddress: string): void {
  if (!actorAddress || !borrowerAddress || actorAddress !== borrowerAddress) {
    throw new BorrowerArchiveError(
      'OWNERSHIP_VIOLATION',
      'Authenticated wallet does not own the requested borrower archive',
      403,
    );
  }
}

export function isTerminalLoanStatus(status: string): status is TerminalLoanStatus {
  return (TERMINAL_LOAN_STATUSES as readonly string[]).includes(status);
}

function parseAmountToStroops(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 0n;
    return toStroops(value.toFixed(7));
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      return BigInt(trimmed) * STROOP_SCALE;
    }
    return toStroops(trimmed);
  }
  return 0n;
}

/**
 * Pure archive filter + keyset pagination engine used by both the DB-backed
 * query service and deterministic unit/integration tests.
 */
export function filterAndPaginateArchivedLoans(
  records: readonly ArchivedLoanRecord[],
  filter: BorrowerArchiveFilter,
): ArchivedLoanPage {
  assertBorrowerOwnership(filter.actorAddress, filter.borrowerAddress);

  const limit = filter.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new BorrowerArchiveError(
      'INVALID_LIMIT',
      'Archive page limit must be an integer between 1 and 100',
      400,
    );
  }

  if (filter.status && filter.status !== 'all' && !isTerminalLoanStatus(filter.status)) {
    throw new BorrowerArchiveError(
      'INVALID_TERMINAL_STATUS',
      `Status "${filter.status}" is not a terminal loan status (${TERMINAL_LOAN_STATUSES.join(', ')})`,
      400,
    );
  }

  const fromMs = filter.from ? Date.parse(filter.from) : null;
  const toMs = filter.to ? Date.parse(filter.to) : null;
  if ((filter.from && Number.isNaN(fromMs)) || (filter.to && Number.isNaN(toMs))) {
    throw new BorrowerArchiveError(
      'INVALID_DATE_RANGE',
      'from and to must be valid ISO-8601 timestamps',
      400,
    );
  }
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw new BorrowerArchiveError(
      'INVALID_DATE_RANGE',
      'from timestamp must be less than or equal to to timestamp',
      400,
    );
  }

  const decodedCursor = filter.cursor ? decodeArchiveCursor(filter.cursor) : null;
  const searchTerm = filter.search?.trim().toLowerCase() ?? '';

  const filtered = records
    .filter((item) => item.borrowerAddress === filter.borrowerAddress)
    .filter((item) => isTerminalLoanStatus(item.authoritativeStatus))
    .filter((item) => !filter.status || filter.status === 'all' || item.authoritativeStatus === filter.status)
    .filter((item) => {
      if (!searchTerm) return true;
      return (
        String(item.loanId).includes(searchTerm) ||
        item.settlementReference.txHash.toLowerCase().includes(searchTerm) ||
        item.authoritativeStatus.toLowerCase().includes(searchTerm)
      );
    })
    .filter((item) => {
      const closedMs = Date.parse(item.closedAt);
      if (fromMs !== null && closedMs < fromMs) return false;
      if (toMs !== null && closedMs > toMs) return false;
      return true;
    })
    .sort((a, b) => {
      const timeDiff = Date.parse(b.closedAt) - Date.parse(a.closedAt);
      if (timeDiff !== 0) return timeDiff;
      const seqA = BigInt(a.seq);
      const seqB = BigInt(b.seq);
      if (seqB > seqA) return 1;
      if (seqB < seqA) return -1;
      return b.loanId - a.loanId;
    });

  const afterCursor = decodedCursor
    ? filtered.filter((item) => {
        const itemMs = Date.parse(item.closedAt);
        const cursorMs = Date.parse(decodedCursor.closedAt);
        if (itemMs < cursorMs) return true;
        if (itemMs > cursorMs) return false;
        return BigInt(item.seq) < BigInt(decodedCursor.seq);
      })
    : filtered;

  const hasNext = afterCursor.length > limit;
  const items = hasNext ? afterCursor.slice(0, limit) : afterCursor;
  const lastItem = items[items.length - 1];
  const nextCursor =
    hasNext && lastItem ? encodeArchiveCursor(lastItem.closedAt, lastItem.seq) : null;

  return {
    borrowerAddress: filter.borrowerAddress,
    items,
    pageInfo: {
      hasNext,
      nextCursor,
      limit,
    },
  };
}

function deriveAuthoritativeStatus(row: Record<string, unknown>): TerminalLoanStatus | null {
  const latestEventType = String(row.latest_event_type ?? '');
  if (latestEventType === 'LoanLiquidated') return 'liquidated';
  if (latestEventType === 'LoanCancelled' || latestEventType === 'LoanRejected') return 'cancelled';
  if (Number(row.is_defaulted ?? 0) === 1 || latestEventType === 'LoanDefaulted') return 'defaulted';
  const principal = parseAmountToStroops(row.principal);
  const totalRepaid = parseAmountToStroops(row.total_repaid);
  if (row.approved_ledger && principal > 0n && totalRepaid >= principal) {
    return 'repaid';
  }
  return null;
}

/**
 * Query terminal/closed loans for the authenticated borrower from indexed
 * contract events, returning exact integer stroops and authoritative settlement
 * references.
 */
export async function getBorrowerLoanArchive(
  filter: BorrowerArchiveFilter,
): Promise<ArchivedLoanPage> {
  assertBorrowerOwnership(filter.actorAddress, filter.borrowerAddress);

  if (filter.status && filter.status !== 'all' && !isTerminalLoanStatus(filter.status)) {
    throw new BorrowerArchiveError(
      'INVALID_TERMINAL_STATUS',
      `Status "${filter.status}" is not a terminal loan status (${TERMINAL_LOAN_STATUSES.join(', ')})`,
      400,
    );
  }

  let rows: Record<string, unknown>[];
  try {
    const result = await query(
      `
      SELECT
        ce.loan_id,
        ce.address,
        MAX(CASE WHEN ce.event_type = 'LoanRequested' THEN ce.amount END)::text AS principal,
        MAX(CASE WHEN ce.event_type = 'LoanApproved' THEN ce.ledger_closed_at END) AS approved_at,
        MAX(CASE WHEN ce.event_type = 'LoanApproved' THEN ce.ledger END) AS approved_ledger,
        SUM(CASE WHEN ce.event_type = 'LoanRepaid' THEN ce.amount::numeric ELSE 0 END)::text AS total_repaid,
        MAX(CASE WHEN ce.event_type = 'LoanDefaulted' THEN 1 ELSE 0 END) AS is_defaulted,
        (ARRAY_AGG(ce.event_type ORDER BY COALESCE(ce.ledger, 0) DESC, ce.ledger_closed_at DESC, ce.id DESC))[1] AS latest_event_type,
        (ARRAY_AGG(ce.tx_hash ORDER BY COALESCE(ce.ledger, 0) DESC, ce.ledger_closed_at DESC, ce.id DESC))[1] AS settlement_tx_hash,
        (ARRAY_AGG(ce.ledger ORDER BY COALESCE(ce.ledger, 0) DESC, ce.ledger_closed_at DESC, ce.id DESC))[1] AS settlement_ledger,
        (ARRAY_AGG(ce.ledger_closed_at ORDER BY COALESCE(ce.ledger, 0) DESC, ce.ledger_closed_at DESC, ce.id DESC))[1] AS settled_at,
        MAX(ce.seq)::text AS seq
      FROM contract_events ce
      WHERE ce.address = $1 AND ce.loan_id IS NOT NULL
      GROUP BY ce.loan_id, ce.address
      `,
      [filter.borrowerAddress],
    );
    rows = result.rows as Record<string, unknown>[];
  } catch {
    throw new BorrowerArchiveError(
      'ARCHIVE_DEPENDENCY_UNAVAILABLE',
      'Loan archive storage is temporarily unavailable',
      503,
    );
  }

  const terminalRecords: ArchivedLoanRecord[] = [];
  for (const row of rows) {
    const status = deriveAuthoritativeStatus(row);
    if (!status) continue;
    const principalStroops = parseAmountToStroops(row.principal);
    const totalRepaidStroops = parseAmountToStroops(row.total_repaid);
    const interestStroops =
      totalRepaidStroops > principalStroops ? totalRepaidStroops - principalStroops : 0n;
    const settledAt = row.settled_at
      ? new Date(String(row.settled_at)).toISOString()
      : new Date(0).toISOString();

    terminalRecords.push({
      loanId: Number(row.loan_id),
      borrowerAddress: String(row.address),
      authoritativeStatus: status,
      principalStroops,
      interestStroops,
      totalRepaidStroops,
      settlementReference: {
        txHash: String(row.settlement_tx_hash ?? ''),
        ledger: Number(row.settlement_ledger ?? 0),
        settledAt,
        eventType: String(row.latest_event_type ?? ''),
      },
      approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
      closedAt: settledAt,
      seq: String(row.seq ?? '0'),
    });
  }

  return filterAndPaginateArchivedLoans(terminalRecords, filter);
}
