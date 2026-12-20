import { createHash } from 'node:crypto';
import { query } from '../db/connection.js';
import {
  LenderAllocationPlannerService,
  type AllocationPolicyConstraints,
  type AllocationPolicyViolation,
  type PlannerPoolCandidate,
  type ProposedPoolAllocation,
} from './lenderAllocationPlannerService.js';
import type { AssetRiskTier } from './lenderPoolComparisonService.js';

export class LenderMandateError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'LenderMandateError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export type MandateStatus = 'pending_approval' | 'active' | 'superseded' | 'rejected';

export interface LenderMandatePolicy {
  permittedAssets: string[];
  maxExposureStroops: string;
  minLiquidityStroops: string;
  maxSinglePoolShareBps: number;
  maxSingleAssetShareBps: number;
  minLiquidReserveBps: number;
  maxLockupSeconds: number;
  maxPoolUtilizationBps: number;
  minReserveCoverageBps: number;
  allowedRiskTiers: AssetRiskTier[];
}

export interface LenderMandateRecord {
  id: string;
  lenderAddress: string;
  version: number;
  status: MandateStatus;
  policy: LenderMandatePolicy;
  approvalDigest: string;
  proposedAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  rejectedAt: string | null;
}

export interface MandateValidationViolation {
  code:
    | AllocationPolicyViolation['code']
    | 'ASSET_NOT_PERMITTED'
    | 'MAX_EXPOSURE_EXCEEDED'
    | 'MIN_LIQUIDITY_STROOPS_BREACHED';
  message: string;
  poolId?: string;
}

export interface MandateAllocationValidationResult {
  valid: boolean;
  mandateVersion: number;
  totalCapitalStroops: string;
  totalAllocatedStroops: string;
  unallocatedLiquidBufferStroops: string;
  violations: MandateValidationViolation[];
  assumptions: string[];
}

export type MandateQueryFn = (
  text: string,
  values?: unknown[],
) => Promise<{ rows: Array<Record<string, unknown>> }>;

