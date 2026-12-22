import type { AssetRiskTier } from './lenderPoolComparisonService.js';
import { scaledIntegerToNumber } from '../money/decimal.js';

export interface PlannerPoolCandidate {
  readonly poolId: string;
  readonly assetCode: string;
  readonly riskTier: AssetRiskTier;
  readonly availableCapacityStroops: bigint;
  readonly utilizationBps: number;
  readonly reserveCoverageBps: number;
  readonly lockupSeconds: number;
  readonly projectedNetYieldBps: number;
  readonly totalFeeDragBps: number;
}

export interface AllocationPolicyConstraints {
  readonly maxSinglePoolShareBps: number;
  readonly maxSingleAssetShareBps: number;
  readonly minLiquidReserveBps: number;
  readonly maxLockupSeconds: number;
  readonly maxPoolUtilizationBps: number;
  readonly minReserveCoverageBps: number;
  readonly allowedRiskTiers?: readonly AssetRiskTier[];
  readonly excludedPoolIds?: readonly string[];
  readonly excludedAssets?: readonly string[];
}

export interface AllocationPolicyViolation {
  readonly code:
    | 'EXECUTION_PROHIBITED_IN_SIMULATION'
    | 'BUDGET_EXCEEDED'
    | 'POOL_CAPACITY_EXCEEDED'
    | 'SINGLE_POOL_CONCENTRATION_EXCEEDED'
    | 'SINGLE_ASSET_CONCENTRATION_EXCEEDED'
    | 'MIN_LIQUID_RESERVE_BREACHED'
    | 'LOCKUP_EXCEEDS_MAX'
    | 'UTILIZATION_EXCEEDS_MAX'
    | 'RESERVE_COVERAGE_BELOW_MIN'
    | 'POOL_EXCLUDED'
    | 'ASSET_EXCLUDED'
    | 'RISK_TIER_DISALLOWED'
    | 'UNKNOWN_POOL'
    | 'NEGATIVE_ALLOCATION'
    | 'NO_ELIGIBLE_POOLS';
  readonly message: string;
  readonly poolId?: string;
}

export interface ProposedPoolAllocation {
  readonly poolId: string;
  readonly amountStroops: bigint;
}

export interface EvaluateAllocationInput {
  readonly totalCapitalStroops: bigint;
  readonly pools: readonly PlannerPoolCandidate[];
  readonly proposedAllocations: readonly ProposedPoolAllocation[];
  readonly constraints: AllocationPolicyConstraints;
  readonly execute?: boolean;
}

export interface PlanAllocationInput {
  readonly totalCapitalStroops: bigint;
  readonly pools: readonly PlannerPoolCandidate[];
  readonly constraints: AllocationPolicyConstraints;
  readonly targetWeightsBps?: Readonly<Record<string, number>>;
  readonly execute?: boolean;
}

export interface PlannedPoolSlice {
  readonly poolId: string;
  readonly assetCode: string;
  readonly allocatedStroops: bigint;
  readonly portfolioShareBps: number;
  readonly projectedNetYieldBps: number;
  readonly lockupSeconds: number;
}

export interface AllocationSimulationReport {
  readonly simulationMode: true;
  readonly transactionSigned: false;
  readonly balancesMutated: false;
  readonly feasible: boolean;
  readonly totalCapitalStroops: bigint;
  readonly totalAllocatedStroops: bigint;
  readonly unallocatedLiquidBufferStroops: bigint;
  readonly unallocatedBufferBps: number;
  readonly weightedProjectedNetYieldBps: number;
  readonly weightedFeeDragBps: number;
  readonly maxLockupSecondsInPlan: number;
  readonly slices: readonly PlannedPoolSlice[];
  readonly violations: readonly AllocationPolicyViolation[];
  readonly assumptions: readonly string[];
}

export class AllocationPlannerError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AllocationPlannerError';
    this.code = code;
  }
}

const BPS_DENOMINATOR = 10_000n;

