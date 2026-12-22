import crypto from 'node:crypto';
import { DEFAULT_MODE, roundDiv, scaledIntegerToNumber } from '../money/decimal.js';

export interface PublishedPoolRules {
  poolId: string;
  cooldownLedgers: number;
  ledgerCloseSeconds: number;
  reserveBufferBps: number;
  noticePeriodSeconds: number;
  snapshotAt: string;
  maxSnapshotAgeSeconds: number;
}

export interface OutstandingCommitment {
  commitmentId: string;
  kind: 'ACTIVE_LOAN_MATURITY' | 'QUEUED_WITHDRAWAL';
  amountStroops: bigint;
  expectedAt: string;
}

export interface DepositorPositionInput {
  depositorAddress: string;
  actorAddress: string;
  positionStroops: bigint;
  poolLiquidBalanceStroops: bigint;
  poolTotalPositionStroops: bigint;
  lastDepositAt: string | null;
  rules: PublishedPoolRules;
  commitments: readonly OutstandingCommitment[];
  nowMs?: number;
}

export interface ForecastHorizonEstimate {
  horizonLabel: 'IMMEDIATE' | '7D' | '30D' | '90D' | 'FULL_MATURITY';
  horizonDays: number;
  estimatedAvailableStroops: bigint;
  expectedShareOfPositionBps: number;
  blockedByCooldownStroops: bigint;
  blockedByQueueOrLoansStroops: bigint;
  expectedAvailableAt: string;
}

export interface LiquidityForecastReport {
  forecastId: string;
  poolId: string;
  depositorAddress: string;
  positionStroops: bigint;
  isGuaranteed: false;
  forecastLabel: 'NON_GUARANTEED_ESTIMATE';
  disclaimer: string;
  assumptions: string[];
  snapshotAt: string;
  generatedAt: string;
  horizons: ForecastHorizonEstimate[];
}

export interface RedemptionOutcomeInput {
  forecastId: string;
  depositorAddress: string;
  actorAddress: string;
  horizonLabel: ForecastHorizonEstimate['horizonLabel'];
  actualRedeemedStroops: bigint;
  actualSettledAt: string;
  txHash: string;
}

export interface ForecastVsOutcomeComparison {
  comparisonId: string;
  forecastId: string;
  depositorAddress: string;
  horizonLabel: ForecastHorizonEstimate['horizonLabel'];
  forecastedAvailableStroops: bigint;
  actualRedeemedStroops: bigint;
  amountVarianceStroops: bigint;
  varianceBps: number;
  expectedAvailableAt: string;
  actualSettledAt: string;
  timingDeltaSeconds: number;
  monitoringStatus: 'WITHIN_TOLERANCE' | 'VARIANCE_ALERT' | 'DELAYED_REDEMPTION';
  txHash: string;
  idempotentReplay: boolean;
}

export class LenderLiquidityForecastError extends Error {
  constructor(
    public readonly code:
      | 'OWNERSHIP_VIOLATION'
      | 'STALE_POOL_SNAPSHOT'
      | 'INVALID_POSITION'
      | 'FORECAST_NOT_FOUND'
      | 'HORIZON_NOT_FOUND'
      | 'FORECAST_DEPENDENCY_UNAVAILABLE',
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = 'LenderLiquidityForecastError';
  }
}

const forecastStore = new Map<string, LiquidityForecastReport>();
const comparisonByTxHash = new Map<string, ForecastVsOutcomeComparison>();

const HORIZON_CONFIG: ReadonlyArray<{
  horizonLabel: ForecastHorizonEstimate['horizonLabel'];
  horizonDays: number;
}> = [
  { horizonLabel: 'IMMEDIATE', horizonDays: 0 },
  { horizonLabel: '7D', horizonDays: 7 },
  { horizonLabel: '30D', horizonDays: 30 },
  { horizonLabel: '90D', horizonDays: 90 },
  { horizonLabel: 'FULL_MATURITY', horizonDays: 365 },
];

function assertLenderOwnership(actorAddress: string, depositorAddress: string): void {
  if (!actorAddress || !depositorAddress || actorAddress !== depositorAddress) {
    throw new LenderLiquidityForecastError(
      'OWNERSHIP_VIOLATION',
      'Authenticated wallet does not match depositor address',
      403,
    );
  }
}

