/**
 * Deterministic repayment allocation waterfall (policy version 1).
 *
 * Pure module: no I/O, no floating-point math. All amounts are exact integers
 * expressed in the asset's smallest unit (e.g. stroops for XLM).
 *
 * Priority order (v1):
 *   1. Overdue fees
 *   2. Overdue interest
 *   3. Overdue principal
 *   4. Current fees
 *   5. Current interest
 *   6. Current principal
 *
 * Overdue obligations are always satisfied before current obligations, and
 * within each bucket fees precede interest which precedes principal. Ties
 * within the same bucket are broken by ascending `dueAt` (oldest first), then
 * by ascending `id` so the ordering is fully deterministic across retries.
 *
 * Conservation: the sum of every allocation plus `remainder` always equals the
 * submitted `amount`. Any amount that cannot be applied (e.g. no outstanding
 * obligations) is returned as `remainder` and never silently discarded.
 */

export const REPAYMENT_ALLOCATION_POLICY_VERSION = 1 as const;

export type ObligationKind = 'fee' | 'interest' | 'principal';

export interface Obligation {
  /** Stable identifier for the obligation. */
  id: string;
  kind: ObligationKind;
  /** Outstanding amount in the asset's smallest unit. */
  outstanding: number;
  /** Whether the obligation is past due. */
  overdue: boolean;
  /** Epoch millis when the obligation became (or becomes) due. */
  dueAt: number;
}

export interface ObligationSnapshot {
  /** Monotonic version of the authoritative obligation set. */
  version: number;
  obligations: readonly Obligation[];
}

export interface Allocation {
  obligationId: string;
  kind: ObligationKind;
  overdue: boolean;
  amount: number;
}

export interface AllocationResult {
  policyVersion: typeof REPAYMENT_ALLOCATION_POLICY_VERSION;
  operationId: string;
  snapshotVersion: number;
  submittedAmount: number;
  allocations: Allocation[];
  remainder: number;
}

export class RepaymentAllocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepaymentAllocationError';
  }
}

const KIND_RANK: Record<ObligationKind, number> = {
  fee: 0,
  interest: 1,
  principal: 2,
};

function priorityKey(o: Obligation): [number, number, number, string] {
  // Overdue bucket (0) before current bucket (1).
  const bucket = o.overdue ? 0 : 1;
  return [bucket, KIND_RANK[o.kind], o.dueAt, o.id];
}

function compareObligations(a: Obligation, b: Obligation): number {
  const ka = priorityKey(a);
  const kb = priorityKey(b);
  for (let i = 0; i < ka.length; i += 1) {
    if (ka[i] < kb[i]) return -1;
    if (ka[i] > kb[i]) return 1;
  }
  return 0;
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RepaymentAllocationError(
      `${label} must be a non-negative integer, received ${value}`,
    );
  }
}

/**
 * Compute the deterministic allocation of `amount` against `snapshot`.
 *
 * @throws RepaymentAllocationError when `amount` is not a non-negative integer
 *   or any obligation carries an invalid outstanding amount.
 */
export function allocateRepayment(
  operationId: string,
  snapshot: ObligationSnapshot,
  amount: number,
): AllocationResult {
  if (!operationId) {
    throw new RepaymentAllocationError('operationId is required');
  }
  assertNonNegativeInteger(amount, 'amount');
  assertNonNegativeInteger(snapshot.version, 'snapshot.version');

  for (const o of snapshot.obligations) {
    assertNonNegativeInteger(o.outstanding, `obligation ${o.id} outstanding`);
  }

  const ordered = [...snapshot.obligations]
    .filter((o) => o.outstanding > 0)
    .sort(compareObligations);

  const allocations: Allocation[] = [];
  let remaining = amount;

  for (const o of ordered) {
    if (remaining === 0) break;
    const applied = Math.min(remaining, o.outstanding);
    if (applied > 0) {
      allocations.push({
        obligationId: o.id,
        kind: o.kind,
        overdue: o.overdue,
        amount: applied,
      });
      remaining -= applied;
    }
  }

  return {
    policyVersion: REPAYMENT_ALLOCATION_POLICY_VERSION,
    operationId,
    snapshotVersion: snapshot.version,
    submittedAmount: amount,
    allocations,
    remainder: remaining,
  };
}

export interface AllocationLedgerEntry {
  operationId: string;
  snapshotVersion: number;
  result: AllocationResult;
}

/**
 * In-memory guard enforcing idempotency and freshness for allocation posting.
 * Repeating an operation ID returns the original result without posting a
 * second allocation; a stale snapshot version is rejected.
 */
export class RepaymentAllocationLedger {
  private readonly byOperation = new Map<string, AllocationLedgerEntry>();
  private latestSnapshotVersion = -1;

  post(
    operationId: string,
    snapshot: ObligationSnapshot,
    amount: number,
  ): AllocationResult {
    const existing = this.byOperation.get(operationId);
    if (existing) {
      return existing.result;
    }

    if (snapshot.version < this.latestSnapshotVersion) {
      throw new RepaymentAllocationError(
        `stale obligation snapshot version ${snapshot.version}; latest is ${this.latestSnapshotVersion}`,
      );
    }

    const result = allocateRepayment(operationId, snapshot, amount);
    this.byOperation.set(operationId, {
      operationId,
      snapshotVersion: snapshot.version,
      result,
    });
    if (snapshot.version > this.latestSnapshotVersion) {
      this.latestSnapshotVersion = snapshot.version;
    }
    return result;
  }

  get(operationId: string): AllocationLedgerEntry | undefined {
    return this.byOperation.get(operationId);
  }
}
