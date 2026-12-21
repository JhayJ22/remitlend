import { jest } from '@jest/globals';
import {
  LenderMandateService,
  type LenderMandatePolicy,
  type MandateQueryFn,
} from '../services/lenderMandateService.js';

const LENDER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const OTHER_USER = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

const basePolicy: LenderMandatePolicy = {
  permittedAssets: ['USDC', 'XLM'],
  maxExposureStroops: '10000000000',
  minLiquidityStroops: '2000000000',
  maxSinglePoolShareBps: 6000,
  maxSingleAssetShareBps: 7000,
  minLiquidReserveBps: 1500,
  maxLockupSeconds: 90 * 86400,
  maxPoolUtilizationBps: 8500,
  minReserveCoverageBps: 1000,
  allowedRiskTiers: ['low', 'medium'],
};

function createInMemoryMandateDb() {
  interface Row {
    id: number;
    lender_address: string;
    version: number;
    status: string;
    policy_json: LenderMandatePolicy;
    approval_digest: string;
    proposed_at: string;
    approved_at: string | null;
    approved_by: string | null;
    rejected_at: string | null;
  }

  const rows: Row[] = [];
  let nextId = 1;

  const queryFn: MandateQueryFn = async (text: string, values: unknown[] = []) => {
    if (text.includes('FROM lender_mandates') && text.includes('ORDER BY version DESC')) {
      const addr = String(values[0]);
      return {
        rows: rows
          .filter((r) => r.lender_address === addr)
          .sort((a, b) => b.version - a.version)
          .map((r) => ({ ...r })),
      };
    }

    if (text.includes("SET status = 'rejected'")) {
      const addr = String(values[0]);
      const now = new Date().toISOString();
      for (const r of rows) {
        if (r.lender_address === addr && r.status === 'pending_approval') {
          r.status = 'rejected';
          r.rejected_at = now;
        }
      }
      return { rows: [] };
    }

    if (text.includes('INSERT INTO lender_mandates')) {
      const [addr, version, policyJson, digest] = values as [string, number, string, string];
      const row: Row = {
        id: nextId++,
        lender_address: addr,
        version,
        status: 'pending_approval',
        policy_json: JSON.parse(policyJson),
        approval_digest: digest,
        proposed_at: new Date().toISOString(),
        approved_at: null,
        approved_by: null,
        rejected_at: null,
      };
      rows.push(row);
      return { rows: [{ ...row }] };
    }

    if (text.includes('WHERE lender_address = $1 AND version = $2') && text.includes('SELECT')) {
      const [addr, version] = values as [string, number];
      const found = rows.filter((r) => r.lender_address === addr && r.version === version);
      return { rows: found.map((r) => ({ ...r })) };
    }

    if (text.includes("SET status = 'superseded'")) {
      const addr = String(values[0]);
      for (const r of rows) {
        if (r.lender_address === addr && r.status === 'active') {
          r.status = 'superseded';
        }
      }
      return { rows: [] };
    }

    if (text.includes("SET status = 'active'")) {
      const [addr, version, actor] = values as [string, number, string];
      const target = rows.find(
        (r) =>
          r.lender_address === addr && r.version === version && r.status === 'pending_approval',
      );
      if (!target) return { rows: [] };
      target.status = 'active';
      target.approved_at = new Date().toISOString();
      target.approved_by = actor;
      return { rows: [{ ...target }] };
    }

    throw new Error(`Unexpected SQL: ${text}`);
  };

  return { queryFn, rows };
}