export function buildLiquidityForecast(input: DepositorPositionInput): LiquidityForecastReport {
  assertLenderOwnership(input.actorAddress, input.depositorAddress);

  const nowMs = input.nowMs ?? Date.now();
  const snapshotMs = Date.parse(input.rules.snapshotAt);
  if (
    Number.isNaN(snapshotMs) ||
    nowMs - snapshotMs > input.rules.maxSnapshotAgeSeconds * 1000
  ) {
    throw new LenderLiquidityForecastError(
      'STALE_POOL_SNAPSHOT',
      'Pool rules and commitment snapshot is stale; refresh before forecasting',
      409,
    );
  }

  if (input.positionStroops < 0n || input.poolLiquidBalanceStroops < 0n) {
    throw new LenderLiquidityForecastError(
      'INVALID_POSITION',
      'Position and pool liquidity amounts must be non-negative integers',
      400,
    );
  }

  const cooldownSeconds = Math.max(
    input.rules.cooldownLedgers * input.rules.ledgerCloseSeconds,
    input.rules.noticePeriodSeconds,
  );
  const lastDepositMs = input.lastDepositAt ? Date.parse(input.lastDepositAt) : 0;
  const cooldownEndsMs = lastDepositMs > 0 ? lastDepositMs + cooldownSeconds * 1000 : nowMs;
  const effectiveCooldownEndMs = Math.max(nowMs, cooldownEndsMs);

  const reserveHoldStroops = roundDiv(
    input.poolLiquidBalanceStroops * BigInt(input.rules.reserveBufferBps),
    10_000n,
    DEFAULT_MODE,
  );
  const baseDeployableLiquid =
    input.poolLiquidBalanceStroops > reserveHoldStroops
      ? input.poolLiquidBalanceStroops - reserveHoldStroops
      : 0n;

  const horizons: ForecastHorizonEstimate[] = HORIZON_CONFIG.map(({ horizonLabel, horizonDays }) => {
    const horizonCutoffMs = nowMs + horizonDays * 86_400_000;

    if (input.positionStroops === 0n) {
      return {
        horizonLabel,
        horizonDays,
        estimatedAvailableStroops: 0n,
        expectedShareOfPositionBps: 0,
        blockedByCooldownStroops: 0n,
        blockedByQueueOrLoansStroops: 0n,
        expectedAvailableAt: new Date(horizonCutoffMs).toISOString(),
      };
    }

    if (effectiveCooldownEndMs > horizonCutoffMs) {
      return {
        horizonLabel,
        horizonDays,
        estimatedAvailableStroops: 0n,
        expectedShareOfPositionBps: 0,
        blockedByCooldownStroops: input.positionStroops,
        blockedByQueueOrLoansStroops: 0n,
        expectedAvailableAt: new Date(effectiveCooldownEndMs).toISOString(),
      };
    }

    let maturingLoanInflows = 0n;
    let queuedWithdrawalOutflows = 0n;
    for (const c of input.commitments) {
      const expectedMs = Date.parse(c.expectedAt);
      if (Number.isNaN(expectedMs) || expectedMs > horizonCutoffMs) continue;
      if (c.kind === 'ACTIVE_LOAN_MATURITY') {
        maturingLoanInflows += c.amountStroops;
      } else if (c.kind === 'QUEUED_WITHDRAWAL') {
        queuedWithdrawalOutflows += c.amountStroops;
      }
    }

    const projectedPoolLiquidity =
      baseDeployableLiquid + maturingLoanInflows > queuedWithdrawalOutflows
        ? baseDeployableLiquid + maturingLoanInflows - queuedWithdrawalOutflows
        : 0n;

    const totalPool =
      input.poolTotalPositionStroops > 0n ? input.poolTotalPositionStroops : input.positionStroops;
    const proRataCap = roundDiv(
      projectedPoolLiquidity * input.positionStroops,
      totalPool,
      DEFAULT_MODE,
    );
    const estimatedAvailableStroops =
      proRataCap < input.positionStroops ? proRataCap : input.positionStroops;
    const blockedByQueueOrLoansStroops = input.positionStroops - estimatedAvailableStroops;
    const expectedShareOfPositionBps = Number(
      roundDiv(estimatedAvailableStroops * 10_000n, input.positionStroops, DEFAULT_MODE),
    );

    return {
      horizonLabel,
      horizonDays,
      estimatedAvailableStroops,
      expectedShareOfPositionBps,
      blockedByCooldownStroops: 0n,
      blockedByQueueOrLoansStroops,
      expectedAvailableAt: new Date(
        Math.max(effectiveCooldownEndMs, horizonCutoffMs),
      ).toISOString(),
    };
  });

  const report: LiquidityForecastReport = {
    forecastId: `fc_${crypto.randomUUID()}`,
    poolId: input.rules.poolId,
    depositorAddress: input.depositorAddress,
    positionStroops: input.positionStroops,
    isGuaranteed: false,
    forecastLabel: 'NON_GUARANTEED_ESTIMATE',
    disclaimer:
      'Non-guaranteed estimate derived from published pool rules, reserve buffers, and scheduled loan/withdrawal commitments. Actual redemption timing and amounts depend on borrower repayments and concurrent withdrawal demand.',
    assumptions: [
      `Reserve buffer held back: ${input.rules.reserveBufferBps} bps`,
      `Cooldown/notice floor: ${cooldownSeconds}s (${input.rules.cooldownLedgers} ledgers at ${input.rules.ledgerCloseSeconds}s/ledger)`,
      `Active commitments evaluated: ${input.commitments.length}`,
      'Assumes scheduled loan repayments settle on-time without new defaults.',
    ],
    snapshotAt: input.rules.snapshotAt,
    generatedAt: new Date(nowMs).toISOString(),
    horizons,
  };

  forecastStore.set(report.forecastId, report);
  return report;
}

