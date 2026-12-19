export type AssetRiskTier = 'CONSERVATIVE' | 'BALANCED' | 'ELEVATED';

export type ComparisonSortMode =
  | 'BALANCED_COMPOSITE'
  | 'LOWEST_RISK'
  | 'LOWEST_COST'
  | 'HIGHEST_LIQUIDITY'
  | 'PROJECTED_YIELD_ONLY';

export interface PoolComparisonSnapshot {
  readonly poolId: string;
  readonly poolName: string;
  readonly snapshotAtIso: string;
  readonly asset: {
    readonly code: string;
    readonly issuerTier: 'TIER_1_STABLE' | 'TIER_2_STABLE' | 'VOLATILE';
    readonly riskTier: AssetRiskTier;
  };
  readonly utilization: {
    readonly totalSuppliedStroops: bigint;
    readonly totalBorrowedStroops: bigint;
  };
  readonly reservePolicy: {
    readonly reserveFactorBps: number;
    readonly reserveBackstopStroops: bigint;
    readonly targetReserveCoverageBps: number;
  };
  readonly historicalPerformance: {
    readonly realizedNetYieldBps30d: number;
    readonly realizedNetYieldBps90d: number;
    readonly defaultLossBps90d: number;
    readonly sampleDays: number;
  };
  readonly liquidityRestrictions: {
    readonly lockupSeconds: number;
    readonly withdrawalCooldownSeconds: number;
    readonly withdrawalQueueDepthBps: number;
    readonly instantWithdrawalCapBps: number;
  };
  readonly feeBasis: {
    readonly managementFeeBps: number;
    readonly performanceFeeBps: number;
    readonly withdrawalFeeBps: number;
  };
  readonly projectedGrossYieldBps: number;
}

export interface ComparisonDimensionWeights {
  readonly riskWeightBps: number;
  readonly liquidityWeightBps: number;
  readonly costWeightBps: number;
  readonly historicalWeightBps: number;
  readonly projectedYieldWeightBps: number;
}

export interface ComparePoolsInput {
  readonly pools: readonly PoolComparisonSnapshot[];
  readonly asOfIso: string;
  readonly maxSnapshotAgeSeconds?: number;
  readonly sortMode?: ComparisonSortMode;
  readonly weights?: ComparisonDimensionWeights;
}

export interface PoolComparisonRow {
  readonly poolId: string;
  readonly poolName: string;
  readonly assetCode: string;
  readonly assetRiskTier: AssetRiskTier;
  readonly utilizationBps: number;
  readonly reserveCoverageBps: number;
  readonly reserveFactorBps: number;
  readonly totalFeeDragBps: number;
  readonly projectedGrossYieldBps: number;
  readonly projectedNetYieldBps: number;
  readonly realizedNetYieldBps30d: number;
  readonly realizedNetYieldBps90d: number;
  readonly defaultLossBps90d: number;
  readonly lockupSeconds: number;
  readonly withdrawalCooldownSeconds: number;
  readonly withdrawalQueueDepthBps: number;
  readonly instantWithdrawalCapBps: number;
  readonly dimensionScoresBps: {
    readonly riskSafetyScoreBps: number;
    readonly liquidityScoreBps: number;
    readonly costEfficiencyScoreBps: number;
    readonly historicalReliabilityScoreBps: number;
    readonly netYieldScoreBps: number;
    readonly compositeScoreBps: number;
  };
  readonly warnings: readonly string[];
}

export interface PoolComparisonResult {
  readonly comparedAtIso: string;
  readonly sortMode: Exclude<ComparisonSortMode, 'PROJECTED_YIELD_ONLY'>;
  readonly weights: ComparisonDimensionWeights;
  readonly rows: readonly PoolComparisonRow[];
  readonly assumptions: readonly string[];
}

export class PoolComparisonError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PoolComparisonError';
    this.code = code;
  }
}

