import {
  LenderRecurringPreviewService,
  RecurringPreviewError,
} from '../services/lenderRecurringPreviewService.js';
import {
  LenderPoolComparisonService,
  PoolComparisonError,
  type PoolComparisonSnapshot,
} from '../services/lenderPoolComparisonService.js';
import {
  LenderAdvisorSharingService,
  AdvisorSharingError,
  type RawLenderPortfolioSource,
} from '../services/lenderAdvisorSharingService.js';
import {
  LenderAllocationPlannerService,
  AllocationPlannerError,
  type PlannerPoolCandidate,
  type AllocationPolicyConstraints,
} from '../services/lenderAllocationPlannerService.js';

describe('LenderRecurringPreviewService (#686)', () => {
  const nowIso = '2026-12-01T12:00:00.000Z';

  it('creates schedule with autoSign=false, previews due cycle without mutating balance, and requires fresh per-cycle wallet signatures', () => {
    const svc = new LenderRecurringPreviewService();
    const schedule = svc.createSchedule(
      {
        lenderId: 'lender-1',
        poolId: 'pool-usdc-core',
        assetCode: 'usdc',
        amountStroops: 1_000_000_000n,
        cadence: 'WEEKLY',
        startAtIso: '2026-12-02T00:00:00.000Z',
        maxCumulativeStroops: 3_000_000_000n,
        idempotencyKey: 'sched-key-1',
      },
      nowIso,
    );

    expect(schedule.autoSign).toBe(false);
    expect(schedule.requiresExplicitWalletSignature).toBe(true);
    expect(schedule.assetCode).toBe('USDC');

    // Idempotent retry returns the identical schedule
    const retried = svc.createSchedule(
      {
        lenderId: 'lender-1',
        poolId: 'pool-usdc-core',
        assetCode: 'usdc',
        amountStroops: 1_000_000_000n,
        cadence: 'WEEKLY',
        startAtIso: '2026-12-02T00:00:00.000Z',
        idempotencyKey: 'sched-key-1',
      },
      nowIso,
    );
    expect(retried.scheduleId).toBe(schedule.scheduleId);

    const preview = svc.generateDueTimePreview({
      scheduleId: schedule.scheduleId,
      lenderId: 'lender-1',
      availableBalanceStroops: 5_000_000_000n,
      poolCapRemainingStroops: 10_000_000_000n,
      nowIso: '2026-12-02T00:00:00.000Z',
    });

    expect(preview.autoSign).toBe(false);
    expect(preview.balanceMutated).toBe(false);
    expect(preview.executable).toBe(true);
    expect(preview.blockingReasons).toEqual([]);

    const cycle1 = svc.authorizeAndRecordCycle({
      scheduleId: schedule.scheduleId,
      lenderId: 'lender-1',
      previewId: preview.previewId,
      authorizationNonce: preview.authorizationNonce,
      walletSignatureRef: 'sig-tx-cycle-1',
      nowIso: '2026-12-02T00:05:00.000Z',
    });
    expect(cycle1.status).toBe('EXECUTED');
    expect(cycle1.amountStroops).toBe(1_000_000_000n);

    // Replaying nonce or reusing prior wallet signature on cycle 2 must fail
    const preview2 = svc.generateDueTimePreview({
      scheduleId: schedule.scheduleId,
      lenderId: 'lender-1',
      availableBalanceStroops: 5_000_000_000n,
      poolCapRemainingStroops: 10_000_000_000n,
      nowIso: '2026-12-09T00:00:00.000Z',
    });

    expect(() =>
      svc.authorizeAndRecordCycle({
        scheduleId: schedule.scheduleId,
        lenderId: 'lender-1',
        previewId: preview2.previewId,
        authorizationNonce: preview2.authorizationNonce,
        walletSignatureRef: 'sig-tx-cycle-1',
        nowIso: '2026-12-09T00:01:00.000Z',
      }),
    ).toThrow(RecurringPreviewError);
  });

  it('rejects autoSign=true and exposes skipped and failed cycles cleanly', () => {
    const svc = new LenderRecurringPreviewService();
    expect(() =>
      svc.createSchedule(
        {
          lenderId: 'lender-1',
          poolId: 'pool-usdc-core',
          assetCode: 'USDC',
          amountStroops: 500_000_000n,
          cadence: 'MONTHLY',
          startAtIso: '2026-12-02T00:00:00.000Z',
          autoSign: true,
        },
        nowIso,
      ),
    ).toThrow('prohibited');

    const schedule = svc.createSchedule(
      {
        lenderId: 'lender-1',
        poolId: 'pool-usdc-core',
        assetCode: 'USDC',
        amountStroops: 500_000_000n,
        cadence: 'WEEKLY',
        startAtIso: '2026-12-02T00:00:00.000Z',
      },
      nowIso,
    );

    const blockedPreview = svc.generateDueTimePreview({
      scheduleId: schedule.scheduleId,
      lenderId: 'lender-1',
      availableBalanceStroops: 100_000_000n,
      poolCapRemainingStroops: 1_000_000_000n,
      nowIso: '2026-12-02T00:00:00.000Z',
    });
    expect(blockedPreview.executable).toBe(false);
    expect(blockedPreview.blockingReasons).toContain('INSUFFICIENT_BALANCE');

    svc.recordSkippedOrFailedCycle({
      scheduleId: schedule.scheduleId,
      lenderId: 'lender-1',
      cycleNumber: 1,
      dueAtIso: '2026-12-02T00:00:00.000Z',
      status: 'SKIPPED',
      reason: 'INSUFFICIENT_BALANCE',
      detail: 'Wallet balance below recurring installment.',
      occurredAtIso: '2026-12-02T00:01:00.000Z',
      previewId: blockedPreview.previewId,
    });

    svc.recordSkippedOrFailedCycle({
      scheduleId: schedule.scheduleId,
      lenderId: 'lender-1',
      cycleNumber: 2,
      dueAtIso: '2026-12-09T00:00:00.000Z',
      status: 'FAILED',
      reason: 'RPC_UNAVAILABLE',
      detail: 'Soroban RPC timed out during submission.',
      occurredAtIso: '2026-12-09T00:02:00.000Z',
    });

    const summary = svc.getCycleSummary(schedule.scheduleId, 'lender-1');
    expect(summary.skippedCount).toBe(1);
    expect(summary.failedCount).toBe(1);
    expect(summary.executedCount).toBe(0);
    expect(summary.cumulativeExecutedStroops).toBe(0n);

    // Cross-lender access must be rejected
    expect(() => svc.getSchedule(schedule.scheduleId, 'lender-2')).toThrow(RecurringPreviewError);
  });
});

