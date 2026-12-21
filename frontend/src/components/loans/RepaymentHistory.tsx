import React from 'react';

export type RepaymentAmountStatus =
  | 'projected'
  | 'due'
  | 'submitted'
  | 'realized';

export interface RepaymentAmount {
  /** Exact amount in minor units (e.g. cents). */
  minorUnits: number | string;
  /** ISO 4217 currency code, e.g. "USD". */
  currency: string;
  /** Authoritative status of this amount. */
  status: RepaymentAmountStatus;
  /** ISO timestamp of when a projection was generated (projected only). */
  projectedAt?: string;
  /** Whether the projection is considered stale. */
  stale?: boolean;
  /** Link to the source ledger/chain event (realized only). */
  sourceEventUrl?: string;
  /** Human-readable label for the source event. */
  sourceEventLabel?: string;
}

export interface RepaymentHistoryEntry {
  id: string;
  /** ISO date of the repayment period or transaction. */
  date: string;
  amount: RepaymentAmount;
  /** Optional note shown alongside the entry. */
  note?: string;
}

export interface RepaymentHistoryProps {
  entries: RepaymentHistoryEntry[];
  /** Optional callback invoked when the user copies an amount. */
  onCopyAmount?: (entry: RepaymentHistoryEntry) => void;
  /** Optional callback invoked when the user exports the history. */
  onExport?: (entries: RepaymentHistoryEntry[]) => void;
  /** Optional translated labels; falls back to English defaults. */
  labels?: Partial<RepaymentHistoryLabels>;
}

export interface RepaymentHistoryLabels {
  heading: string;
  empty: string;
  statusProjected: string;
  statusDue: string;
  statusSubmitted: string;
  statusRealized: string;
  staleWarning: string;
  projectedAt: string;
  sourceEvent: string;
  copyAmount: string;
  exportHistory: string;
  exactAmountAria: string;
}

const DEFAULT_LABELS: RepaymentHistoryLabels = {
  heading: 'Repayment history',
  empty: 'No repayment activity yet.',
  statusProjected: 'Projected',
  statusDue: 'Due',
  statusSubmitted: 'Submitted (pending)',
  statusRealized: 'Realized',
  staleWarning: 'This projection may be out of date.',
  projectedAt: 'Projected',
  sourceEvent: 'View source event',
  copyAmount: 'Copy amount',
  exportHistory: 'Export history',
  exactAmountAria: 'Exact amount',
};

const STATUS_LABELS: Record<RepaymentAmountStatus, keyof RepaymentHistoryLabels> = {
  projected: 'statusProjected',
  due: 'statusDue',
  submitted: 'statusSubmitted',
  realized: 'statusRealized',
};

/**
 * Format an exact minor-unit amount into a localized display string.
 * Uses Intl.NumberFormat with the currency's minor-unit exponent so the
 * displayed value always matches the authoritative minor-unit value.
 */
export function formatMinorUnits(
  minorUnits: number | string,
  currency: string,
  locale?: string,
): string {
  const value = typeof minorUnits === 'string' ? Number(minorUnits) : minorUnits;
  if (!Number.isFinite(value)) {
    return `${minorUnits} ${currency}`;
  }

  let fractionDigits = 2;
  try {
    fractionDigits = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
    }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    fractionDigits = 2;
  }

  const major = value / Math.pow(10, fractionDigits);

  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    }).format(major);
  } catch {
    return `${major.toFixed(fractionDigits)} ${currency}`;
  }
}

/**
 * Build an accessible description containing the exact minor-unit value and
 * currency so assistive technology and copy/export actions never rely on a
 * rounded display string.
 */
export function describeExactAmount(
  amount: RepaymentAmount,
  labels: RepaymentHistoryLabels = DEFAULT_LABELS,
): string {
  return `${labels.exactAmountAria}: ${amount.minorUnits} ${amount.currency} (minor units)`;
}

function formatTimestamp(iso: string, locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function statusClassName(status: RepaymentAmountStatus): string {
  return `repayment-status repayment-status--${status}`;
}

function RepaymentAmountCell({
  amount,
  labels,
  locale,
}: {
  amount: RepaymentAmount;
  labels: RepaymentHistoryLabels;
  locale?: string;
}) {
  const statusLabel = labels[STATUS_LABELS[amount.status]];
  const display = formatMinorUnits(amount.minorUnits, amount.currency, locale);
  const exactDescription = describeExactAmount(amount, labels);
  const isProjected = amount.status === 'projected';
  const showStale = isProjected && amount.stale;

  return (
    <div className="repayment-amount">
      <span
        className={statusClassName(amount.status)}
        data-status={amount.status}
        aria-label={`${statusLabel}: ${display}`}
      >
        {statusLabel}
      </span>
      <span
        className="repayment-amount__value"
        data-minor-units={amount.minorUnits}
        data-currency={amount.currency}
        aria-label={exactDescription}
        title={exactDescription}
      >
        {display}
      </span>
      {isProjected && amount.projectedAt && (
        <span className="repayment-amount__timestamp">
          {labels.projectedAt}: {formatTimestamp(amount.projectedAt, locale)}
        </span>
      )}
      {showStale && (
        <span className="repayment-amount__warning" role="alert">
          {labels.staleWarning}
        </span>
      )}
      {amount.status === 'realized' && amount.sourceEventUrl && (
        <a
          className="repayment-amount__source"
          href={amount.sourceEventUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          {amount.sourceEventLabel ?? labels.sourceEvent}
        </a>
      )}
    </div>
  );
}

export const RepaymentHistory: React.FC<RepaymentHistoryProps> = ({
  entries,
  onCopyAmount,
  onExport,
  labels: labelOverrides,
}) => {
  const labels: RepaymentHistoryLabels = {
    ...DEFAULT_LABELS,
    ...labelOverrides,
  };

  if (!entries.length) {
    return (
      <section className="repayment-history" aria-label={labels.heading}>
        <h2 className="repayment-history__heading">{labels.heading}</h2>
        <p className="repayment-history__empty">{labels.empty}</p>
      </section>
    );
  }

  return (
    <section className="repayment-history" aria-label={labels.heading}>
      <header className="repayment-history__header">
        <h2 className="repayment-history__heading">{labels.heading}</h2>
        {onExport && (
          <button
            type="button"
            className="repayment-history__export"
            onClick={() => onExport(entries)}
          >
            {labels.exportHistory}
          </button>
        )}
      </header>
      <table className="repayment-history__table">
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Amount</th>
            <th scope="col">Status</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.id} data-status={entry.amount.status}>
              <td>{formatTimestamp(entry.date)}</td>
              <td>
                <RepaymentAmountCell amount={entry.amount} labels={labels} />
                {entry.note && (
                  <span className="repayment-history__note">{entry.note}</span>
                )}
              </td>
              <td>
                <span
                  className={statusClassName(entry.amount.status)}
                  data-status={entry.amount.status}
                >
                  {labels[STATUS_LABELS[entry.amount.status]]}
                </span>
              </td>
              <td>
                {onCopyAmount && (
                  <button
                    type="button"
                    className="repayment-history__copy"
                    aria-label={`${labels.copyAmount}: ${describeExactAmount(
                      entry.amount,
                      labels,
                    )}`}
                    onClick={() => onCopyAmount(entry)}
                  >
                    {labels.copyAmount}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
};

export default RepaymentHistory;