const BPS_DENOMINATOR = 10_000;
const MAX_PROJECTED_YIELD_WEIGHT_BPS = 3_000;
const DEFAULT_MAX_SNAPSHOT_AGE_SECONDS = 3_600;

export const DEFAULT_COMPARISON_WEIGHTS: ComparisonDimensionWeights = {
  riskWeightBps: 3_000,
  liquidityWeightBps: 2_500,
  costWeightBps: 1_500,
  historicalWeightBps: 2_000,
  projectedYieldWeightBps: 1_000,
};

function clampBps(value: number): number {
  if (value < 0) return 0;
  if (value > BPS_DENOMINATOR) return BPS_DENOMINATOR;
  return Math.trunc(value);
}

function assertBps(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0 || value > BPS_DENOMINATOR) {
    throw new PoolComparisonError('INVALID_BPS', `${field} must be an integer between 0 and 10000.`);
  }
}

function assertNonNegativeInt(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new PoolComparisonError('INVALID_INTEGER', `${field} must be a non-negative integer.`);
  }
}

function validateWeights(weights: ComparisonDimensionWeights): void {
  assertBps(weights.riskWeightBps, 'riskWeightBps');
  assertBps(weights.liquidityWeightBps, 'liquidityWeightBps');
  assertBps(weights.costWeightBps, 'costWeightBps');
  assertBps(weights.historicalWeightBps, 'historicalWeightBps');
  assertBps(weights.projectedYieldWeightBps, 'projectedYieldWeightBps');

  const total =
    weights.riskWeightBps +
    weights.liquidityWeightBps +
    weights.costWeightBps +
    weights.historicalWeightBps +
    weights.projectedYieldWeightBps;

  if (total !== BPS_DENOMINATOR) {
    throw new PoolComparisonError(
      'INVALID_WEIGHT_SUM',
      `Dimension weights must sum to exactly ${BPS_DENOMINATOR} bps (received ${total}).`,
    );
  }

  if (weights.projectedYieldWeightBps > MAX_PROJECTED_YIELD_WEIGHT_BPS) {
    throw new PoolComparisonError(
      'YIELD_ONLY_RANKING_PROHIBITED',
      `projectedYieldWeightBps cannot exceed ${MAX_PROJECTED_YIELD_WEIGHT_BPS} bps; pools must never be ranked by projected yield alone.`,
    );
  }

  if (weights.riskWeightBps === 0 || weights.costWeightBps === 0 || weights.liquidityWeightBps === 0) {
    throw new PoolComparisonError(
      'MISSING_REQUIRED_DIMENSION_WEIGHT',
      'Risk, liquidity, and cost dimensions must each carry non-zero weight.',
    );
  }
}

function computeRatioBps(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) {
    return 0;
  }
  const scaled = (numerator * BigInt(BPS_DENOMINATOR)) / denominator;
  if (scaled > BigInt(BPS_DENOMINATOR)) {
    return BPS_DENOMINATOR;
  }
  return Number(scaled);
}

