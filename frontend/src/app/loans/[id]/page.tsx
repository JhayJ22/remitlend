'use client';

import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'next/navigation';

/**
 * Borrower loan detail view.
 *
 * Distinguishes four amount states so users never confuse an estimate with an
 * obligation or a settled ledger entry:
 *   - projected  : schedule / payoff estimate (never an obligation)
 *   - due        : authoritative obligation from the loan service
 *   - submitted  : payment submitted, awaiting confirmation
 *   - realized   : finalized ledger / chain entry
 */

type AmountKind = 'projected' | 'due' | 'submitted' | 'realized';

interface Money {
  /** Exact minor units (e.g. cents). Never recomputed in the browser. */
  minorUnits: string;
  currency: string;
}

interface ScheduleRow {
  id: string;
  dueDate: string;
  amount: Money;
  status: 'projected' | 'due' | 'submitted' | 'realized';
  /** Source ledger/chain event for realized values, when available. */
  sourceEvent?: { label: string; href: string };
}

interface LoanDetail {
  id: string;
  principal: Money;
  outstanding: Money;
  nextDue?: { amount: Money; dueDate: string };
  schedule: ScheduleRow[];
  /** ISO timestamp of when the projection/schedule was generated. */
  projectionGeneratedAt?: string;
  /** True when the API data is known to be stale. */
  projectionStale?: boolean;
}

const KIND_LABEL: Record<AmountKind, string> = {
  projected: 'Projected (estimate)',
  due: 'Due (obligation)',
  submitted: 'Submitted (pending)',
  realized: 'Realized (settled)',
};

const KIND_CLASS: Record<AmountKind, string> = {
  projected: 'border-dashed border-slate-400 text-slate-600 bg-slate-50',
  due: 'border-solid border-amber-500 text-amber-800 bg-amber-50',
  submitted: 'border-solid border-blue-500 text-blue-800 bg-blue-50',
  realized: 'border-solid border-emerald-600 text-emerald-800 bg-emerald-50',
};

/** Format exact minor units for display without floating-point math. */
function formatMinorUnits(minorUnits: string, currency: string): string {
  const negative = minorUnits.startsWith('-');
  const digits = (negative ? minorUnits.slice(1) : minorUnits).padStart(3, '0');
  const major = digits.slice(0, -2);
  const minor = digits.slice(-2);
  return `${negative ? '-' : ''}${major}.${minor} ${currency}`;
}

/** Accessible description carrying exact minor units + currency. */
function exactDescription(money: Money): string {
  return `${money.minorUnits} minor units of ${money.currency}`;
}

function AmountBadge({
  kind,
  money,
  sourceEvent,
}: {
  kind: AmountKind;
  money: Money;
  sourceEvent?: { label: string; href: string };
}) {
  const display = formatMinorUnits(money.minorUnits, money.currency);
  const exact = exactDescription(money);
  return (
    <span
      className={`inline-flex items-center gap-2 rounded border px-2 py-1 text-sm ${KIND_CLASS[kind]}`}
      data-amount-kind={kind}
      data-minor-units={money.minorUnits}
      data-currency={money.currency}
      aria-label={`${KIND_LABEL[kind]}: ${display}, ${exact}`}
      title={exact}
    >
      <span className="font-medium">{KIND_LABEL[kind]}</span>
      <span className="tabular-nums">{display}</span>
      {kind === 'realized' && sourceEvent ? (
        <a
          href={sourceEvent.href}
          className="underline"
          aria-label={`View source ledger event: ${sourceEvent.label}`}
        >
          {sourceEvent.label}
        </a>
      ) : null}
    </span>
  );
}

function StaleProjectionWarning({ generatedAt }: { generatedAt?: string }) {
  return (
    <div
      role="alert"
      className="rounded border border-amber-500 bg-amber-50 p-3 text-sm text-amber-900"
    >
      <strong>Projection may be stale.</strong>{' '}
      {generatedAt ? (
        <span>
          Last generated{' '}
          <time dateTime={generatedAt}>{new Date(generatedAt).toLocaleString()}</time>.
        </span>
      ) : (
        <span>Generation time unavailable.</span>
      )}{' '}
      Projected amounts are estimates and are not payment obligations.
    </div>
  );
}

export default function LoanDetailPage() {
  const params = useParams<{ id: string }>();
  const loanId = params?.id;
  const [loan, setLoan] = useState<LoanDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!loanId) return;
    let cancelled = false;
    fetch(`/api/loans/${loanId}`)
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load loan (${res.status})`);
        return res.json() as Promise<LoanDetail>;
      })
      .then((data) => {
        if (!cancelled) setLoan(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Unknown error');
      });
    return () => {
      cancelled = true;
    };
  }, [loanId]);

  const hasProjected = useMemo(
    () => loan?.schedule.some((row) => row.status === 'projected') ?? false,
    [loan],
  );

  if (error) {
    return (
      <main className="p-6">
        <p role="alert" className="text-red-700">
          {error}
        </p>
      </main>
    );
  }

  if (!loan) {
    return (
      <main className="p-6">
        <p aria-busy="true">Loading loan…</p>
      </main>
    );
  }

  return (
    <main className="space-y-6 p-6">
      <header>
        <h1 className="text-2xl font-semibold">Loan {loan.id}</h1>
      </header>

      <section aria-label="Loan balances" className="flex flex-wrap gap-4">
        <div>
          <h2 className="text-sm text-slate-600">Principal</h2>
          <AmountBadge kind="realized" money={loan.principal} />
        </div>
        <div>
          <h2 className="text-sm text-slate-600">Outstanding</h2>
          <AmountBadge kind="realized" money={loan.outstanding} />
        </div>
        {loan.nextDue ? (
          <div>
            <h2 className="text-sm text-slate-600">Next due</h2>
            <AmountBadge kind="due" money={loan.nextDue.amount} />
            <p className="text-xs text-slate-600">
              Due <time dateTime={loan.nextDue.dueDate}>{loan.nextDue.dueDate}</time>
            </p>
          </div>
        ) : null}
      </section>

      {loan.projectionStale && hasProjected ? (
        <StaleProjectionWarning generatedAt={loan.projectionGeneratedAt} />
      ) : null}

      <section aria-label="Repayment schedule">
        <h2 className="text-lg font-semibold">Repayment schedule</h2>
        <table className="w-full text-left text-sm">
          <thead>
            <tr>
              <th scope="col">Due date</th>
              <th scope="col">Amount</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {loan.schedule.map((row) => (
              <tr key={row.id}>
                <td>
                  <time dateTime={row.dueDate}>{row.dueDate}</time>
                </td>
                <td>
                  <AmountBadge
                    kind={row.status}
                    money={row.amount}
                    sourceEvent={row.sourceEvent}
                  />
                </td>
                <td>{KIND_LABEL[row.status]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