function assertBpsInt(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new AllocationPlannerError('INVALID_BPS', `${field} must be an integer between 0 and 10000.`);
  }
}

function validateConstraints(constraints: AllocationPolicyConstraints): void {
  assertBpsInt(constraints.maxSinglePoolShareBps, 'maxSinglePoolShareBps');
  assertBpsInt(constraints.maxSingleAssetShareBps, 'maxSingleAssetShareBps');
  assertBpsInt(constraints.minLiquidReserveBps, 'minLiquidReserveBps');
  assertBpsInt(constraints.maxPoolUtilizationBps, 'maxPoolUtilizationBps');
  assertBpsInt(constraints.minReserveCoverageBps, 'minReserveCoverageBps');
  if (!Number.isInteger(constraints.maxLockupSeconds) || constraints.maxLockupSeconds < 0) {
    throw new AllocationPlannerError('INVALID_LOCKUP', 'maxLockupSeconds must be a non-negative integer.');
  }
}

function shareBps(amount: bigint, total: bigint): number {
  if (total <= 0n || amount <= 0n) return 0;
  return scaledIntegerToNumber((amount * BPS_DENOMINATOR) / total, 0);
}

function checkPoolEligibility(
  pool: PlannerPoolCandidate,
  constraints: AllocationPolicyConstraints,
): AllocationPolicyViolation[] {
  const violations: AllocationPolicyViolation[] = [];
  const excludedPools = new Set(constraints.excludedPoolIds ?? []);
  const excludedAssets = new Set((constraints.excludedAssets ?? []).map((a) => a.toUpperCase()));
  const allowedTiers = constraints.allowedRiskTiers ? new Set(constraints.allowedRiskTiers) : undefined;

  if (excludedPools.has(pool.poolId)) {
    violations.push({
      code: 'POOL_EXCLUDED',
      poolId: pool.poolId,
      message: `Pool ${pool.poolId} is explicitly excluded by policy.`,
    });
  }
  if (excludedAssets.has(pool.assetCode.toUpperCase())) {
    violations.push({
      code: 'ASSET_EXCLUDED',
      poolId: pool.poolId,
      message: `Asset ${pool.assetCode.toUpperCase()} is explicitly excluded by policy.`,
    });
  }
  if (allowedTiers !== undefined && !allowedTiers.has(pool.riskTier)) {
    violations.push({
      code: 'RISK_TIER_DISALLOWED',
      poolId: pool.poolId,
      message: `Pool ${pool.poolId} risk tier ${pool.riskTier} is not permitted by policy.`,
    });
  }
  if (pool.lockupSeconds > constraints.maxLockupSeconds) {
    violations.push({
      code: 'LOCKUP_EXCEEDS_MAX',
      poolId: pool.poolId,
      message: `Pool ${pool.poolId} lockup (${pool.lockupSeconds}s) exceeds maxLockupSeconds (${constraints.maxLockupSeconds}s).`,
    });
  }
  if (pool.utilizationBps > constraints.maxPoolUtilizationBps) {
    violations.push({
      code: 'UTILIZATION_EXCEEDS_MAX',
      poolId: pool.poolId,
      message: `Pool ${pool.poolId} utilization (${pool.utilizationBps} bps) exceeds maxPoolUtilizationBps (${constraints.maxPoolUtilizationBps} bps).`,
    });
  }
  if (pool.reserveCoverageBps < constraints.minReserveCoverageBps) {
    violations.push({
      code: 'RESERVE_COVERAGE_BELOW_MIN',
      poolId: pool.poolId,
      message: `Pool ${pool.poolId} reserve coverage (${pool.reserveCoverageBps} bps) is below minReserveCoverageBps (${constraints.minReserveCoverageBps} bps).`,
    });
  }
  return violations;
}

