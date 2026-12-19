export type WithdrawalDelayReason =
  | 'none'
  | 'cooldown_active'
  | 'pool_utilization_high'
  | 'liquidity_reserved'
  | 'pool_paused';

export type WithdrawalPositionStatus = 'queued' | 'partially_completed' | 'completed' | 'cancelled';

export interface QueuedWithdrawalPosition {
  positionId: string;
  lenderAddress: string;
  poolId: string;
  requestedStroops: bigint;
  eligibleStroops: bigint;
  queuedStroops: bigint;
  completedStroops: bigint;
  delayReason: WithdrawalDelayReason;
  status: WithdrawalPositionStatus;
  createdAtLedger: number;
  lastReconciledLedger: number;
  reconciledTxHashes: string[];
}

export interface FinalizedWithdrawEvent {
  txHash: string;
  ledgerSeq: number;
  positionId: string;
  settledStroops: bigint;
}

export class LenderWithdrawalQueueService {
  private readonly positions = new Map<string, QueuedWithdrawalPosition>();

  createWithdrawalPosition(params: {
    positionId: string;
    lenderAddress: string;
    poolId: string;
    requestedStroops: bigint;
    immediatelyEligibleStroops: bigint;
    delayReason: WithdrawalDelayReason;
    ledgerSeq: number;
  }): QueuedWithdrawalPosition {
    if (this.positions.has(params.positionId)) {
      throw new Error('WITHDRAWAL_POSITION_ALREADY_EXISTS');
    }
    if (params.requestedStroops <= 0n || params.immediatelyEligibleStroops < 0n) {
      throw new Error('INVALID_WITHDRAWAL_AMOUNT');
    }
    if (params.immediatelyEligibleStroops > params.requestedStroops) {
      throw new Error('ELIGIBLE_EXCEEDS_REQUESTED');
    }
    const queuedStroops = params.requestedStroops - params.immediatelyEligibleStroops;
    if (queuedStroops > 0n && params.delayReason === 'none') {
      throw new Error('DELAY_REASON_REQUIRED_WHEN_QUEUED');
    }

    const pos: QueuedWithdrawalPosition = {
      positionId: params.positionId,
      lenderAddress: params.lenderAddress,
      poolId: params.poolId,
      requestedStroops: params.requestedStroops,
      eligibleStroops: params.immediatelyEligibleStroops,
      queuedStroops,
      completedStroops: 0n,
      delayReason: queuedStroops > 0n ? params.delayReason : 'none',
      status: 'queued',
      createdAtLedger: params.ledgerSeq,
      lastReconciledLedger: params.ledgerSeq,
      reconciledTxHashes: [],
    };
    this.positions.set(pos.positionId, pos);
    return { ...pos, reconciledTxHashes: [...pos.reconciledTxHashes] };
  }

  /**
   * Reconcile a finalized on-chain pool withdrawal event idempotently by txHash.
   * Ensures `completed + eligible + queued === requested` invariant holds on every transition.
   */
  reconcileFinalizedWithdrawEvent(event: FinalizedWithdrawEvent): QueuedWithdrawalPosition {
    const pos = this.positions.get(event.positionId);
    if (!pos) {
      throw new Error('WITHDRAWAL_POSITION_NOT_FOUND');
    }
    if (event.settledStroops <= 0n) {
      throw new Error('INVALID_SETTLED_AMOUNT');
    }
    if (pos.reconciledTxHashes.includes(event.txHash)) {
      return { ...pos, reconciledTxHashes: [...pos.reconciledTxHashes] };
    }
    if (pos.status === 'cancelled' || pos.status === 'completed') {
      throw new Error('WITHDRAWAL_POSITION_TERMINAL');
    }
    const remaining = pos.requestedStroops - pos.completedStroops;
    if (event.settledStroops > remaining) {
      throw new Error('SETTLEMENT_EXCEEDS_REMAINING_WITHDRAWAL');
    }

    pos.completedStroops += event.settledStroops;
    const consumeFromEligible =
      event.settledStroops <= pos.eligibleStroops ? event.settledStroops : pos.eligibleStroops;
    pos.eligibleStroops -= consumeFromEligible;
    const consumeFromQueued = event.settledStroops - consumeFromEligible;
    pos.queuedStroops -= consumeFromQueued;

    pos.lastReconciledLedger = event.ledgerSeq;
    pos.reconciledTxHashes.push(event.txHash);
    if (pos.completedStroops === pos.requestedStroops) {
      pos.status = 'completed';
      pos.delayReason = 'none';
    } else {
      pos.status = 'partially_completed';
    }
    return { ...pos, reconciledTxHashes: [...pos.reconciledTxHashes] };
  }

  getPosition(positionId: string): QueuedWithdrawalPosition | undefined {
    const pos = this.positions.get(positionId);
    return pos ? { ...pos, reconciledTxHashes: [...pos.reconciledTxHashes] } : undefined;
  }
}