describe('LenderPoolComparisonService (#690)', () => {
  const asOfIso = '2026-12-10T12:00:00.000Z';

  const makePools = (): PoolComparisonSnapshot[] => [
    {
      poolId: 'pool-safe',
      poolName: 'Conservative USDC Pool',
      snapshotAtIso: '2026-12-10T11:50:00.000Z',
      asset: { code: 'USDC', issuerTier: 'TIER_1_STABLE', riskTier: 'CONSERVATIVE' },
      utilization: { totalSuppliedStroops: 10_000_000_000n, totalBorrowedStroops: 6_500_000_000n },
      reservePolicy: {
        reserveFactorBps: 1_500,
        reserveBackstopStroops: 1_200_000_000n,
        targetReserveCoverageBps: 1_000,
      },
      historicalPerformance: {
        realizedNetYieldBps30d: 640,
        realizedNetYieldBps90d: 620,
        defaultLossBps90d: 10,
        sampleDays: 120,
      },
      liquidityRestrictions: {
        lockupSeconds: 0,
        withdrawalCooldownSeconds: 86_400,
        withdrawalQueueDepthBps: 200,
        instantWithdrawalCapBps: 5_000,
      },
      feeBasis: { managementFeeBps: 50, performanceFeeBps: 500, withdrawalFeeBps: 10 },
      projectedGrossYieldBps: 720,
    },
    {
      poolId: 'pool-high-yield-risky',
      poolName: 'High Yield Aggressive Pool',
      snapshotAtIso: '2026-12-10T11:55:00.000Z',
      asset: { code: 'EURC', issuerTier: 'TIER_2_STABLE', riskTier: 'ELEVATED' },
      utilization: { totalSuppliedStroops: 10_000_000_000n, totalBorrowedStroops: 9_200_000_000n },
      reservePolicy: {
        reserveFactorBps: 500,
        reserveBackstopStroops: 300_000_000n,
        targetReserveCoverageBps: 1_000,
      },
      historicalPerformance: {
        realizedNetYieldBps30d: 900,
        realizedNetYieldBps90d: 850,
        defaultLossBps90d: 350,
        sampleDays: 20,
      },
      liquidityRestrictions: {
        lockupSeconds: 30 * 86_400,
        withdrawalCooldownSeconds: 7 * 86_400,
        withdrawalQueueDepthBps: 2_500,
        instantWithdrawalCapBps: 500,
      },
      feeBasis: { managementFeeBps: 200, performanceFeeBps: 2_000, withdrawalFeeBps: 100 },
      projectedGrossYieldBps: 1_800,
    },
  ];

  it('ranks pools across risk, liquidity, cost, and historical reliability instead of projected yield alone', () => {
    const svc = new LenderPoolComparisonService();
    const result = svc.comparePools({ pools: makePools(), asOfIso });

    expect(result.rows).toHaveLength(2);
    const top = result.rows[0];
    const bottom = result.rows[1];
    expect(top?.poolId).toBe('pool-safe');
    expect(bottom?.poolId).toBe('pool-high-yield-risky');
    expect(bottom?.warnings).toContain('HIGH_UTILIZATION_STRESS');
    expect(bottom?.warnings).toContain('BELOW_TARGET_RESERVE_COVERAGE');
    expect(bottom?.warnings).toContain('LIMITED_HISTORICAL_SAMPLE');
  });

  it('rejects projected-yield-only ranking and stale pool snapshots', () => {
    const svc = new LenderPoolComparisonService();
    expect(() =>
      svc.comparePools({
        pools: makePools(),
        asOfIso,
        sortMode: 'PROJECTED_YIELD_ONLY',
      }),
    ).toThrow(PoolComparisonError);

    expect(() =>
      svc.comparePools({
        pools: makePools(),
        asOfIso,
        weights: {
          riskWeightBps: 1_000,
          liquidityWeightBps: 1_000,
          costWeightBps: 1_000,
          historicalWeightBps: 1_000,
          projectedYieldWeightBps: 6_000,
        },
      }),
    ).toThrow(PoolComparisonError);

    expect(() =>
      svc.comparePools({
        pools: makePools(),
        asOfIso: '2026-12-10T15:00:00.000Z',
        maxSnapshotAgeSeconds: 300,
      }),
    ).toThrow(PoolComparisonError);
  });
});