export class LenderAllocationPlannerService {
  public evaluateAllocation(input: EvaluateAllocationInput): AllocationSimulationReport {
    if (input.execute === true) {
      throw new AllocationPlannerError(
        'EXECUTION_PROHIBITED_IN_SIMULATION',
        'Allocation planner operates strictly in simulation mode with no transaction signing or balance mutation.',
      );
    }
    if (input.totalCapitalStroops <= 0n) {
      throw new AllocationPlannerError(
        'INVALID_CAPITAL',
        'totalCapitalStroops must be a positive integer.',
      );
    }
    validateConstraints(input.constraints);

    const poolMap = new Map<string, PlannerPoolCandidate>();
    for (const pool of input.pools) {
      poolMap.set(pool.poolId, pool);
    }

    const violations: AllocationPolicyViolation[] = [];
    const allocationByPool = new Map<string, bigint>();
    const allocationByAsset = new Map<string, bigint>();

    for (const item of input.proposedAllocations) {
      if (item.amountStroops < 0n) {
        violations.push({
          code: 'NEGATIVE_ALLOCATION',
          poolId: item.poolId,
          message: `Allocation for pool ${item.poolId} cannot be negative.`,
        });
        continue;
      }
      if (item.amountStroops === 0n) continue;

      const pool = poolMap.get(item.poolId);
      if (!pool) {
        violations.push({
          code: 'UNKNOWN_POOL',
          poolId: item.poolId,
          message: `Pool ${item.poolId} is not present in the candidate pool set.`,
        });
        continue;
      }

      const prevPool = allocationByPool.get(pool.poolId) ?? 0n;
      allocationByPool.set(pool.poolId, prevPool + item.amountStroops);

      const assetKey = pool.assetCode.toUpperCase();
      const prevAsset = allocationByAsset.get(assetKey) ?? 0n;
      allocationByAsset.set(assetKey, prevAsset + item.amountStroops);
    }

    let totalAllocatedStroops = 0n;
    const maxSinglePoolStroops =
      (input.totalCapitalStroops * BigInt(input.constraints.maxSinglePoolShareBps)) / BPS_DENOMINATOR;
    const maxSingleAssetStroops =
      (input.totalCapitalStroops * BigInt(input.constraints.maxSingleAssetShareBps)) / BPS_DENOMINATOR;

    for (const [poolId, amount] of allocationByPool.entries()) {
      const pool = poolMap.get(poolId);
      if (!pool) continue;
      totalAllocatedStroops += amount;

      violations.push(...checkPoolEligibility(pool, input.constraints));

      if (amount > pool.availableCapacityStroops) {
        violations.push({
          code: 'POOL_CAPACITY_EXCEEDED',
          poolId,
          message: `Allocation (${amount.toString()}) exceeds pool ${poolId} available capacity (${pool.availableCapacityStroops.toString()}).`,
        });
      }

      if (amount > maxSinglePoolStroops) {
        violations.push({
          code: 'SINGLE_POOL_CONCENTRATION_EXCEEDED',
          poolId,
          message: `Pool ${poolId} allocation (${shareBps(amount, input.totalCapitalStroops)} bps) exceeds maxSinglePoolShareBps (${input.constraints.maxSinglePoolShareBps} bps).`,
        });
      }
    }

    for (const [asset, amount] of allocationByAsset.entries()) {
      if (amount > maxSingleAssetStroops) {
        violations.push({
          code: 'SINGLE_ASSET_CONCENTRATION_EXCEEDED',
          message: `Asset ${asset} allocation (${shareBps(amount, input.totalCapitalStroops)} bps) exceeds maxSingleAssetShareBps (${input.constraints.maxSingleAssetShareBps} bps).`,
        });
      }
    }

    if (totalAllocatedStroops > input.totalCapitalStroops) {
      violations.push({
        code: 'BUDGET_EXCEEDED',
        message: `Total allocated stroops (${totalAllocatedStroops.toString()}) exceeds totalCapitalStroops (${input.totalCapitalStroops.toString()}).`,
      });
    }

    const minLiquidBufferStroops =
      (input.totalCapitalStroops * BigInt(input.constraints.minLiquidReserveBps) + (BPS_DENOMINATOR - 1n)) /
      BPS_DENOMINATOR;
    const unallocatedLiquidBufferStroops =
      input.totalCapitalStroops >= totalAllocatedStroops
        ? input.totalCapitalStroops - totalAllocatedStroops
        : 0n;

    if (unallocatedLiquidBufferStroops < minLiquidBufferStroops) {
      violations.push({
        code: 'MIN_LIQUID_RESERVE_BREACHED',
        message: `Unallocated liquid buffer (${unallocatedLiquidBufferStroops.toString()}) is below required minLiquidReserveBps (${input.constraints.minLiquidReserveBps} bps / ${minLiquidBufferStroops.toString()} stroops).`,
      });
    }

    return this.buildReport(
      input.totalCapitalStroops,
      allocationByPool,
      poolMap,
      violations,
    );
  }