export function compareForecastToRedemptionOutcome(
  input: RedemptionOutcomeInput,
): ForecastVsOutcomeComparison {
  assertLenderOwnership(input.actorAddress, input.depositorAddress);

  const existing = comparisonByTxHash.get(`${input.forecastId}:${input.txHash}`);
  if (existing) {
    return { ...existing, idempotentReplay: true };
  }

  const forecast = forecastStore.get(input.forecastId);
  if (!forecast || forecast.depositorAddress !== input.depositorAddress) {
    throw new LenderLiquidityForecastError(
      'FORECAST_NOT_FOUND',
      'Liquidity forecast not found for depositor',
      404,
    );
  }

  const horizon = forecast.horizons.find((h) => h.horizonLabel === input.horizonLabel);
  if (!horizon) {
    throw new LenderLiquidityForecastError(
      'HORIZON_NOT_FOUND',
      `Forecast horizon ${input.horizonLabel} not found`,
      404,
    );
  }

  const amountVarianceStroops = input.actualRedeemedStroops - horizon.estimatedAvailableStroops;
  const absVariance = amountVarianceStroops < 0n ? -amountVarianceStroops : amountVarianceStroops;
  const varianceBps =
    horizon.estimatedAvailableStroops > 0n
      ? scaledIntegerToNumber(
          roundDiv(absVariance * 10_000n, horizon.estimatedAvailableStroops, DEFAULT_MODE),
          0,
        )
      : input.actualRedeemedStroops === 0n
        ? 0
        : 10_000;

  const timingDeltaSeconds = Math.round(
    (Date.parse(input.actualSettledAt) - Date.parse(horizon.expectedAvailableAt)) / 1000,
  );

  let monitoringStatus: ForecastVsOutcomeComparison['monitoringStatus'] = 'WITHIN_TOLERANCE';
  if (timingDeltaSeconds > 86_400) {
    monitoringStatus = 'DELAYED_REDEMPTION';
  } else if (varianceBps > 500) {
    monitoringStatus = 'VARIANCE_ALERT';
  }

  const comparison: ForecastVsOutcomeComparison = {
    comparisonId: `cmp_${crypto.randomUUID()}`,
    forecastId: input.forecastId,
    depositorAddress: input.depositorAddress,
    horizonLabel: input.horizonLabel,
    forecastedAvailableStroops: horizon.estimatedAvailableStroops,
    actualRedeemedStroops: input.actualRedeemedStroops,
    amountVarianceStroops,
    varianceBps,
    expectedAvailableAt: horizon.expectedAvailableAt,
    actualSettledAt: input.actualSettledAt,
    timingDeltaSeconds,
    monitoringStatus,
    txHash: input.txHash,
    idempotentReplay: false,
  };

  comparisonByTxHash.set(`${input.forecastId}:${input.txHash}`, comparison);
  return comparison;
}

export function clearLiquidityForecastStoreForTests(): void {
  forecastStore.clear();
  comparisonByTxHash.clear();
}