function computePolicyDigest(
  lenderAddress: string,
  version: number,
  policy: LenderMandatePolicy,
): string {
  const canonical = JSON.stringify({
    lenderAddress,
    version,
    permittedAssets: [...policy.permittedAssets].sort(),
    maxExposureStroops: policy.maxExposureStroops,
    minLiquidityStroops: policy.minLiquidityStroops,
    maxSinglePoolShareBps: policy.maxSinglePoolShareBps,
    maxSingleAssetShareBps: policy.maxSingleAssetShareBps,
    minLiquidReserveBps: policy.minLiquidReserveBps,
    maxLockupSeconds: policy.maxLockupSeconds,
    maxPoolUtilizationBps: policy.maxPoolUtilizationBps,
    minReserveCoverageBps: policy.minReserveCoverageBps,
    allowedRiskTiers: [...policy.allowedRiskTiers].sort(),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function mapRow(row: Record<string, unknown>): LenderMandateRecord {
  const rawPolicy =
    typeof row.policy_json === 'string' ? JSON.parse(row.policy_json) : row.policy_json;
  return {
    id: String(row.id),
    lenderAddress: String(row.lender_address),
    version: Number(row.version),
    status: String(row.status) as MandateStatus,
    policy: rawPolicy as LenderMandatePolicy,
    approvalDigest: String(row.approval_digest),
    proposedAt: new Date(String(row.proposed_at)).toISOString(),
    approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    rejectedAt: row.rejected_at ? new Date(String(row.rejected_at)).toISOString() : null,
  };
}

export class LenderMandateService {
  private readonly queryFn: MandateQueryFn;

  constructor(queryFn?: MandateQueryFn) {
    this.queryFn = queryFn ?? ((text, values = []) => query(text, values));
  }

  async getMandateState(lenderAddress: string): Promise<{
    active: LenderMandateRecord | null;
    pending: LenderMandateRecord | null;
    history: LenderMandateRecord[];
  }> {
    const result = await this.queryFn(
      `SELECT id, lender_address, version, status, policy_json, approval_digest,
              proposed_at, approved_at, approved_by, rejected_at
       FROM lender_mandates
       WHERE lender_address = $1
       ORDER BY version DESC
       LIMIT 25`,
      [lenderAddress],
    );
    const records = result.rows.map(mapRow);
    return {
      active: records.find((r) => r.status === 'active') ?? null,
      pending: records.find((r) => r.status === 'pending_approval') ?? null,
      history: records,
    };
  }

  async proposePolicyChange(params: {
    lenderAddress: string;
    policy: LenderMandatePolicy;
    expectedActiveVersion?: number;
  }): Promise<LenderMandateRecord> {
    const { lenderAddress, policy, expectedActiveVersion } = params;

    const current = await this.getMandateState(lenderAddress);
    const currentActiveVersion = current.active?.version ?? 0;

    if (expectedActiveVersion !== undefined && expectedActiveVersion !== currentActiveVersion) {
      throw new LenderMandateError(
        409,
        'STALE_POLICY_PROPOSAL',
        `Stale policy proposal: expected active version ${expectedActiveVersion}, current active version is ${currentActiveVersion}`,
      );
    }

    const latestVersion = current.history.reduce((max, r) => Math.max(max, r.version), 0);
    const nextVersion = latestVersion + 1;
    const approvalDigest = computePolicyDigest(lenderAddress, nextVersion, policy);

    // Reject any older pending proposal without touching the active mandate
    await this.queryFn(
      `UPDATE lender_mandates
       SET status = 'rejected', rejected_at = NOW()
       WHERE lender_address = $1 AND status = 'pending_approval'`,
      [lenderAddress],
    );

    const inserted = await this.queryFn(
      `INSERT INTO lender_mandates (
         lender_address, version, status, policy_json, approval_digest
       ) VALUES ($1, $2, 'pending_approval', $3::jsonb, $4)
       RETURNING id, lender_address, version, status, policy_json, approval_digest,
                 proposed_at, approved_at, approved_by, rejected_at`,
      [lenderAddress, nextVersion, JSON.stringify(policy), approvalDigest],
    );

    return mapRow(inserted.rows[0]!);
  }

  async approvePolicyChange(params: {
    lenderAddress: string;
    actorAddress: string;
    version: number;
    approved: boolean;
    approvalDigest: string;
  }): Promise<LenderMandateRecord> {
    const { lenderAddress, actorAddress, version, approved, approvalDigest } = params;

    if (lenderAddress !== actorAddress) {
      throw new LenderMandateError(
        403,
        'FORBIDDEN',
        'Only the mandate owner may approve policy changes',
      );
    }
    if (!approved) {
      throw new LenderMandateError(
        400,
        'APPROVAL_REQUIRED',
        'Explicit approval (approved: true) is required to activate a mandate',
      );
    }

    const pendingRes = await this.queryFn(
      `SELECT id, lender_address, version, status, policy_json, approval_digest,
              proposed_at, approved_at, approved_by, rejected_at
       FROM lender_mandates
       WHERE lender_address = $1 AND version = $2`,
      [lenderAddress, version],
    );

    if (pendingRes.rows.length === 0) {
      throw new LenderMandateError(
        404,
        'MANDATE_NOT_FOUND',
        `Mandate version ${version} not found for ${lenderAddress}`,
      );
    }

    const pending = mapRow(pendingRes.rows[0]!);
    if (pending.status !== 'pending_approval') {
      throw new LenderMandateError(
        409,
        'INVALID_MANDATE_STATE',
        `Mandate version ${version} is in state "${pending.status}" and cannot be approved`,
      );
    }

    if (pending.approvalDigest !== approvalDigest) {
      throw new LenderMandateError(
        409,
        'APPROVAL_DIGEST_MISMATCH',
        'Approval digest does not match the pending mandate policy',
      );
    }

    await this.queryFn(
      `UPDATE lender_mandates
       SET status = 'superseded'
       WHERE lender_address = $1 AND status = 'active'`,
      [lenderAddress],
    );

    const activatedRes = await this.queryFn(
      `UPDATE lender_mandates
       SET status = 'active', approved_at = NOW(), approved_by = $3
       WHERE lender_address = $1 AND version = $2 AND status = 'pending_approval'
       RETURNING id, lender_address, version, status, policy_json, approval_digest,
                 proposed_at, approved_at, approved_by, rejected_at`,
      [lenderAddress, version, actorAddress],
    );

    if (activatedRes.rows.length === 0) {
      throw new LenderMandateError(
        409,
        'CONCURRENT_MODIFICATION',
        `Mandate version ${version} was modified concurrently`,
      );
    }

    return mapRow(activatedRes.rows[0]!);
  }

  async validateProposedAllocation(params: {
    lenderAddress: string;
    totalCapitalStroops: bigint;
    pools: Array<{
      poolId: string;
      assetCode: string;
      riskTier: AssetRiskTier;
      availableCapacityStroops: bigint;
      utilizationBps: number;
      reserveCoverageBps: number;
      lockupSeconds: number;
      projectedNetYieldBps: number;
      totalFeeDragBps: number;
    }>;
    proposedAllocations: Array<{
      poolId: string;
      amountStroops: bigint;
    }>;
  }): Promise<MandateAllocationValidationResult> {
    const state = await this.getMandateState(params.lenderAddress);
    if (!state.active) {
      throw new LenderMandateError(
        400,
        'NO_ACTIVE_MANDATE',
        'No active investment mandate found; propose and approve a mandate before validating allocations',
      );
    }

    const policy = state.active.policy;
    const permittedSet = new Set(policy.permittedAssets.map((a) => a.toUpperCase()));
    const poolMap = new Map(params.pools.map((p) => [p.poolId, p]));

    const constraints: AllocationPolicyConstraints = {
      maxSinglePoolShareBps: policy.maxSinglePoolShareBps,
      maxSingleAssetShareBps: policy.maxSingleAssetShareBps,
      minLiquidReserveBps: policy.minLiquidReserveBps,
      maxLockupSeconds: policy.maxLockupSeconds,
      maxPoolUtilizationBps: policy.maxPoolUtilizationBps,
      minReserveCoverageBps: policy.minReserveCoverageBps,
      allowedRiskTiers: policy.allowedRiskTiers,
    };

    const plannerPools: PlannerPoolCandidate[] = params.pools;
    const proposed: ProposedPoolAllocation[] = params.proposedAllocations;

    const planner = new LenderAllocationPlannerService();
    const report = planner.evaluateAllocation({
      totalCapitalStroops: params.totalCapitalStroops,
      pools: plannerPools,
      proposedAllocations: proposed,
      constraints,
      execute: false,
    });

    const violations: MandateValidationViolation[] = [...report.violations];

    for (const slice of proposed) {
      if (slice.amountStroops <= 0n) continue;
      const pool = poolMap.get(slice.poolId);
      if (pool && !permittedSet.has(pool.assetCode.toUpperCase())) {
        violations.push({
          code: 'ASSET_NOT_PERMITTED',
          poolId: pool.poolId,
          message: `Asset ${pool.assetCode.toUpperCase()} is not in permittedAssets (${policy.permittedAssets.join(', ')}).`,
        });
      }
    }

    const proposedTotalAllocated = proposed.reduce(
      (sum, slice) => sum + (slice.amountStroops > 0n ? slice.amountStroops : 0n),
      0n,
    );
    const proposedUnallocated =
      params.totalCapitalStroops > proposedTotalAllocated
        ? params.totalCapitalStroops - proposedTotalAllocated
        : 0n;

    const maxExposure = BigInt(policy.maxExposureStroops);
    if (proposedTotalAllocated > maxExposure) {
      violations.push({
        code: 'MAX_EXPOSURE_EXCEEDED',
        message: `Total allocated exposure (${proposedTotalAllocated.toString()} stroops) exceeds mandate maxExposureStroops (${maxExposure.toString()}).`,
      });
    }

    const minLiquidity = BigInt(policy.minLiquidityStroops);
    if (proposedUnallocated < minLiquidity) {
      violations.push({
        code: 'MIN_LIQUIDITY_STROOPS_BREACHED',
        message: `Unallocated liquid buffer (${proposedUnallocated.toString()} stroops) is below mandate minLiquidityStroops (${minLiquidity.toString()}).`,
      });
    }

    return {
      valid: violations.length === 0,
      mandateVersion: state.active.version,
      totalCapitalStroops: params.totalCapitalStroops.toString(),
      totalAllocatedStroops: report.totalAllocatedStroops.toString(),
      unallocatedLiquidBufferStroops: report.unallocatedLiquidBufferStroops.toString(),
      violations,
      assumptions: [
        ...report.assumptions,
        `Validated against active mandate version ${state.active.version} (digest ${state.active.approvalDigest.slice(0, 12)}...).`,
      ],
    };
  }
}

export const lenderMandateService = new LenderMandateService();
