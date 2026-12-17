import React, { useMemo, useState } from 'react';

export type AmountStatus = 'projected' | 'due' | 'submitted' | 'realized';

export interface AmountDisplayProps {
  /** Amount in minor units (e.g. cents). Never a float. */
  amountMinor: number | string;
  /** ISO 4217 currency code, e.g. "USD". */
  currency: string;
  /** Number of decimal places for the currency (default 2). */
  decimals?: number;
  /** Authoritative status of this amount. */
  status: AmountStatus;
  /** ISO timestamp of when a projected amount was computed. */
  projectedAt?: string;
  /** ISO timestamp after which a projection should be considered stale. */
  staleAfter?: string;
  /** Link to the source ledger/chain event for realized amounts. */
  sourceEventUrl?: string;
  /** Human-readable label for the source event (e.g. tx hash). */
  sourceEventLabel?: string;
  /** Optional label shown before the amount. */
  label?: string;
  /** Optional className passthrough. */
  className?: string;
}

const STATUS_META: Record<
  AmountStatus,
  { label: string; badgeClass: string; ariaPrefix: string }
> = {
  projected: {
    label: 'Projected',
    badgeClass: 'bg-amber-100 text-amber-800 border-amber-300',
    ariaPrefix: 'Projected amount',
  },
  due: {
    label: 'Due',
    badgeClass: 'bg-blue-100 text-blue-800 border-blue-300',
    ariaPrefix: 'Due amount',
  },
  submitted: {
    label: 'Submitted (pending)',
    badgeClass: 'bg-purple-100 text-purple-800 border-purple-300',
    ariaPrefix: 'Submitted pending amount',
  },
  realized: {
    label: 'Realized',
    badgeClass: 'bg-green-100 text-green-800 border-green-300',
    ariaPrefix: 'Realized amount',
  },
};

function toMinorNumber(value: number | string): number {
  if (typeof value === 'number') return Math.trunc(value);
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
}

function formatMajor(minor: number, decimals: number): string {
  const negative = minor < 0;
  const abs = Math.abs(minor);
  const factor = Math.pow(10, decimals);
  const major = Math.floor(abs / factor);
  const fraction = abs % factor;
  const majorStr = major.toLocaleString();
  const fractionStr = decimals > 0 ? '.' + String(fraction).padStart(decimals, '0') : '';
  return (negative ? '-' : '') + majorStr + fractionStr;
}

function isStale(projectedAt?: string, staleAfter?: string): boolean {
  if (!projectedAt) return false;
  const now = Date.now();
  const projectedTime = Date.parse(projectedAt);
  if (Number.isNaN(projectedTime)) return false;
  if (staleAfter) {
    const staleTime = Date.parse(staleAfter);
    if (!Number.isNaN(staleTime)) return now > staleTime;
  }
  // Default: projections older than 5 minutes are considered stale.
  return now - projectedTime > 5 * 60 * 1000;
}

export const AmountDisplay: React.FC<AmountDisplayProps> = ({
  amountMinor,
  currency,
  decimals = 2,
  status,
  projectedAt,
  staleAfter,
  sourceEventUrl,
  sourceEventLabel,
  label,
  className = '',
}) => {
  const [copied, setCopied] = useState(false);
  const minor = useMemo(() => toMinorNumber(amountMinor), [amountMinor]);
  const meta = STATUS_META[status];
  const formatted = useMemo(() => formatMajor(minor, decimals), [minor, decimals]);
  const exactMinor = useMemo(() => `${minor} ${currency} minor units`, [minor, currency]);
  const stale = status === 'projected' && isStale(projectedAt, staleAfter);

  const ariaLabel = useMemo(() => {
    const parts = [
      meta.ariaPrefix,
      `${formatted} ${currency}`,
      `exact ${exactMinor}`,
    ];
    if (status === 'projected' && projectedAt) {
      parts.push(`projected at ${projectedAt}`);
    }
    if (stale) {
      parts.push('warning: projection may be stale');
    }
    if (status === 'realized' && sourceEventLabel) {
      parts.push(`source event ${sourceEventLabel}`);
    }
    return parts.join(', ');
  }, [meta.ariaPrefix, formatted, currency, exactMinor, status, projectedAt, stale, sourceEventLabel]);

  const handleCopy = async () => {
    const text = `${formatted} ${currency} (${exactMinor})`;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable; ignore.
    }
  };

  return (
    <span
      className={`inline-flex flex-col gap-1 ${className}`}
      data-amount-status={status}
      data-amount-minor={minor}
      data-amount-currency={currency}
      aria-label={ariaLabel}
    >
      <span className="inline-flex items-center gap-2">
        {label && <span className="text-sm text-gray-600">{label}</span>}
        <span
          className={`inline-flex items-center rounded border px-1.5 py-0.5 text-xs font-medium ${meta.badgeClass}`}
          aria-hidden="true"
        >
          {meta.label}
        </span>
        <span className="font-semibold tabular-nums" aria-hidden="true">
          {formatted} {currency}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="text-xs text-gray-500 hover:text-gray-800"
          aria-label={`Copy exact amount ${formatted} ${currency}, ${exactMinor}`}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </span>

      {status === 'projected' && projectedAt && (
        <span className="text-xs text-gray-500" aria-hidden="true">
          Projected at {projectedAt}
        </span>
      )}

      {stale && (
        <span
          role="alert"
          className="text-xs font-medium text-amber-700"
        >
          Warning: this projection may be stale. Refresh for current figures.
        </span>
      )}

      {status === 'realized' && sourceEventUrl && (
        <a
          href={sourceEventUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs text-blue-600 underline hover:text-blue-800"
          aria-label={`View source ledger event${sourceEventLabel ? ` ${sourceEventLabel}` : ''}`}
        >
          {sourceEventLabel ? `Source: ${sourceEventLabel}` : 'View source event'}
        </a>
      )}
    </span>
  );
};

export default AmountDisplay;
