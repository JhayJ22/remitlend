import crypto from 'node:crypto';
import {
  DEFAULT_MODE,
  RoundingMode,
  roundDiv,
  splitProRata,
} from '../money/decimal.js';

export const SCHEDULE_ALTERNATIVES = [
  'STANDARD_MONTHLY',
  'BIWEEKLY_ACCELERATED',
  'EXTENDED_TERM',
] as const;

export type ScheduleAlternativeId = (typeof SCHEDULE_ALTERNATIVES)[number];

export interface ScheduleLoanSnapshot {
  loanId: number;
  borrowerAddress: string;
  status: 'active' | 'repaid' | 'defaulted' | 'liquidated' | 'cancelled' | 'pending_indexing';
  remainingPrincipalStroops: bigint;
  baseInterestRateBps: number;
  remainingTermDays: number;
  startDateIso: string;
}

export interface ScheduleConstraintSummary {
  minTermDays: number;
  maxTermDays: number;
  minInstallmentStroops: bigint;
  rateAdjustmentBps: number;
  modificationFeeStroops: bigint;
  roundingMode: RoundingMode;
  allocationRule: 'largest_remainder';
}

export interface ScheduleInstallmentPreview {
  installmentNumber: number;
  dueDate: string;
  principalStroops: bigint;
  interestStroops: bigint;
  feeStroops: bigint;
  totalDueStroops: bigint;
  remainingPrincipalStroops: bigint;
}

export interface ScheduleAlternativePreview {
  alternativeId: ScheduleAlternativeId;
  label: string;
  termDays: number;
  installmentCount: number;
  effectiveRateBps: number;
  totalPrincipalStroops: bigint;
  totalInterestStroops: bigint;
  totalFeeStroops: bigint;
  totalDueStroops: bigint;
  constraints: ScheduleConstraintSummary;
  installments: ScheduleInstallmentPreview[];
}

export interface RepaymentSchedulePreviewResponse {
  previewId: string;
  loanId: number;
  borrowerAddress: string;
  contractModified: false;
  requiresExplicitAcceptance: true;
  createdAt: string;
  expiresAt: string;
  termsDigest: string;
  alternatives: ScheduleAlternativePreview[];
}

export interface ScheduleAcceptanceRequest {
  previewId: string;
  loanId: number;
  borrowerAddress: string;
  actorAddress: string;
  selectedAlternative: ScheduleAlternativeId;
  termsDigest: string;
  explicitlyAccepted: boolean;
  idempotencyKey: string;
  nowMs?: number;
}

export interface ScheduleAcceptanceRecord {
  acceptanceId: string;
  previewId: string;
  loanId: number;
  borrowerAddress: string;
  selectedAlternative: ScheduleAlternativeId;
  termsDigest: string;
  acceptedAt: string;
  idempotencyKey: string;
  submissionReady: true;
  contractModified: false;
  idempotentReplay: boolean;
}

export class RepaymentSchedulePreviewError extends Error {
  constructor(
    public readonly code:
      | 'OWNERSHIP_VIOLATION'
      | 'LOAN_NOT_ACTIVE'
      | 'INVALID_PRINCIPAL'
      | 'UNSUPPORTED_ALTERNATIVE'
      | 'EXPLICIT_ACCEPTANCE_REQUIRED'
      | 'PREVIEW_NOT_FOUND'
      | 'PREVIEW_EXPIRED'
      | 'TERMS_DIGEST_MISMATCH'
      | 'IDEMPOTENCY_CONFLICT',
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = 'RepaymentSchedulePreviewError';
  }
}

interface StoredPreview {
  response: RepaymentSchedulePreviewResponse;
  expiresAtMs: number;
}

const previewStore = new Map<string, StoredPreview>();
const acceptanceByIdempotency = new Map<string, ScheduleAcceptanceRecord>();

const ALTERNATIVE_POLICY: Record<
  ScheduleAlternativeId,
  {
    label: string;
    termDays: number;
    installmentCount: number;
    rateAdjustmentBps: number;
    modificationFeeStroops: bigint;
    minTermDays: number;
    maxTermDays: number;
  }
> = {
  STANDARD_MONTHLY: {
    label: 'Standard Monthly Schedule',
    termDays: 30,
    installmentCount: 1,
    rateAdjustmentBps: 0,
    modificationFeeStroops: 0n,
    minTermDays: 15,
    maxTermDays: 90,
  },
  BIWEEKLY_ACCELERATED: {
    label: 'Biweekly Accelerated Paydown',
    termDays: 42,
    installmentCount: 3,
    rateAdjustmentBps: -50,
    modificationFeeStroops: 0n,
    minTermDays: 28,
    maxTermDays: 84,
  },
  EXTENDED_TERM: {
    label: 'Extended 90-Day Schedule',
    termDays: 90,
    installmentCount: 3,
    rateAdjustmentBps: 150,
    modificationFeeStroops: 5_000_000n, // 0.50 USDC in stroops
    minTermDays: 60,
    maxTermDays: 120,
  },
};

