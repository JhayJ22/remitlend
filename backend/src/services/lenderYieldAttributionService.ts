import { splitProRata } from '../money/decimal.js';

export type YieldSourceCategory = 'INTEREST' | 'FEES' | 'INCENTIVES' | 'ROUNDING';

export interface YieldSourceEvent {
  eventId: string;
  txHash: string;
  ledger: number;
  ledgerClosedAt: string;
  eventType:
    | 'InterestAccrued'
    | 'FeeCollected'
    | 'IncentiveDistributed'
    | 'YieldDistributed'
    | 'LoanRepaid';
  category: Exclude<YieldSourceCategory, 'ROUNDING'>;
  poolGrossAmountStroops: bigint;
  depositorWeight: bigint;
  totalPoolWeight: bigint;
}

export interface AttributedYieldEvent {
  eventId: string;
  txHash: string;
  ledger: number;
  ledgerClosedAt: string;
  eventType: YieldSourceEvent['eventType'];
  category: YieldSourceCategory;
  poolGrossAmountStroops: bigint;
  attributedStroops: bigint;
  roundingAdjustmentStroops: bigint;
}

export interface YieldAttributionBreakdown {
  interestStroops: bigint;
  feeStroops: bigint;
  incentiveStroops: bigint;
  roundingStroops: bigint;
  totalRealizedYieldStroops: bigint;
}

export interface YieldReconciliationResult {
  status: 'RECONCILED' | 'DISCREPANCY_DETECTED';
  reportedTotalStroops: bigint;
  poolAccountingTotalStroops: bigint;
  eventHistoryTotalStroops: bigint;
  accountingDeltaStroops: bigint;
  eventHistoryDeltaStroops: bigint;
  allocationRule: 'largest_remainder';
}

export interface LenderYieldAttributionReport {
  depositorAddress: string;
  allocationRule: 'largest_remainder';
  breakdown: YieldAttributionBreakdown;
  reconciliation: YieldReconciliationResult;
  events: AttributedYieldEvent[];
  deduplicatedEventCount: number;
}

export class LenderYieldAttributionError extends Error {
  constructor(
    public readonly code:
      | 'OWNERSHIP_VIOLATION'
      | 'INVALID_POOL_WEIGHT'
      | 'INVALID_EVENT_AMOUNT'
      | 'ATTRIBUTION_DEPENDENCY_UNAVAILABLE',
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = 'LenderYieldAttributionError';
  }
}

export function attributeRealizedYield(params: {
  depositorAddress: string;
  actorAddress: string;
  sourceEvents: readonly YieldSourceEvent[];
  poolAccountingTotalStroops: bigint;
}): LenderYieldAttributionReport {
  const { depositorAddress, actorAddress, sourceEvents, poolAccountingTotalStroops } = params;

  if (!actorAddress || !depositorAddress || actorAddress !== depositorAddress) {
    throw new LenderYieldAttributionError(
      'OWNERSHIP_VIOLATION',
      'Authenticated wallet does not match depositor address',
      403,
    );
  }

  // Deduplicate source events idempotently by eventId
  const uniqueEventsMap = new Map<string, YieldSourceEvent>();
  for (const evt of sourceEvents) {
    if (!uniqueEventsMap.has(evt.eventId)) {
      uniqueEventsMap.set(evt.eventId, evt);
    }
  }
  const deduplicatedEvents = Array.from(uniqueEventsMap.values()).sort((a, b) => {
    if (a.ledger !== b.ledger) return a.ledger - b.ledger;
    return a.eventId.localeCompare(b.eventId);
  });

  let interestStroops = 0n;
  let feeStroops = 0n;
  let incentiveStroops = 0n;
  let roundingStroops = 0n;
  let eventHistoryTotalStroops = 0n;

  const attributedEvents: AttributedYieldEvent[] = [];

  for (const evt of deduplicatedEvents) {
    if (evt.poolGrossAmountStroops < 0n) {
      throw new LenderYieldAttributionError(
        'INVALID_EVENT_AMOUNT',
        `Event ${evt.eventId} has negative amount`,
        400,
      );
    }
    if (evt.totalPoolWeight <= 0n || evt.depositorWeight < 0n || evt.depositorWeight > evt.totalPoolWeight) {
      throw new LenderYieldAttributionError(
        'INVALID_POOL_WEIGHT',
        `Event ${evt.eventId} has invalid depositor/pool weight`,
        400,
      );
    }

    const otherWeight = evt.totalPoolWeight - evt.depositorWeight;
    const [depositorShare] = splitProRata(evt.poolGrossAmountStroops, [
      evt.depositorWeight,
      otherWeight,
    ]);
    const attributed = depositorShare ?? 0n;
    const floorShare = (evt.poolGrossAmountStroops * evt.depositorWeight) / evt.totalPoolWeight;
    const roundingDelta = attributed - floorShare;

    if (evt.category === 'INTEREST') {
      interestStroops += floorShare;
    } else if (evt.category === 'FEES') {
      feeStroops += floorShare;
    } else {
      incentiveStroops += floorShare;
    }
    roundingStroops += roundingDelta;
    eventHistoryTotalStroops += attributed;

    attributedEvents.push({
      eventId: evt.eventId,
      txHash: evt.txHash,
      ledger: evt.ledger,
      ledgerClosedAt: evt.ledgerClosedAt,
      eventType: evt.eventType,
      category: evt.category,
      poolGrossAmountStroops: evt.poolGrossAmountStroops,
      attributedStroops: attributed,
      roundingAdjustmentStroops: roundingDelta,
    });
  }

  const totalRealizedYieldStroops =
    interestStroops + feeStroops + incentiveStroops + roundingStroops;
  const accountingDeltaStroops = totalRealizedYieldStroops - poolAccountingTotalStroops;
  const eventHistoryDeltaStroops = totalRealizedYieldStroops - eventHistoryTotalStroops;

  const status: YieldReconciliationResult['status'] =
    accountingDeltaStroops === 0n && eventHistoryDeltaStroops === 0n
      ? 'RECONCILED'
      : 'DISCREPANCY_DETECTED';

  return {
    depositorAddress,
    allocationRule: 'largest_remainder',
    breakdown: {
      interestStroops,
      feeStroops,
      incentiveStroops,
      roundingStroops,
      totalRealizedYieldStroops,
    },
    reconciliation: {
      status,
      reportedTotalStroops: totalRealizedYieldStroops,
      poolAccountingTotalStroops,
      eventHistoryTotalStroops,
      accountingDeltaStroops,
      eventHistoryDeltaStroops,
      allocationRule: 'largest_remainder',
    },
    events: attributedEvents,
    deduplicatedEventCount: deduplicatedEvents.length,
  };
}
