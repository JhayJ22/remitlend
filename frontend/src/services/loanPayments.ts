/**
 * Borrower payment timeline reconciliation.
 *
 * Maps raw payment records and authoritative event references onto the
 * canonical loan/payment state machine documented in
 * `docs/domain-state-machines.md`. Pending confirmation, finalized, and
 * posted states are kept distinct; conflicting or missing evidence yields an
 * explicit recoverable state with a support reference. All refresh/retry
 * helpers are read-only and never resubmit a financial mutation.
 */

export type PaymentTimelineState =
  | 'submitted'
  | 'indexed'
  | 'finalized'
  | 'posted'
  | 'failed'
  | 'recoverable';

export type PaymentEventSource =
  | 'wallet'
  | 'indexer'
  | 'chain'
  | 'backend';

export interface PaymentEventReference {
  source: PaymentEventSource;
  /** ISO-8601 timestamp of when the source observed the event. */
  occurredAt: string;
  /** Authoritative reference (tx hash, event id, posting id). */
  reference?: string;
  /** Raw status reported by the source, if any. */
  status?: string;
}

export interface PaymentTimelineEntry {
  state: PaymentTimelineState;
  occurredAt: string;
  source: PaymentEventSource;
  reference?: string;
  /** Present when the state is recoverable. */
  supportReference?: string;
  /** Human-readable explanation for recoverable/conflicting states. */
  detail?: string;
}

export interface PaymentTimeline {
  paymentId: string;
  entries: PaymentTimelineEntry[];
  currentState: PaymentTimelineState;
  /** True when the timeline needs operator/support attention. */
  needsSupport: boolean;
  supportReference?: string;
}

/**
 * Allowed transitions per `docs/domain-state-machines.md`.
 * Pending confirmation (`submitted`/`indexed`) is distinct from `finalized`
 * and `posted`. `failed` and `recoverable` are terminal until reconciled.
 */
export const ALLOWED_PAYMENT_TRANSITIONS: Record<
  PaymentTimelineState,
  PaymentTimelineState[]
> = {
  submitted: ['indexed', 'failed', 'recoverable'],
  indexed: ['finalized', 'failed', 'recoverable'],
  finalized: ['posted', 'recoverable'],
  posted: [],
  failed: ['recoverable'],
  recoverable: ['submitted', 'indexed', 'finalized', 'posted', 'failed'],
};

export function isTransitionAllowed(
  from: PaymentTimelineState,
  to: PaymentTimelineState,
): boolean {
  return ALLOWED_PAYMENT_TRANSITIONS[from]?.includes(to) ?? false;
}

const SOURCE_ORDER: PaymentEventSource[] = [
  'wallet',
  'indexer',
  'chain',
  'backend',
];

const STATE_FOR_SOURCE: Record<PaymentEventSource, PaymentTimelineState> = {
  wallet: 'submitted',
  indexer: 'indexed',
  chain: 'finalized',
  backend: 'posted',
};

function makeSupportReference(paymentId: string): string {
  return `SUPPORT-${paymentId}`;
}

/**
 * Reconcile raw event references into an ordered borrower timeline.
 *
 * - Duplicate events from the same source are collapsed (earliest kept).
 * - Missing evidence for a later state produces an explicit `recoverable`
 *   entry with a support reference rather than inventing success.
 * - Conflicting evidence (e.g. backend posted without chain finality) also
 *   produces a `recoverable` entry.
 */
export function reconcilePaymentTimeline(
  paymentId: string,
  events: PaymentEventReference[],
): PaymentTimeline {
  const bySource = new Map<PaymentEventSource, PaymentEventReference>();

  for (const event of events) {
    const existing = bySource.get(event.source);
    if (!existing || event.occurredAt < existing.occurredAt) {
      bySource.set(event.source, event);
    }
  }

  const entries: PaymentTimelineEntry[] = [];
  let previousState: PaymentTimelineState | null = null;
  let needsSupport = false;
  let supportReference: string | undefined;

  for (const source of SOURCE_ORDER) {
    const event = bySource.get(source);
    if (!event) {
      // Missing evidence for a downstream state after an earlier one.
      if (previousState && previousState !== 'posted') {
        const expected = STATE_FOR_SOURCE[source];
        if (isTransitionAllowed(previousState, expected)) {
          needsSupport = true;
          supportReference = supportReference ?? makeSupportReference(paymentId);
          entries.push({
            state: 'recoverable',
            occurredAt: new Date().toISOString(),
            source,
            supportReference,
            detail: `Missing ${source} evidence for expected state "${expected}".`,
          });
          previousState = 'recoverable';
        }
      }
      continue;
    }

    const state = STATE_FOR_SOURCE[source];

    if (previousState && !isTransitionAllowed(previousState, state)) {
      needsSupport = true;
      supportReference = supportReference ?? makeSupportReference(paymentId);
      entries.push({
        state: 'recoverable',
        occurredAt: event.occurredAt,
        source,
        reference: event.reference,
        supportReference,
        detail: `Conflicting evidence: cannot transition from "${previousState}" to "${state}".`,
      });
      previousState = 'recoverable';
      continue;
    }

    entries.push({
      state,
      occurredAt: event.occurredAt,
      source,
      reference: event.reference,
    });
    previousState = state;
  }

  const currentState: PaymentTimelineState =
    entries.length > 0 ? entries[entries.length - 1].state : 'submitted';

  return {
    paymentId,
    entries,
    currentState,
    needsSupport,
    supportReference,
  };
}

/**
 * Read-only refresh of a payment timeline. Never resubmits a financial
 * mutation; callers must pass a fetcher that only reads authoritative state.
 */
export async function refreshPaymentTimeline(
  paymentId: string,
  fetchEvents: (paymentId: string) => Promise<PaymentEventReference[]>,
): Promise<PaymentTimeline> {
  const events = await fetchEvents(paymentId);
  return reconcilePaymentTimeline(paymentId, events);
}
