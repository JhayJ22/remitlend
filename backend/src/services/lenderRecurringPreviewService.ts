import crypto from 'crypto';

export type ContributionCadence = 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY';

export type RecurringScheduleStatus = 'ACTIVE' | 'PAUSED' | 'CANCELLED';

export type ContributionCycleStatus =
  | 'SCHEDULED'
  | 'PREVIEW_READY'
  | 'AWAITING_SIGNATURE'
  | 'EXECUTED'
  | 'SKIPPED'
  | 'FAILED';

export type CycleOutcomeReason =
  | 'INSUFFICIENT_BALANCE'
  | 'POOL_CAP_EXCEEDED'
  | 'CUMULATIVE_CAP_EXCEEDED'
  | 'SCHEDULE_PAUSED'
  | 'SCHEDULE_CANCELLED'
  | 'USER_DECLINED'
  | 'AUTHORIZATION_EXPIRED'
  | 'RPC_UNAVAILABLE'
  | 'TX_REJECTED';

export interface CreateRecurringScheduleInput {
  readonly lenderId: string;
  readonly poolId: string;
  readonly assetCode: string;
  readonly amountStroops: bigint;
  readonly cadence: ContributionCadence;
  readonly startAtIso: string;
  readonly maxCumulativeStroops?: bigint;
  readonly autoSign?: boolean;
  readonly idempotencyKey?: string;
}

export interface RecurringContributionSchedule {
  readonly scheduleId: string;
  readonly lenderId: string;
  readonly poolId: string;
  readonly assetCode: string;
  readonly amountStroops: bigint;
  readonly cadence: ContributionCadence;
  readonly cadenceIntervalDays: number;
  readonly startAtIso: string;
  readonly nextDueAtIso: string;
  readonly status: RecurringScheduleStatus;
  readonly autoSign: false;
  readonly requiresExplicitWalletSignature: true;
  readonly cumulativeExecutedStroops: bigint;
  readonly maxCumulativeStroops?: bigint;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface GenerateDueTimePreviewInput {
  readonly scheduleId: string;
  readonly lenderId: string;
  readonly availableBalanceStroops: bigint;
  readonly poolCapRemainingStroops: bigint;
  readonly nowIso: string;
  readonly previewValiditySeconds?: number;
}

export interface RecurringContributionPreview {
  readonly previewId: string;
  readonly scheduleId: string;
  readonly cycleNumber: number;
  readonly dueAtIso: string;
  readonly generatedAtIso: string;
  readonly expiresAtIso: string;
  readonly poolId: string;
  readonly assetCode: string;
  readonly amountStroops: bigint;
  readonly projectedCumulativeStroops: bigint;
  readonly availableBalanceStroops: bigint;
  readonly poolCapRemainingStroops: bigint;
  readonly autoSign: false;
  readonly requiresExplicitWalletSignature: true;
  readonly balanceMutated: false;
  readonly executable: boolean;
  readonly blockingReasons: readonly CycleOutcomeReason[];
  readonly authorizationNonce: string;
  readonly unsignedIntentHash: string;
  readonly assumptions: readonly string[];
}

export interface AuthorizeContributionCycleInput {
  readonly scheduleId: string;
  readonly lenderId: string;
  readonly previewId: string;
  readonly authorizationNonce: string;
  readonly walletSignatureRef: string;
  readonly nowIso: string;
}

export interface RecordCycleOutcomeInput {
  readonly scheduleId: string;
  readonly lenderId: string;
  readonly cycleNumber: number;
  readonly dueAtIso: string;
  readonly status: 'SKIPPED' | 'FAILED';
  readonly reason: CycleOutcomeReason;
  readonly detail: string;
  readonly occurredAtIso: string;
  readonly previewId?: string;
}

export interface ContributionCycleRecord {
  readonly cycleId: string;
  readonly scheduleId: string;
  readonly cycleNumber: number;
  readonly dueAtIso: string;
  readonly amountStroops: bigint;
  readonly status: ContributionCycleStatus;
  readonly autoSign: false;
  readonly requiresExplicitWalletSignature: true;
  readonly recordedAtIso: string;
  readonly previewId?: string;
  readonly walletSignatureRef?: string;
  readonly reason?: CycleOutcomeReason;
  readonly detail?: string;
}

export interface RecurringCycleSummary {
  readonly scheduleId: string;
  readonly totalCycles: number;
  readonly executedCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly cumulativeExecutedStroops: bigint;
  readonly cycles: readonly ContributionCycleRecord[];
}

export class RecurringPreviewError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RecurringPreviewError';
    this.code = code;
  }
}

