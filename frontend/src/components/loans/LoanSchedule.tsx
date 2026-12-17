import React, { useMemo } from 'react';

export type LoanAmountStatus = 'projected' | 'due' | 'submitted' | 'realized';

export interface LoanScheduleEntry {
  id: string;
  dueDate: string;
  amountMinor: number;
  currency: string;
  status: LoanAmountStatus;
  /** Authoritative source reference (ledger entry or chain event) for realized amounts. */
  sourceRef?: string;
  sourceUrl?: string;
  /** ISO timestamp of when a projected value was computed. */
  projectedAt?: string;
  /** ISO timestamp of when a realized value was posted. */
  realizedAt?: string;
}

export interface LoanScheduleProps {
  entries: LoanScheduleEntry[];
  /** ISO timestamp of the last successful schedule fetch, used to detect stale projections. */
  lastUpdatedAt?: string;
  /** Maximum age in ms before projections are considered stale. Defaults to 24h. */
  staleAfterMs?: number;
  /** Optional callback to copy/export exact minor-unit values. */
  onCopyAmount?: (entry: LoanScheduleEntry) => void;
  /** Optional callback to export the schedule. */
  onExport?: (entries: LoanScheduleEntry[]) => void;
  /** Current time, injectable for testing. */
  now?: Date;
}

const DEFAULT_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

const STATUS_LABELS: Record<LoanAmountStatus, string> = {
  projected: 'Projected',
  due: 'Due',
  submitted: 'Submitted / pending',
  realized: 'Realized',
};

const STATUS_DESCRIPTIONS: Record<LoanAmountStatus, string> = {
  projected: 'Estimated amount, not yet an obligation',
  due: 'Authoritative payment obligation',
  submitted: 'Payment submitted, awaiting confirmation',
  realized: 'Finalized ledger entry',
};

function formatMinor(amountMinor: number, currency: string): string {
  const major = amountMinor / 100;
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(major);
  } catch {
    return `${major.toFixed(2)} ${currency}`;
  }
}

function formatMinorExact(amountMinor: number, currency: string): string {
  return `${amountMinor} minor units ${currency}`;
}

function isStale(entry: LoanScheduleEntry, lastUpdatedAt: string | undefined, staleAfterMs: number, now: Date): boolean {
  if (entry.status !== 'projected') return false;
  const reference = entry.projectedAt ?? lastUpdatedAt;
  if (!reference) return false;
  const ts = Date.parse(reference);
  if (Number.isNaN(ts)) return false;
  return now.getTime() - ts > staleAfterMs;
}

export const LoanSchedule: React.FC<LoanScheduleProps> = ({
  entries,
  lastUpdatedAt,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  onCopyAmount,
  onExport,
  now = new Date(),
}) => {
  const hasStaleProjection = useMemo(
    () => entries.some((entry) => isStale(entry, lastUpdatedAt, staleAfterMs, now)),
    [entries, lastUpdatedAt, staleAfterMs, now],
  );

  return (
    <section className="loan-schedule" aria-label="Loan repayment schedule">
      <header className="loan-schedule__header">
        <h2>Repayment schedule</h2>
        {onExport && (
          <button type="button" onClick={() => onExport(entries)}>
            Export schedule
          </button>
        )}
      </header>

      {hasStaleProjection && (
        <div role="alert" className="loan-schedule__stale-warning">
          <strong>Warning:</strong> Some projected amounts are stale
          {lastUpdatedAt ? ` (last updated ${lastUpdatedAt})` : ''}. Refresh before relying on them.
        </div>
      )}

      <table className="loan-schedule__table">
        <thead>
          <tr>
            <th scope="col">Due date</th>
            <th scope="col">Amount</th>
            <th scope="col">Status</th>
            <th scope="col">Source</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => {
            const stale = isStale(entry, lastUpdatedAt, staleAfterMs, now);
            const formatted = formatMinor(entry.amountMinor, entry.currency);
            const exact = formatMinorExact(entry.amountMinor, entry.currency);
            const statusLabel = STATUS_LABELS[entry.status];
            const statusDescription = STATUS_DESCRIPTIONS[entry.status];

            return (
              <tr
                key={entry.id}
                className={`loan-schedule__row loan-schedule__row--${entry.status}${stale ? ' loan-schedule__row--stale' : ''}`}
                data-status={entry.status}
              >
                <td>{entry.dueDate}</td>
                <td>
                  <span
                    className={`loan-amount loan-amount--${entry.status}`}
                    aria-label={`${statusLabel}: ${formatted}, ${exact}`}
                    title={exact}
                  >
                    {formatted}
                  </span>
                  {stale && (
                    <span className="loan-amount__stale" role="note">
                      {' '}
                      (stale projection{entry.projectedAt ? ` from ${entry.projectedAt}` : ''})
                    </span>
                  )}
                </td>
                <td>
                  <span
                    className={`loan-status loan-status--${entry.status}`}
                    aria-label={statusDescription}
                  >
                    {statusLabel}
                  </span>
                </td>
                <td>
                  {entry.status === 'realized' && entry.sourceRef ? (
                    entry.sourceUrl ? (
                      <a href={entry.sourceUrl} target="_blank" rel="noopener noreferrer">
                        {entry.sourceRef}
                      </a>
                    ) : (
                      <span>{entry.sourceRef}</span>
                    )
                  ) : entry.status === 'realized' ? (
                    <span>Ledger entry</span>
                  ) : (
                    <span aria-hidden="true">—</span>
                  )}
                </td>
                <td>
                  {onCopyAmount && (
                    <button
                      type="button"
                      onClick={() => onCopyAmount(entry)}
                      aria-label={`Copy exact amount ${exact} for ${entry.dueDate}`}
                    >
                      Copy exact amount
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
};

export default LoanSchedule;