  public planAllocation(input: PlanAllocationInput): AllocationSimulationReport {
    if (input.execute === true) {
      throw new AllocationPlannerError(
        'EXECUTION_PROHIBITED_IN_SIMULATION',
        'Allocation planner operates strictly in simulation mode with no transaction signing or balance mutation.',
      );
    }
    if (input.totalCapitalStroops <= 0n) {
      throw new AllocationPlannerError(
        'INVALID_CAPITAL',
        'totalCapitalStroops must be a positive integer.',
      );
    }
    validateConstraints(input.constraints);

    const poolMap = new Map<string, PlannerPoolCandidate>();
    const eligiblePools: PlannerPoolCandidate[] = [];

    for (const pool of input.pools) {
      poolMap.set(pool.poolId, pool);
      if (pool.availableCapacityStroops > 0n && checkPoolEligibility(pool, input.constraints).length === 0) {
        eligiblePools.push(pool);
      }
    }

    if (eligiblePools.length === 0) {
      return this.buildReport(input.totalCapitalStroops, new Map(), poolMap, [
        {
          code: 'NO_ELIGIBLE_POOLS',
          message: 'No candidate pools satisfy the configured hard policy constraints.',
        },
      ]);
    }

    // Deterministic ordering: higher reserve coverage, lower utilization, higher net yield, then poolId
    eligiblePools.sort((a, b) => {
      if (b.reserveCoverageBps !== a.reserveCoverageBps) {
        return b.reserveCoverageBps - a.reserveCoverageBps;
      }
      if (a.utilizationBps !== b.utilizationBps) {
        return a.utilizationBps - b.utilizationBps;
      }
      if (b.projectedNetYieldBps !== a.projectedNetYieldBps) {
        return b.projectedNetYieldBps - a.projectedNetYieldBps;
      }
      return a.poolId.localeCompare(b.poolId);
    });

    const minLiquidBufferStroops =
      (input.totalCapitalStroops * BigInt(input.constraints.minLiquidReserveBps) + (BPS_DENOMINATOR - 1n)) /
      BPS_DENOMINATOR;
    let remainingDeployable =
      input.totalCapitalStroops > minLiquidBufferStroops
        ? input.totalCapitalStroops - minLiquidBufferStroops
        : 0n;

    const maxSinglePoolStroops =
      (input.totalCapitalStroops * BigInt(input.constraints.maxSinglePoolShareBps)) / BPS_DENOMINATOR;
    const maxSingleAssetStroops =
      (input.totalCapitalStroops * BigInt(input.constraints.maxSingleAssetShareBps)) / BPS_DENOMINATOR;

    const allocationByPool = new Map<string, bigint>();
    const assetUsed = new Map<string, bigint>();

    for (const pool of eligiblePools) {
      if (remainingDeployable <= 0n) break;

      const assetKey = pool.assetCode.toUpperCase();
      const usedForAsset = assetUsed.get(assetKey) ?? 0n;
      const assetHeadroom =
        maxSingleAssetStroops > usedForAsset ? maxSingleAssetStroops - usedForAsset : 0n;
      if (assetHeadroom <= 0n) continue;

      let desired = maxSinglePoolStroops;
      if (input.targetWeightsBps && input.targetWeightsBps[pool.poolId] !== undefined) {
        const weight = input.targetWeightsBps[pool.poolId] ?? 0;
        assertBpsInt(weight, `targetWeightsBps[${pool.poolId}]`);
        const weightedAmount = (input.totalCapitalStroops * BigInt(weight)) / BPS_DENOMINATOR;
        if (weightedAmount < desired) {
          desired = weightedAmount;
        }
      }

      let alloc = desired;
      if (pool.availableCapacityStroops < alloc) alloc = pool.availableCapacityStroops;
      if (assetHeadroom < alloc) alloc = assetHeadroom;
      if (remainingDeployable < alloc) alloc = remainingDeployable;

      if (alloc > 0n) {
        allocationByPool.set(pool.poolId, alloc);
        assetUsed.set(assetKey, usedForAsset + alloc);
        remainingDeployable -= alloc;
      }
    }

    return this.buildReport(input.totalCapitalStroops, allocationByPool, poolMap, []);
  }