export class LenderPoolComparisonService {
  public comparePools(input: ComparePoolsInput): PoolComparisonResult {
    const sortMode = input.sortMode ?? 'BALANCED_COMPOSITE';
    if (sortMode === 'PROJECTED_YIELD_ONLY') {
      throw new PoolComparisonError(
        'YIELD_ONLY_RANKING_PROHIBITED',
        'Ranking pools by projected yield alone is prohibited; use a balanced risk, liquidity, and cost comparison mode.',
      );
    }

    const weights = input.weights ?? DEFAULT_COMPARISON_WEIGHTS;
    validateWeights(weights);

    const asOfMs = Date.parse(input.asOfIso);
    if (!Number.isFinite(asOfMs)) {
      throw new PoolComparisonError('INVALID_TIMESTAMP', 'asOfIso must be a valid ISO-8601 timestamp.');
    }

    const maxSnapshotAgeSeconds = input.maxSnapshotAgeSeconds ?? DEFAULT_MAX_SNAPSHOT_AGE_SECONDS;
    assertNonNegativeInt(maxSnapshotAgeSeconds, 'maxSnapshotAgeSeconds');

    if (input.pools.length === 0) {
      throw new PoolComparisonError('EMPTY_POOL_LIST', 'At least one pool snapshot is required for comparison.');
    }

    const seenPoolIds = new Set<string>();
    const rows: PoolComparisonRow[] = [];

    for (const pool of input.pools) {
      if (!pool.poolId.trim() || !pool.poolName.trim()) {
        throw new PoolComparisonError('INVALID_POOL_METADATA', 'poolId and poolName must be non-empty.');
      }
      if (seenPoolIds.has(pool.poolId)) {
        throw new PoolComparisonError('DUPLICATE_POOL_ID', `Duplicate poolId in comparison input: ${pool.poolId}.`);
      }
      seenPoolIds.add(pool.poolId);

      const snapMs = Date.parse(pool.snapshotAtIso);
      if (!Number.isFinite(snapMs)) {
        throw new PoolComparisonError('INVALID_TIMESTAMP', `Pool ${pool.poolId} has invalid snapshotAtIso.`);
      }
      const ageSeconds = Math.floor((asOfMs - snapMs) / 1000);
      if (ageSeconds < 0 || ageSeconds > maxSnapshotAgeSeconds) {
        throw new PoolComparisonError(
          'STALE_POOL_SNAPSHOT',
          `Pool ${pool.poolId} snapshot age (${ageSeconds}s) exceeds allowed freshness window (${maxSnapshotAgeSeconds}s).`,
        );
      }

      if (pool.utilization.totalSuppliedStroops < 0n || pool.utilization.totalBorrowedStroops < 0n) {
        throw new PoolComparisonError('INVALID_AMOUNT', `Pool ${pool.poolId} has negative utilization amounts.`);
      }
      if (pool.utilization.totalBorrowedStroops > pool.utilization.totalSuppliedStroops) {
        throw new PoolComparisonError(
          'INVALID_UTILIZATION',
          `Pool ${pool.poolId} borrowed stroops cannot exceed supplied stroops.`,
        );
      }
      if (pool.reservePolicy.reserveBackstopStroops < 0n) {
        throw new PoolComparisonError('INVALID_AMOUNT', `Pool ${pool.poolId} has negative reserve backstop.`);
      }

      assertBps(pool.reservePolicy.reserveFactorBps, 'reserveFactorBps');
      assertBps(pool.reservePolicy.targetReserveCoverageBps, 'targetReserveCoverageBps');
      assertBps(pool.historicalPerformance.defaultLossBps90d, 'defaultLossBps90d');
      assertNonNegativeInt(pool.historicalPerformance.sampleDays, 'sampleDays');
      assertNonNegativeInt(pool.liquidityRestrictions.lockupSeconds, 'lockupSeconds');
      assertNonNegativeInt(pool.liquidityRestrictions.withdrawalCooldownSeconds, 'withdrawalCooldownSeconds');
      assertBps(pool.liquidityRestrictions.withdrawalQueueDepthBps, 'withdrawalQueueDepthBps');
      assertBps(pool.liquidityRestrictions.instantWithdrawalCapBps, 'instantWithdrawalCapBps');
      assertBps(pool.feeBasis.managementFeeBps, 'managementFeeBps');
      assertBps(pool.feeBasis.performanceFeeBps, 'performanceFeeBps');
      assertBps(pool.feeBasis.withdrawalFeeBps, 'withdrawalFeeBps');
      assertBps(pool.projectedGrossYieldBps, 'projectedGrossYieldBps');

      const utilizationBps = computeRatioBps(
        pool.utilization.totalBorrowedStroops,
        pool.utilization.totalSuppliedStroops,
      );
      const reserveCoverageBps = computeRatioBps(
        pool.reservePolicy.reserveBackstopStroops,
        pool.utilization.totalSuppliedStroops,
      );

      // Total fee drag = management fee + performance fee share of gross yield + annualized exit friction
      const performanceDragBps = Math.trunc(
        (pool.projectedGrossYieldBps * pool.feeBasis.performanceFeeBps) / BPS_DENOMINATOR,
      );
      const totalFeeDragBps =
        pool.feeBasis.managementFeeBps + performanceDragBps + pool.feeBasis.withdrawalFeeBps;
      const projectedNetYieldBps = pool.projectedGrossYieldBps - totalFeeDragBps;

      // Dimension 1: Risk safety score (asset tier + utilization stress + reserve coverage + default loss)
      const assetTierPenalty =
        pool.asset.riskTier === 'CONSERVATIVE' ? 0 : pool.asset.riskTier === 'BALANCED' ? 1_200 : 2_800;
      const utilizationPenalty = utilizationBps > 7_500 ? (utilizationBps - 7_500) * 2 : 0;
      const reserveShortfallPenalty =
        reserveCoverageBps < pool.reservePolicy.targetReserveCoverageBps
          ? (pool.reservePolicy.targetReserveCoverageBps - reserveCoverageBps) * 2
          : 0;
      const lossPenalty = pool.historicalPerformance.defaultLossBps90d * 4;
      const riskSafetyScoreBps = clampBps(
        BPS_DENOMINATOR - assetTierPenalty - utilizationPenalty - reserveShortfallPenalty - lossPenalty,
      );

      // Dimension 2: Liquidity score (lockup, cooldown, queue depth, instant cap)
      const lockupDays = Math.ceil(pool.liquidityRestrictions.lockupSeconds / 86_400);
      const cooldownDays = Math.ceil(pool.liquidityRestrictions.withdrawalCooldownSeconds / 86_400);
      const lockupPenalty = Math.min(4_000, lockupDays * 100);
      const cooldownPenalty = Math.min(2_000, cooldownDays * 150);
      const queuePenalty = Math.trunc(pool.liquidityRestrictions.withdrawalQueueDepthBps / 2);
      const instantBonus = Math.trunc(pool.liquidityRestrictions.instantWithdrawalCapBps / 10);
      const liquidityScoreBps = clampBps(
        BPS_DENOMINATOR - lockupPenalty - cooldownPenalty - queuePenalty + instantBonus - 1_000,
      );

      // Dimension 3: Cost efficiency score (lower fee drag => higher score)
      const costEfficiencyScoreBps = clampBps(BPS_DENOMINATOR - totalFeeDragBps * 4);

      // Dimension 4: Historical reliability score (sample depth + realized vs default loss)
      const sampleMaturityBps =
        pool.historicalPerformance.sampleDays >= 90
          ? 3_000
          : Math.trunc((pool.historicalPerformance.sampleDays * 3_000) / 90);
      const realizedBaseBps = clampBps(
        Math.max(0, pool.historicalPerformance.realizedNetYieldBps90d) * 4,
      );
      const historicalReliabilityScoreBps = clampBps(
        sampleMaturityBps + Math.trunc(realizedBaseBps / 2) + 4_000 - pool.historicalPerformance.defaultLossBps90d * 5,
      );

      // Dimension 5: Capped net yield contribution (normalized against a 2000 bps cap)
      const netYieldScoreBps = clampBps(
        Math.trunc((Math.max(0, projectedNetYieldBps) * BPS_DENOMINATOR) / 2_000),
      );

      const compositeScoreBps = Math.trunc(
        (riskSafetyScoreBps * weights.riskWeightBps +
          liquidityScoreBps * weights.liquidityWeightBps +
          costEfficiencyScoreBps * weights.costWeightBps +
          historicalReliabilityScoreBps * weights.historicalWeightBps +
          netYieldScoreBps * weights.projectedYieldWeightBps) /
          BPS_DENOMINATOR,
      );

      const warnings: string[] = [];
      if (utilizationBps >= 8_500) {
        warnings.push('HIGH_UTILIZATION_STRESS');
      }
      if (reserveCoverageBps < pool.reservePolicy.targetReserveCoverageBps) {
        warnings.push('BELOW_TARGET_RESERVE_COVERAGE');
      }
      if (pool.historicalPerformance.sampleDays < 30) {
        warnings.push('LIMITED_HISTORICAL_SAMPLE');
      }
      if (projectedNetYieldBps - pool.historicalPerformance.realizedNetYieldBps90d > 250) {
        warnings.push('PROJECTED_YIELD_EXCEEDS_HISTORICAL_REALIZED');
      }
      if (pool.liquidityRestrictions.lockupSeconds > 0 || pool.liquidityRestrictions.withdrawalCooldownSeconds > 0) {
        warnings.push('LIQUIDITY_EXIT_RESTRICTIONS_APPLY');
      }

      rows.push({
        poolId: pool.poolId,
        poolName: pool.poolName,
        assetCode: pool.asset.code.toUpperCase(),
        assetRiskTier: pool.asset.riskTier,
        utilizationBps,
        reserveCoverageBps,
        reserveFactorBps: pool.reservePolicy.reserveFactorBps,
        totalFeeDragBps,
        projectedGrossYieldBps: pool.projectedGrossYieldBps,
        projectedNetYieldBps,
        realizedNetYieldBps30d: pool.historicalPerformance.realizedNetYieldBps30d,
        realizedNetYieldBps90d: pool.historicalPerformance.realizedNetYieldBps90d,
        defaultLossBps90d: pool.historicalPerformance.defaultLossBps90d,
        lockupSeconds: pool.liquidityRestrictions.lockupSeconds,
        withdrawalCooldownSeconds: pool.liquidityRestrictions.withdrawalCooldownSeconds,
        withdrawalQueueDepthBps: pool.liquidityRestrictions.withdrawalQueueDepthBps,
        instantWithdrawalCapBps: pool.liquidityRestrictions.instantWithdrawalCapBps,
        dimensionScoresBps: {
          riskSafetyScoreBps,
          liquidityScoreBps,
          costEfficiencyScoreBps,
          historicalReliabilityScoreBps,
          netYieldScoreBps,
          compositeScoreBps,
        },
        warnings,
      });
    }

    rows.sort((a, b) => {
      const delta = this.compareBySortMode(a, b, sortMode);
      if (delta !== 0) return delta;
      return a.poolId.localeCompare(b.poolId);
    });

    return {
      comparedAtIso: input.asOfIso,
      sortMode,
      weights,
      rows,
      assumptions: [
        'All ratios and fee drag calculations use deterministic integer basis points (10000 bps = 100%).',
        'Performance fee drag is applied to projected gross yield; withdrawal fees are included as full single-cycle exit cost.',
        'Pools are never ranked on projected yield alone; projected yield weight is capped at 3000 bps.',
        'Historical performance does not guarantee future realized net yields.',
      ],
    };
  }

  private compareBySortMode(
    a: PoolComparisonRow,
    b: PoolComparisonRow,
    sortMode: Exclude<ComparisonSortMode, 'PROJECTED_YIELD_ONLY'>,
  ): number {
    switch (sortMode) {
      case 'LOWEST_RISK':
        return b.dimensionScoresBps.riskSafetyScoreBps - a.dimensionScoresBps.riskSafetyScoreBps;
      case 'LOWEST_COST':
        return a.totalFeeDragBps - b.totalFeeDragBps;
      case 'HIGHEST_LIQUIDITY':
        return b.dimensionScoresBps.liquidityScoreBps - a.dimensionScoresBps.liquidityScoreBps;
      case 'BALANCED_COMPOSITE':
        return b.dimensionScoresBps.compositeScoreBps - a.dimensionScoresBps.compositeScoreBps;
    }
  }
}