const MIN_INSTALLMENT_STROOPS = 1_000_000n; // 0.10 unit
const PREVIEW_TTL_MS = 15 * 60 * 1000;

function addDaysIso(startIso: string, days: number): string {
  const d = new Date(startIso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString();
}

function buildAlternativePreview(
  loan: ScheduleLoanSnapshot,
  alternativeId: ScheduleAlternativeId,
): ScheduleAlternativePreview {
  const policy = ALTERNATIVE_POLICY[alternativeId];
  if (!policy) {
    throw new RepaymentSchedulePreviewError(
      'UNSUPPORTED_ALTERNATIVE',
      `Unsupported schedule alternative: ${String(alternativeId)}`,
      400,
    );
  }

  const effectiveRateBps = Math.max(0, loan.baseInterestRateBps + policy.rateAdjustmentBps);
  const totalInterestStroops = roundDiv(
    loan.remainingPrincipalStroops * BigInt(effectiveRateBps) * BigInt(policy.termDays),
    10_000n * 365n,
    DEFAULT_MODE,
  );
  const totalFeeStroops = policy.modificationFeeStroops;
  const totalDueStroops = loan.remainingPrincipalStroops + totalInterestStroops + totalFeeStroops;

  const weights = Array.from({ length: policy.installmentCount }, () => 1n);
  const principalParts = splitProRata(loan.remainingPrincipalStroops, weights);
  const interestParts = splitProRata(totalInterestStroops, weights);
  const feeParts = splitProRata(totalFeeStroops, weights);

  const daysPerInstallment = Math.max(1, Math.round(policy.termDays / policy.installmentCount));
  let runningPrincipal = loan.remainingPrincipalStroops;

  const installments: ScheduleInstallmentPreview[] = [];
  for (let i = 0; i < policy.installmentCount; i += 1) {
    const principalStroops = principalParts[i] ?? 0n;
    const interestStroops = interestParts[i] ?? 0n;
    const feeStroops = feeParts[i] ?? 0n;
    const installmentTotal = principalStroops + interestStroops + feeStroops;

    if (installmentTotal < MIN_INSTALLMENT_STROOPS) {
      throw new RepaymentSchedulePreviewError(
        'INVALID_PRINCIPAL',
        `Installment total (${installmentTotal.toString()} stroops) is below minimum (${MIN_INSTALLMENT_STROOPS.toString()} stroops)`,
        400,
      );
    }

    runningPrincipal -= principalStroops;
    installments.push({
      installmentNumber: i + 1,
      dueDate: addDaysIso(loan.startDateIso, daysPerInstallment * (i + 1)),
      principalStroops,
      interestStroops,
      feeStroops,
      totalDueStroops: installmentTotal,
      remainingPrincipalStroops: runningPrincipal > 0n ? runningPrincipal : 0n,
    });
  }

  return {
    alternativeId,
    label: policy.label,
    termDays: policy.termDays,
    installmentCount: policy.installmentCount,
    effectiveRateBps,
    totalPrincipalStroops: loan.remainingPrincipalStroops,
    totalInterestStroops,
    totalFeeStroops,
    totalDueStroops,
    constraints: {
      minTermDays: policy.minTermDays,
      maxTermDays: policy.maxTermDays,
      minInstallmentStroops: MIN_INSTALLMENT_STROOPS,
      rateAdjustmentBps: policy.rateAdjustmentBps,
      modificationFeeStroops: policy.modificationFeeStroops,
      roundingMode: DEFAULT_MODE,
      allocationRule: 'largest_remainder',
    },
    installments,
  };
}

function serializeForDigest(value: unknown): string {
  return JSON.stringify(value, (_key, val) => (typeof val === 'bigint' ? val.toString() : val));
}

export function generateRepaymentSchedulePreviews(params: {
  loan: ScheduleLoanSnapshot;
  actorAddress: string;
  requestedAlternatives?: readonly ScheduleAlternativeId[];
  nowMs?: number;
}): RepaymentSchedulePreviewResponse {
  const { loan, actorAddress, requestedAlternatives, nowMs = Date.now() } = params;

  if (!actorAddress || actorAddress !== loan.borrowerAddress) {
    throw new RepaymentSchedulePreviewError(
      'OWNERSHIP_VIOLATION',
      'Authenticated wallet does not own the target loan',
      403,
    );
  }

  if (loan.status !== 'active') {
    throw new RepaymentSchedulePreviewError(
      'LOAN_NOT_ACTIVE',
      `Repayment schedule previews are only permitted for active loans (current status: ${loan.status})`,
      409,
    );
  }

  if (loan.remainingPrincipalStroops <= 0n) {
    throw new RepaymentSchedulePreviewError(
      'INVALID_PRINCIPAL',
      'Remaining principal must be positive to preview repayment schedules',
      400,
    );
  }

  const targetAlternatives =
    requestedAlternatives && requestedAlternatives.length > 0
      ? requestedAlternatives
      : SCHEDULE_ALTERNATIVES;

  for (const alt of targetAlternatives) {
    if (!(SCHEDULE_ALTERNATIVES as readonly string[]).includes(alt)) {
      throw new RepaymentSchedulePreviewError(
        'UNSUPPORTED_ALTERNATIVE',
        `Unsupported schedule alternative: ${String(alt)}`,
        400,
      );
    }
  }

  const alternatives = targetAlternatives.map((alt) => buildAlternativePreview(loan, alt));
  const previewId = `sched_prev_${crypto.randomUUID()}`;
  const createdAt = new Date(nowMs).toISOString();
  const expiresAtMs = nowMs + PREVIEW_TTL_MS;
  const expiresAt = new Date(expiresAtMs).toISOString();

  const termsDigest = crypto
    .createHash('sha256')
    .update(
      serializeForDigest({
        loanId: loan.loanId,
        borrowerAddress: loan.borrowerAddress,
        remainingPrincipalStroops: loan.remainingPrincipalStroops,
        alternatives,
      }),
    )
    .digest('hex');

  const response: RepaymentSchedulePreviewResponse = {
    previewId,
    loanId: loan.loanId,
    borrowerAddress: loan.borrowerAddress,
    contractModified: false,
    requiresExplicitAcceptance: true,
    createdAt,
    expiresAt,
    termsDigest,
    alternatives,
  };

  previewStore.set(previewId, { response, expiresAtMs });
  return response;
}

export function acceptRepaymentSchedulePreview(
  req: ScheduleAcceptanceRequest,
): ScheduleAcceptanceRecord {
  const {
    previewId,
    loanId,
    borrowerAddress,
    actorAddress,
    selectedAlternative,
    termsDigest,
    explicitlyAccepted,
    idempotencyKey,
    nowMs = Date.now(),
  } = req;

  if (!actorAddress || actorAddress !== borrowerAddress) {
    throw new RepaymentSchedulePreviewError(
      'OWNERSHIP_VIOLATION',
      'Authenticated wallet does not own the target loan',
      403,
    );
  }

  if (!explicitlyAccepted) {
    throw new RepaymentSchedulePreviewError(
      'EXPLICIT_ACCEPTANCE_REQUIRED',
      'Explicit borrower acceptance is required before any contractual modification can be submitted',
      400,
    );
  }

  const existing = acceptanceByIdempotency.get(`${borrowerAddress}:${idempotencyKey}`);
  if (existing) {
    if (
      existing.previewId !== previewId ||
      existing.loanId !== loanId ||
      existing.selectedAlternative !== selectedAlternative ||
      existing.termsDigest !== termsDigest
    ) {
      throw new RepaymentSchedulePreviewError(
        'IDEMPOTENCY_CONFLICT',
        'Idempotency key was already used with different schedule parameters',
        409,
      );
    }
    return { ...existing, idempotentReplay: true };
  }

  const stored = previewStore.get(previewId);
  if (!stored || stored.response.loanId !== loanId || stored.response.borrowerAddress !== borrowerAddress) {
    throw new RepaymentSchedulePreviewError(
      'PREVIEW_NOT_FOUND',
      'Schedule preview not found for this loan and borrower',
      404,
    );
  }

  if (nowMs > stored.expiresAtMs) {
    throw new RepaymentSchedulePreviewError(
      'PREVIEW_EXPIRED',
      'Schedule preview has expired; generate a fresh preview before accepting',
      409,
    );
  }

  if (stored.response.termsDigest !== termsDigest) {
    throw new RepaymentSchedulePreviewError(
      'TERMS_DIGEST_MISMATCH',
      'Submitted termsDigest does not match the previewed schedule terms',
      409,
    );
  }

  const hasAlt = stored.response.alternatives.some((a) => a.alternativeId === selectedAlternative);
  if (!hasAlt) {
    throw new RepaymentSchedulePreviewError(
      'UNSUPPORTED_ALTERNATIVE',
      `Alternative ${selectedAlternative} was not included in preview ${previewId}`,
      400,
    );
  }

  const record: ScheduleAcceptanceRecord = {
    acceptanceId: `sched_acc_${crypto.randomUUID()}`,
    previewId,
    loanId,
    borrowerAddress,
    selectedAlternative,
    termsDigest,
    acceptedAt: new Date(nowMs).toISOString(),
    idempotencyKey,
    submissionReady: true,
    contractModified: false,
    idempotentReplay: false,
  };

  acceptanceByIdempotency.set(`${borrowerAddress}:${idempotencyKey}`, record);
  return record;
}

export function clearRepaymentSchedulePreviewStoreForTests(): void {
  previewStore.clear();
  acceptanceByIdempotency.clear();
}