  private buildReport(
    totalCapitalStroops: bigint,
    allocationByPool: Map<string, bigint>,
    poolMap: Map<string, PlannerPoolCandidate>,
    violations: AllocationPolicyViolation[],
  ): AllocationSimulationReport {
    const feasible = violations.length === 0;
    const slices: PlannedPoolSlice[] = [];
    let totalAllocatedStroops = 0n;
    let weightedYieldNumerator = 0n;
    let weightedFeeNumerator = 0n;
    let maxLockupSecondsInPlan = 0;

    if (feasible) {
      const sortedPoolIds = Array.from(allocationByPool.keys()).sort((a, b) => a.localeCompare(b));
      for (const poolId of sortedPoolIds) {
        const allocatedStroops = allocationByPool.get(poolId) ?? 0n;
        const pool = poolMap.get(poolId);
        if (!pool || allocatedStroops <= 0n) continue;

        totalAllocatedStroops += allocatedStroops;
        weightedYieldNumerator += allocatedStroops * BigInt(pool.projectedNetYieldBps);
        weightedFeeNumerator += allocatedStroops * BigInt(pool.totalFeeDragBps);
        if (pool.lockupSeconds > maxLockupSecondsInPlan) {
          maxLockupSecondsInPlan = pool.lockupSeconds;
        }

        slices.push({
          poolId: pool.poolId,
          assetCode: pool.assetCode.toUpperCase(),
          allocatedStroops,
          portfolioShareBps: shareBps(allocatedStroops, totalCapitalStroops),
          projectedNetYieldBps: pool.projectedNetYieldBps,
          lockupSeconds: pool.lockupSeconds,
        });
      }
    }

    const unallocatedLiquidBufferStroops = feasible
      ? totalCapitalStroops - totalAllocatedStroops
      : totalCapitalStroops;

    const weightedProjectedNetYieldBps =
      totalAllocatedStroops > 0n
        ? scaledIntegerToNumber(weightedYieldNumerator / totalAllocatedStroops, 0)
        : 0;
    const weightedFeeDragBps =
      totalAllocatedStroops > 0n
        ? scaledIntegerToNumber(weightedFeeNumerator / totalAllocatedStroops, 0)
        : 0;

    return {
      simulationMode: true,
      transactionSigned: false,
      balancesMutated: false,
      feasible,
      totalCapitalStroops,
      totalAllocatedStroops,
      unallocatedLiquidBufferStroops,
      unallocatedBufferBps: shareBps(unallocatedLiquidBufferStroops, totalCapitalStroops),
      weightedProjectedNetYieldBps,
      weightedFeeDragBps,
      maxLockupSecondsInPlan,
      slices,
      violations,
      assumptions: [
        'Simulation mode only: no transactions are signed, submitted, or queued and no ledger balances change.',
        'All capital amounts use exact integer stroops (BigInt) with deterministic floor rounding on exposure caps and ceil rounding on minimum liquid reserves.',
        'Infeasible allocations return zero committed slices alongside complete constraint violation details.',
      ],
    };
  }
}