describe('LenderMandateService (#683)', () => {
  it('requires explicit approval before a proposed policy becomes active', async () => {
    const db = createInMemoryMandateDb();
    const service = new LenderMandateService(db.queryFn);

    const pending = await service.proposePolicyChange({
      lenderAddress: LENDER,
      policy: basePolicy,
      expectedActiveVersion: 0,
    });
    expect(pending.status).toBe('pending_approval');
    expect(pending.version).toBe(1);

    let state = await service.getMandateState(LENDER);
    expect(state.active).toBeNull();
    expect(state.pending?.version).toBe(1);

    const activated = await service.approvePolicyChange({
      lenderAddress: LENDER,
      actorAddress: LENDER,
      version: 1,
      approved: true,
      approvalDigest: pending.approvalDigest,
    });
    expect(activated.status).toBe('active');
    expect(activated.approvedBy).toBe(LENDER);

    state = await service.getMandateState(LENDER);
    expect(state.active?.version).toBe(1);
    expect(state.pending).toBeNull();
  });

  it('rejects stale proposals, unauthorized approvals, and mismatched digests without mutating active policy', async () => {
    const db = createInMemoryMandateDb();
    const service = new LenderMandateService(db.queryFn);

    const v1 = await service.proposePolicyChange({ lenderAddress: LENDER, policy: basePolicy });
    await service.approvePolicyChange({
      lenderAddress: LENDER,
      actorAddress: LENDER,
      version: 1,
      approved: true,
      approvalDigest: v1.approvalDigest,
    });

    // Stale expectedActiveVersion
    await expect(
      service.proposePolicyChange({
        lenderAddress: LENDER,
        policy: basePolicy,
        expectedActiveVersion: 0,
      }),
    ).rejects.toThrow(/Stale policy proposal/);

    const v2 = await service.proposePolicyChange({
      lenderAddress: LENDER,
      policy: { ...basePolicy, permittedAssets: ['USDC'] },
      expectedActiveVersion: 1,
    });

    // Unauthorized actor
    await expect(
      service.approvePolicyChange({
        lenderAddress: LENDER,
        actorAddress: OTHER_USER,
        version: 2,
        approved: true,
        approvalDigest: v2.approvalDigest,
      }),
    ).rejects.toThrow(/Only the mandate owner/);

    // Wrong digest
    await expect(
      service.approvePolicyChange({
        lenderAddress: LENDER,
        actorAddress: LENDER,
        version: 2,
        approved: true,
        approvalDigest: '0'.repeat(64),
      }),
    ).rejects.toThrow(/Approval digest does not match/);

    // Active mandate must remain v1
    const state = await service.getMandateState(LENDER);
    expect(state.active?.version).toBe(1);
    expect(state.pending?.version).toBe(2);
  });

  it('validates proposed allocations against active mandate and catches asset, exposure, liquidity, and risk violations', async () => {
    const db = createInMemoryMandateDb();
    const service = new LenderMandateService(db.queryFn);

    // Fails when no active mandate exists
    await expect(
      service.validateProposedAllocation({
        lenderAddress: LENDER,
        totalCapitalStroops: 10_000_000_000n,
        pools: [],
        proposedAllocations: [],
      }),
    ).rejects.toThrow(/No active investment mandate/);

    const v1 = await service.proposePolicyChange({ lenderAddress: LENDER, policy: basePolicy });
    await service.approvePolicyChange({
      lenderAddress: LENDER,
      actorAddress: LENDER,
      version: 1,
      approved: true,
      approvalDigest: v1.approvalDigest,
    });

    const pools = [
      {
        poolId: 'pool-usdc',
        assetCode: 'USDC',
        riskTier: 'low' as const,
        availableCapacityStroops: 20_000_000_000n,
        utilizationBps: 5000,
        reserveCoverageBps: 2000,
        lockupSeconds: 30 * 86400,
        projectedNetYieldBps: 800,
        totalFeeDragBps: 50,
      },
      {
        poolId: 'pool-xlm',
        assetCode: 'XLM',
        riskTier: 'medium' as const,
        availableCapacityStroops: 20_000_000_000n,
        utilizationBps: 6000,
        reserveCoverageBps: 2000,
        lockupSeconds: 30 * 86400,
        projectedNetYieldBps: 900,
        totalFeeDragBps: 50,
      },
      {
        poolId: 'pool-eurc-high',
        assetCode: 'EURC',
        riskTier: 'high' as const,
        availableCapacityStroops: 20_000_000_000n,
        utilizationBps: 6000,
        reserveCoverageBps: 2000,
        lockupSeconds: 30 * 86400,
        projectedNetYieldBps: 1400,
        totalFeeDragBps: 50,
      },
    ];

    // Valid allocation: 4B USDC + 4B XLM = 8B allocated, 2B liquid reserve
    const validResult = await service.validateProposedAllocation({
      lenderAddress: LENDER,
      totalCapitalStroops: 10_000_000_000n,
      pools,
      proposedAllocations: [
        { poolId: 'pool-usdc', amountStroops: 4_000_000_000n },
        { poolId: 'pool-xlm', amountStroops: 4_000_000_000n },
      ],
    });
    expect(validResult.valid).toBe(true);
    expect(validResult.violations).toHaveLength(0);

    // Violating allocation: EURC not permitted, high risk tier disallowed, min liquidity breached
    const invalidResult = await service.validateProposedAllocation({
      lenderAddress: LENDER,
      totalCapitalStroops: 10_000_000_000n,
      pools,
      proposedAllocations: [
        { poolId: 'pool-usdc', amountStroops: 5_000_000_000n },
        { poolId: 'pool-eurc-high', amountStroops: 4_500_000_000n },
      ],
    });
    expect(invalidResult.valid).toBe(false);
    const codes = invalidResult.violations.map((v) => v.code);
    expect(codes).toContain('ASSET_NOT_PERMITTED');
    expect(codes).toContain('RISK_TIER_DISALLOWED');
    expect(codes).toContain('MIN_LIQUIDITY_STROOPS_BREACHED');
  });

  it('propagates database dependency failures cleanly', async () => {
    const failingQuery = jest
      .fn<MandateQueryFn>()
      .mockRejectedValue(new Error('DB connection lost'));
    const service = new LenderMandateService(failingQuery);
    await expect(service.getMandateState(LENDER)).rejects.toThrow('DB connection lost');
  });
});