const CADENCE_DAYS: Record<ContributionCadence, number> = {
  WEEKLY: 7,
  BIWEEKLY: 14,
  MONTHLY: 30,
};

const MS_PER_DAY = 86_400_000;
const DEFAULT_PREVIEW_VALIDITY_SECONDS = 900;
const MAX_PREVIEW_VALIDITY_SECONDS = 3600;

function parseIsoTimestamp(iso: string, field: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new RecurringPreviewError('INVALID_TIMESTAMP', `${field} must be a valid ISO-8601 timestamp.`);
  }
  return ms;
}

function advanceIsoByDays(iso: string, days: number): string {
  const baseMs = parseIsoTimestamp(iso, 'timestamp');
  return new Date(baseMs + days * MS_PER_DAY).toISOString();
}

export class LenderRecurringPreviewService {
  private readonly schedules = new Map<string, RecurringContributionSchedule>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly previews = new Map<string, RecurringContributionPreview>();
  private readonly cyclesBySchedule = new Map<string, ContributionCycleRecord[]>();
  private readonly consumedNonces = new Set<string>();
  private readonly usedSignatureRefs = new Set<string>();

  public createSchedule(input: CreateRecurringScheduleInput, nowIso: string): RecurringContributionSchedule {
    if (input.autoSign === true) {
      throw new RecurringPreviewError(
        'AUTO_SIGN_PROHIBITED',
        'Auto-signing recurring contributions is strictly prohibited; every deposit requires explicit wallet authorization.',
      );
    }

    if (!input.lenderId.trim() || !input.poolId.trim() || !input.assetCode.trim()) {
      throw new RecurringPreviewError(
        'INVALID_INPUT',
        'lenderId, poolId, and assetCode must be non-empty strings.',
      );
    }

    if (input.amountStroops <= 0n) {
      throw new RecurringPreviewError(
        'INVALID_AMOUNT',
        'amountStroops must be a positive integer greater than 0.',
      );
    }

    if (input.maxCumulativeStroops !== undefined && input.maxCumulativeStroops < input.amountStroops) {
      throw new RecurringPreviewError(
        'INVALID_CAP',
        'maxCumulativeStroops must be greater than or equal to amountStroops.',
      );
    }

    parseIsoTimestamp(input.startAtIso, 'startAtIso');
    parseIsoTimestamp(nowIso, 'nowIso');

    if (input.idempotencyKey) {
      const scopedKey = `${input.lenderId}:${input.idempotencyKey}`;
      const existingId = this.idempotencyIndex.get(scopedKey);
      if (existingId) {
        const existing = this.schedules.get(existingId);
        if (existing) {
          return existing;
        }
      }
    }

    const scheduleId = `rcsch_${crypto.randomBytes(12).toString('hex')}`;
    const cadenceIntervalDays = CADENCE_DAYS[input.cadence];

    const schedule: RecurringContributionSchedule = {
      scheduleId,
      lenderId: input.lenderId,
      poolId: input.poolId,
      assetCode: input.assetCode.toUpperCase(),
      amountStroops: input.amountStroops,
      cadence: input.cadence,
      cadenceIntervalDays,
      startAtIso: input.startAtIso,
      nextDueAtIso: input.startAtIso,
      status: 'ACTIVE',
      autoSign: false,
      requiresExplicitWalletSignature: true,
      cumulativeExecutedStroops: 0n,
      ...(input.maxCumulativeStroops !== undefined
        ? { maxCumulativeStroops: input.maxCumulativeStroops }
        : {}),
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    this.schedules.set(scheduleId, schedule);
    this.cyclesBySchedule.set(scheduleId, []);
    if (input.idempotencyKey) {
      this.idempotencyIndex.set(`${input.lenderId}:${input.idempotencyKey}`, scheduleId);
    }
    return schedule;
  }

  public transitionScheduleStatus(
    scheduleId: string,
    lenderId: string,
    nextStatus: RecurringScheduleStatus,
    nowIso: string,
  ): RecurringContributionSchedule {
    const schedule = this.requireOwnedSchedule(scheduleId, lenderId);
    parseIsoTimestamp(nowIso, 'nowIso');

    if (schedule.status === 'CANCELLED' && nextStatus !== 'CANCELLED') {
      throw new RecurringPreviewError(
        'TERMINAL_SCHEDULE_STATE',
        'Cancelled recurring schedules cannot be reactivated.',
      );
    }

    const updated: RecurringContributionSchedule = {
      ...schedule,
      status: nextStatus,
      updatedAtIso: nowIso,
    };
    this.schedules.set(scheduleId, updated);
    return updated;
  }

  public generateDueTimePreview(input: GenerateDueTimePreviewInput): RecurringContributionPreview {
    const schedule = this.requireOwnedSchedule(input.scheduleId, input.lenderId);
    const nowMs = parseIsoTimestamp(input.nowIso, 'nowIso');

    if (input.availableBalanceStroops < 0n || input.poolCapRemainingStroops < 0n) {
      throw new RecurringPreviewError(
        'INVALID_BALANCE_SNAPSHOT',
        'availableBalanceStroops and poolCapRemainingStroops must be non-negative integers.',
      );
    }

    const validitySeconds = input.previewValiditySeconds ?? DEFAULT_PREVIEW_VALIDITY_SECONDS;
    if (!Number.isInteger(validitySeconds) || validitySeconds < 60 || validitySeconds > MAX_PREVIEW_VALIDITY_SECONDS) {
      throw new RecurringPreviewError(
        'INVALID_PREVIEW_TTL',
        `previewValiditySeconds must be an integer between 60 and ${MAX_PREVIEW_VALIDITY_SECONDS}.`,
      );
    }

    const blockingReasons: CycleOutcomeReason[] = [];
    if (schedule.status === 'PAUSED') {
      blockingReasons.push('SCHEDULE_PAUSED');
    } else if (schedule.status === 'CANCELLED') {
      blockingReasons.push('SCHEDULE_CANCELLED');
    }

    if (input.availableBalanceStroops < schedule.amountStroops) {
      blockingReasons.push('INSUFFICIENT_BALANCE');
    }
    if (input.poolCapRemainingStroops < schedule.amountStroops) {
      blockingReasons.push('POOL_CAP_EXCEEDED');
    }

    const projectedCumulativeStroops = schedule.cumulativeExecutedStroops + schedule.amountStroops;
    if (
      schedule.maxCumulativeStroops !== undefined &&
      projectedCumulativeStroops > schedule.maxCumulativeStroops
    ) {
      blockingReasons.push('CUMULATIVE_CAP_EXCEEDED');
    }

    const existingCycles = this.cyclesBySchedule.get(schedule.scheduleId) ?? [];
    const cycleNumber = existingCycles.length + 1;
    const previewId = `rcprv_${crypto.randomBytes(12).toString('hex')}`;
    const authorizationNonce = crypto.randomBytes(16).toString('hex');
    const expiresAtIso = new Date(nowMs + validitySeconds * 1000).toISOString();

    const unsignedIntentHash = crypto
      .createHash('sha256')
      .update(
        [
          schedule.scheduleId,
          schedule.lenderId,
          schedule.poolId,
          schedule.assetCode,
          schedule.amountStroops.toString(),
          String(cycleNumber),
          schedule.nextDueAtIso,
          authorizationNonce,
          expiresAtIso,
        ].join('|'),
      )
      .digest('hex');

    const preview: RecurringContributionPreview = {
      previewId,
      scheduleId: schedule.scheduleId,
      cycleNumber,
      dueAtIso: schedule.nextDueAtIso,
      generatedAtIso: input.nowIso,
      expiresAtIso,
      poolId: schedule.poolId,
      assetCode: schedule.assetCode,
      amountStroops: schedule.amountStroops,
      projectedCumulativeStroops,
      availableBalanceStroops: input.availableBalanceStroops,
      poolCapRemainingStroops: input.poolCapRemainingStroops,
      autoSign: false,
      requiresExplicitWalletSignature: true,
      balanceMutated: false,
      executable: blockingReasons.length === 0,
      blockingReasons,
      authorizationNonce,
      unsignedIntentHash,
      assumptions: [
        'Preview does not sign, submit, or reserve wallet funds.',
        `Cadence advances deterministically by ${schedule.cadenceIntervalDays} UTC days per cycle.`,
        'A fresh per-cycle wallet signature bound to authorizationNonce is required before expiry.',
        'Balance and pool capacity checks reflect caller-supplied ledger snapshot values.',
      ],
    };

    this.previews.set(previewId, preview);
    return preview;
  }

  public authorizeAndRecordCycle(input: AuthorizeContributionCycleInput): ContributionCycleRecord {
    const schedule = this.requireOwnedSchedule(input.scheduleId, input.lenderId);
    const preview = this.previews.get(input.previewId);

    if (!preview || preview.scheduleId !== schedule.scheduleId) {
      throw new RecurringPreviewError(
        'PREVIEW_NOT_FOUND',
        'A valid due-time preview for this schedule is required before authorizing a cycle.',
      );
    }

    if (!preview.executable) {
      throw new RecurringPreviewError(
        'PREVIEW_NOT_EXECUTABLE',
        `Preview cannot be authorized due to blocking reasons: ${preview.blockingReasons.join(', ')}.`,
      );
    }

    if (schedule.status !== 'ACTIVE') {
      throw new RecurringPreviewError(
        'SCHEDULE_NOT_ACTIVE',
        `Schedule is ${schedule.status}; only ACTIVE schedules may authorize cycles.`,
      );
    }

    if (preview.authorizationNonce !== input.authorizationNonce) {
      throw new RecurringPreviewError(
        'NONCE_MISMATCH',
        'Authorization nonce does not match the issued due-time preview.',
      );
    }

    const nowMs = parseIsoTimestamp(input.nowIso, 'nowIso');
    const expiresMs = parseIsoTimestamp(preview.expiresAtIso, 'expiresAtIso');
    if (nowMs > expiresMs) {
      throw new RecurringPreviewError(
        'AUTHORIZATION_EXPIRED',
        'Due-time preview has expired; generate a fresh preview and sign a new wallet authorization.',
      );
    }

    const trimmedSig = input.walletSignatureRef.trim();
    if (!trimmedSig) {
      throw new RecurringPreviewError(
        'MISSING_WALLET_SIGNATURE',
        'A fresh walletSignatureRef is required for every value-bearing contribution cycle.',
      );
    }

    if (this.consumedNonces.has(input.authorizationNonce)) {
      throw new RecurringPreviewError(
        'STALE_NONCE_REPLAY',
        'Authorization nonce has already been consumed.',
      );
    }

    if (this.usedSignatureRefs.has(trimmedSig)) {
      throw new RecurringPreviewError(
        'SIGNATURE_REUSE_PROHIBITED',
        'Wallet signature reference has already been used on a prior cycle; each deposit requires a new wallet authorization.',
      );
    }

    this.consumedNonces.add(input.authorizationNonce);
    this.usedSignatureRefs.add(trimmedSig);

    const record: ContributionCycleRecord = {
      cycleId: `rccyc_${crypto.randomBytes(12).toString('hex')}`,
      scheduleId: schedule.scheduleId,
      cycleNumber: preview.cycleNumber,
      dueAtIso: preview.dueAtIso,
      amountStroops: preview.amountStroops,
      status: 'EXECUTED',
      autoSign: false,
      requiresExplicitWalletSignature: true,
      recordedAtIso: input.nowIso,
      previewId: preview.previewId,
      walletSignatureRef: trimmedSig,
    };

    const cycles = this.cyclesBySchedule.get(schedule.scheduleId) ?? [];
    cycles.push(record);
    this.cyclesBySchedule.set(schedule.scheduleId, cycles);

    const updatedSchedule: RecurringContributionSchedule = {
      ...schedule,
      cumulativeExecutedStroops: schedule.cumulativeExecutedStroops + preview.amountStroops,
      nextDueAtIso: advanceIsoByDays(schedule.nextDueAtIso, schedule.cadenceIntervalDays),
      updatedAtIso: input.nowIso,
    };
    this.schedules.set(schedule.scheduleId, updatedSchedule);

    return record;
  }

  public recordSkippedOrFailedCycle(input: RecordCycleOutcomeInput): ContributionCycleRecord {
    const schedule = this.requireOwnedSchedule(input.scheduleId, input.lenderId);
    parseIsoTimestamp(input.dueAtIso, 'dueAtIso');
    parseIsoTimestamp(input.occurredAtIso, 'occurredAtIso');

    if (!Number.isInteger(input.cycleNumber) || input.cycleNumber <= 0) {
      throw new RecurringPreviewError('INVALID_CYCLE_NUMBER', 'cycleNumber must be a positive integer.');
    }

    const record: ContributionCycleRecord = {
      cycleId: `rccyc_${crypto.randomBytes(12).toString('hex')}`,
      scheduleId: schedule.scheduleId,
      cycleNumber: input.cycleNumber,
      dueAtIso: input.dueAtIso,
      amountStroops: schedule.amountStroops,
      status: input.status,
      autoSign: false,
      requiresExplicitWalletSignature: true,
      recordedAtIso: input.occurredAtIso,
      ...(input.previewId !== undefined ? { previewId: input.previewId } : {}),
      reason: input.reason,
      detail: input.detail,
    };

    const cycles = this.cyclesBySchedule.get(schedule.scheduleId) ?? [];
    cycles.push(record);
    this.cyclesBySchedule.set(schedule.scheduleId, cycles);

    const updatedSchedule: RecurringContributionSchedule = {
      ...schedule,
      nextDueAtIso: advanceIsoByDays(schedule.nextDueAtIso, schedule.cadenceIntervalDays),
      updatedAtIso: input.occurredAtIso,
    };
    this.schedules.set(schedule.scheduleId, updatedSchedule);

    return record;
  }

  public getSchedule(scheduleId: string, lenderId: string): RecurringContributionSchedule {
    return this.requireOwnedSchedule(scheduleId, lenderId);
  }

  public getCycleSummary(scheduleId: string, lenderId: string): RecurringCycleSummary {
    const schedule = this.requireOwnedSchedule(scheduleId, lenderId);
    const cycles = [...(this.cyclesBySchedule.get(scheduleId) ?? [])];

    let executedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    for (const cycle of cycles) {
      if (cycle.status === 'EXECUTED') executedCount += 1;
      else if (cycle.status === 'SKIPPED') skippedCount += 1;
      else if (cycle.status === 'FAILED') failedCount += 1;
    }

    return {
      scheduleId,
      totalCycles: cycles.length,
      executedCount,
      skippedCount,
      failedCount,
      cumulativeExecutedStroops: schedule.cumulativeExecutedStroops,
      cycles,
    };
  }

  private requireOwnedSchedule(scheduleId: string, lenderId: string): RecurringContributionSchedule {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule) {
      throw new RecurringPreviewError('SCHEDULE_NOT_FOUND', `Recurring schedule ${scheduleId} was not found.`);
    }
    if (schedule.lenderId !== lenderId) {
      throw new RecurringPreviewError(
        'FORBIDDEN_SCHEDULE_ACCESS',
        'Caller does not own the requested recurring contribution schedule.',
      );
    }
    return schedule;
  }
}