describe('LenderAdvisorSharingService (#691)', () => {
  const nowIso = '2026-12-10T12:00:00.000Z';

  const sourcePortfolio: RawLenderPortfolioSource = {
    lenderId: 'lender-1',
    asOfIso: nowIso,
    walletPublicKey: 'GSECRETWALLETKEYEXAMPLE',
    signingSessionToken: 'sess_super_secret',
    apiKeySecret: 'ak_live_secret',
    lenderEmail: 'lender@example.com',
    positions: [
      {
        poolId: 'pool-a',
        assetCode: 'USDC',
        principalStroops: 5_000_000_000n,
        accruedYieldStroops: 120_000_000n,
        unrealizedFeeStroops: 10_000_000n,
        riskTier: 'CONSERVATIVE',
        borrowerIds: ['bor-1', 'bor-2'],
        borrowerNames: ['Alice Borrower'],
        borrowerEmails: ['alice@example.com'],
      },
      {
        poolId: 'pool-b',
        assetCode: 'EURC',
        principalStroops: 3_000_000_000n,
        accruedYieldStroops: 80_000_000n,
        unrealizedFeeStroops: 5_000_000n,
        riskTier: 'BALANCED',
        borrowerIds: ['bor-9'],
      },
    ],
  };

  it('creates scoped read-only advisor links, redacts PII and credentials, blocks writes, and honors expiry/revocation', () => {
    const svc = new LenderAdvisorSharingService();

    // Reject signing/write capability at creation time
    expect(() =>
      svc.createShareGrant({
        lenderId: 'lender-1',
        advisorLabel: 'CPA Review',
        scopes: ['READ_PORTFOLIO_SUMMARY', 'SIGN'],
        ttlSeconds: 3600,
        nowIso,
      }),
    ).toThrow(AdvisorSharingError);

    const issued = svc.createShareGrant({
      lenderId: 'lender-1',
      advisorLabel: 'Tax Advisor',
      scopes: ['READ_PORTFOLIO_SUMMARY', 'READ_POOL_POSITIONS'],
      allowedPoolIds: ['pool-a'],
      ttlSeconds: 3600,
      maxViews: 2,
      nowIso,
    });

    expect(issued.grant.readOnly).toBe(true);
    expect(issued.grant.signingEnabled).toBe(false);

    const view = svc.resolveSharedPortfolio(
      issued.shareToken,
      sourcePortfolio,
      '2026-12-10T12:10:00.000Z',
    );
    expect(view.positionCount).toBe(1);
    expect(view.totalPrincipalStroops).toBe(5_000_000_000n);
    expect(view.positions?.[0]?.poolId).toBe('pool-a');
    expect(view.positions?.[0]?.netValueStroops).toBe(5_110_000_000n);

    // Ensure zero leakage of credentials or borrower PII in serialized view
    const serialized = JSON.stringify(view, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    expect(serialized).not.toContain('GSECRETWALLETKEYEXAMPLE');
    expect(serialized).not.toContain('sess_super_secret');
    expect(serialized).not.toContain('ak_live_secret');
    expect(serialized).not.toContain('Alice Borrower');
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('pool-b');

    // Non-read action on read-only link is blocked and audited
    expect(() =>
      svc.resolveSharedPortfolio(
        issued.shareToken,
        sourcePortfolio,
        '2026-12-10T12:11:00.000Z',
        'WITHDRAW',
      ),
    ).toThrow(AdvisorSharingError);

    // Non-owner cannot revoke
    expect(() =>
      svc.revokeShareGrant(issued.grant.grantId, 'other-lender', '2026-12-10T12:12:00.000Z'),
    ).toThrow(AdvisorSharingError);

    // Owner revokes -> subsequent reads fail immediately
    svc.revokeShareGrant(issued.grant.grantId, 'lender-1', '2026-12-10T12:15:00.000Z');
    expect(svc.getGrantStatus(issued.grant.grantId, '2026-12-10T12:16:00.000Z')).toBe('REVOKED');
    expect(() =>
      svc.resolveSharedPortfolio(issued.shareToken, sourcePortfolio, '2026-12-10T12:16:00.000Z'),
    ).toThrow(AdvisorSharingError);

    const audit = svc.listAuditTrail(issued.grant.grantId, 'lender-1');
    expect(audit.some((e) => e.eventType === 'WRITE_BLOCKED')).toBe(true);
    expect(audit.some((e) => e.eventType === 'REVOKED')).toBe(true);
  });
});

describe('LenderAllocationPlannerService (#694)', () => {
  const candidates: PlannerPoolCandidate[] = [
    {
      poolId: 'pool-usdc-1',
      assetCode: 'USDC',
      riskTier: 'CONSERVATIVE',
      availableCapacityStroops: 8_000_000_000n,
      utilizationBps: 6_000,
      reserveCoverageBps: 1_500,
      lockupSeconds: 0,
      projectedNetYieldBps: 650,
      totalFeeDragBps: 60,
    },
    {
      poolId: 'pool-eurc-1',
      assetCode: 'EURC',
      riskTier: 'BALANCED',
      availableCapacityStroops: 6_000_000_000n,
      utilizationBps: 7_000,
      reserveCoverageBps: 1_200,
      lockupSeconds: 7 * 86_400,
      projectedNetYieldBps: 780,
      totalFeeDragBps: 80,
    },
    {
      poolId: 'pool-locked-high-risk',
      assetCode: 'XLM',
      riskTier: 'ELEVATED',
      availableCapacityStroops: 20_000_000_000n,
      utilizationBps: 9_300,
      reserveCoverageBps: 400,
      lockupSeconds: 90 * 86_400,
      projectedNetYieldBps: 1_400,
      totalFeeDragBps: 250,
    },
  ];

  const constraints: AllocationPolicyConstraints = {
    maxSinglePoolShareBps: 4_000,
    maxSingleAssetShareBps: 5_000,
    minLiquidReserveBps: 2_000,
    maxLockupSeconds: 14 * 86_400,
    maxPoolUtilizationBps: 8_000,
    minReserveCoverageBps: 1_000,
    allowedRiskTiers: ['CONSERVATIVE', 'BALANCED'],
  };

  it('plans feasible integer-stroop allocations respecting hard concentration and liquidity constraints in pure simulation mode', () => {
    const svc = new LenderAllocationPlannerService();
    const report = svc.planAllocation({
      totalCapitalStroops: 10_000_000_000n,
      pools: candidates,
      constraints,
    });

    expect(report.simulationMode).toBe(true);
    expect(report.transactionSigned).toBe(false);
    expect(report.balancesMutated).toBe(false);
    expect(report.feasible).toBe(true);
    expect(report.totalAllocatedStroops + report.unallocatedLiquidBufferStroops).toBe(10_000_000_000n);
    expect(report.unallocatedBufferBps).toBeGreaterThanOrEqual(2_000);
    expect(report.slices.every((s) => s.portfolioShareBps <= 4_000)).toBe(true);
    expect(report.slices.some((s) => s.poolId === 'pool-locked-high-risk')).toBe(false);
  });

  it('rejects execution requests and returns zero slices when hard policy constraints are breached', () => {
    const svc = new LenderAllocationPlannerService();

    expect(() =>
      svc.planAllocation({
        totalCapitalStroops: 10_000_000_000n,
        pools: candidates,
        constraints,
        execute: true,
      }),
    ).toThrow(AllocationPlannerError);

    const evaluated = svc.evaluateAllocation({
      totalCapitalStroops: 10_000_000_000n,
      pools: candidates,
      constraints,
      proposedAllocations: [
        { poolId: 'pool-usdc-1', amountStroops: 6_000_000_000n },
        { poolId: 'pool-locked-high-risk', amountStroops: 3_000_000_000n },
      ],
    });

    expect(evaluated.feasible).toBe(false);
    expect(evaluated.slices).toEqual([]);
    expect(evaluated.totalAllocatedStroops).toBe(0n);
    expect(evaluated.unallocatedLiquidBufferStroops).toBe(10_000_000_000n);
    const codes = evaluated.violations.map((v) => v.code);
    expect(codes).toContain('SINGLE_POOL_CONCENTRATION_EXCEEDED');
    expect(codes).toContain('MIN_LIQUID_RESERVE_BREACHED');
    expect(codes).toContain('LOCKUP_EXCEEDS_MAX');
    expect(codes).toContain('RISK_TIER_DISALLOWED');
  });
});
