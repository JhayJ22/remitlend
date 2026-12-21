import {
  LenderLiquidityForecastError,
  buildLiquidityForecast,
  clearLiquidityForecastStoreForTests,
  compareForecastToRedemptionOutcome,
} from '../services/lenderLiquidityForecastService.js';
import {
  LenderYieldAttributionError,
  attributeRealizedYield,
} from '../services/lenderYieldAttributionService.js';

describe('LenderLiquidityForecastService (#689)', () => {
  const lender = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const otherLender = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

  beforeEach(() => {
    clearLiquidityForecastStoreForTests();
  });

  it('estimates non-guaranteed availability from pool rules and commitments and compares to actual outcome', () => {
    const nowMs = Date.parse('2026-06-15T12:00:00.000Z');
    const forecast = buildLiquidityForecast({
      depositorAddress: lender,
      actorAddress: lender,
      positionStroops: 1_000_000_000n,
      poolLiquidBalanceStroops: 600_000_000n,
      poolTotalPositionStroops: 1_000_000_000n,
      lastDepositAt: '2026-06-01T12:00:00.000Z',
      rules: {
        poolId: 'pool-usdc',
        cooldownLedgers: 720,
        ledgerCloseSeconds: 5,
        reserveBufferBps: 1000,
        noticePeriodSeconds: 0,
        snapshotAt: '2026-06-15T11:59:00.000Z',
        maxSnapshotAgeSeconds: 300,
      },
      commitments: [
        {
          commitmentId: 'loan-1',
          kind: 'ACTIVE_LOAN_MATURITY',
          amountStroops: 500_000_000n,
          expectedAt: '2026-06-20T12:00:00.000Z',
        },
        {
          commitmentId: 'q-1',
          kind: 'QUEUED_WITHDRAWAL',
          amountStroops: 100_000_000n,
          expectedAt: '2026-06-16T12:00:00.000Z',
        },
      ],
      nowMs,
    });

    expect(forecast.isGuaranteed).toBe(false);
    expect(forecast.forecastLabel).toBe('NON_GUARANTEED_ESTIMATE');
    expect(forecast.assumptions.length).toBeGreaterThan(0);

    const immediate = forecast.horizons.find((h) => h.horizonLabel === 'IMMEDIATE');
    const sevenDay = forecast.horizons.find((h) => h.horizonLabel === '7D');
    expect(immediate?.estimatedAvailableStroops).toBe(540_000_000n); // 600M - 10% reserve
    expect(sevenDay?.estimatedAvailableStroops).toBe(940_000_000n); // 540M + 500M - 100M

    const comparison = compareForecastToRedemptionOutcome({
      forecastId: forecast.forecastId,
      depositorAddress: lender,
      actorAddress: lender,
      horizonLabel: '7D',
      actualRedeemedStroops: 930_000_000n,
      actualSettledAt: '2026-06-22T12:00:00.000Z',
      txHash: 'tx_redemption_1',
    });

    expect(comparison.amountVarianceStroops).toBe(-10_000_000n);
    expect(comparison.monitoringStatus).toBe('WITHIN_TOLERANCE');
    expect(comparison.idempotentReplay).toBe(false);

    const replay = compareForecastToRedemptionOutcome({
      forecastId: forecast.forecastId,
      depositorAddress: lender,
      actorAddress: lender,
      horizonLabel: '7D',
      actualRedeemedStroops: 930_000_000n,
      actualSettledAt: '2026-06-22T12:00:00.000Z',
      txHash: 'tx_redemption_1',
    });
    expect(replay.idempotentReplay).toBe(true);
  });

  it('rejects stale pool snapshots and mismatched lender ownership', () => {
    const nowMs = Date.parse('2026-06-15T12:00:00.000Z');

    expect(() =>
      buildLiquidityForecast({
        depositorAddress: lender,
        actorAddress: otherLender,
        positionStroops: 100n,
        poolLiquidBalanceStroops: 100n,
        poolTotalPositionStroops: 100n,
        lastDepositAt: null,
        rules: {
          poolId: 'pool-usdc',
          cooldownLedgers: 0,
          ledgerCloseSeconds: 5,
          reserveBufferBps: 0,
          noticePeriodSeconds: 0,
          snapshotAt: '2026-06-15T11:59:00.000Z',
          maxSnapshotAgeSeconds: 300,
        },
        commitments: [],
        nowMs,
      }),
    ).toThrow(LenderLiquidityForecastError);

    expect(() =>
      buildLiquidityForecast({
        depositorAddress: lender,
        actorAddress: lender,
        positionStroops: 100n,
        poolLiquidBalanceStroops: 100n,
        poolTotalPositionStroops: 100n,
        lastDepositAt: null,
        rules: {
          poolId: 'pool-usdc',
          cooldownLedgers: 0,
          ledgerCloseSeconds: 5,
          reserveBufferBps: 0,
          noticePeriodSeconds: 0,
          snapshotAt: '2026-06-15T10:00:00.000Z', // 2h old > 300s
          maxSnapshotAgeSeconds: 300,
        },
        commitments: [],
        nowMs,
      }),
    ).toThrow(/stale/i);
  });
});

describe('LenderYieldAttributionService (#692)', () => {
  const lender = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const otherLender = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

  it('attributes realized yield to interest, fees, incentives, and rounding and reconciles totals', () => {
    const events = [
      {
        eventId: 'evt-1',
        txHash: 'tx-1',
        ledger: 100,
        ledgerClosedAt: '2026-06-01T00:00:00.000Z',
        eventType: 'InterestAccrued' as const,
        category: 'INTEREST' as const,
        poolGrossAmountStroops: 100n,
        depositorWeight: 2n,
        totalPoolWeight: 3n,
      },
      // Duplicate eventId should be deduplicated idempotently
      {
        eventId: 'evt-1',
        txHash: 'tx-1',
        ledger: 100,
        ledgerClosedAt: '2026-06-01T00:00:00.000Z',
        eventType: 'InterestAccrued' as const,
        category: 'INTEREST' as const,
        poolGrossAmountStroops: 100n,
        depositorWeight: 2n,
        totalPoolWeight: 3n,
      },
      {
        eventId: 'evt-2',
        txHash: 'tx-2',
        ledger: 101,
        ledgerClosedAt: '2026-06-02T00:00:00.000Z',
        eventType: 'FeeCollected' as const,
        category: 'FEES' as const,
        poolGrossAmountStroops: 30n,
        depositorWeight: 2n,
        totalPoolWeight: 3n,
      },
      {
        eventId: 'evt-3',
        txHash: 'tx-3',
        ledger: 102,
        ledgerClosedAt: '2026-06-03T00:00:00.000Z',
        eventType: 'IncentiveDistributed' as const,
        category: 'INCENTIVES' as const,
        poolGrossAmountStroops: 15n,
        depositorWeight: 2n,
        totalPoolWeight: 3n,
      },
    ];

    // evt-1: floor(200/3)=66, largest-remainder gives 67 (+1 rounding)
    // evt-2: 20, evt-3: 10 -> total = 97
    const report = attributeRealizedYield({
      depositorAddress: lender,
      actorAddress: lender,
      sourceEvents: events,
      poolAccountingTotalStroops: 97n,
    });

    expect(report.deduplicatedEventCount).toBe(3);
    expect(report.breakdown.interestStroops).toBe(66n);
    expect(report.breakdown.feeStroops).toBe(20n);
    expect(report.breakdown.incentiveStroops).toBe(10n);
    expect(report.breakdown.roundingStroops).toBe(1n);
    expect(report.breakdown.totalRealizedYieldStroops).toBe(97n);
    expect(report.reconciliation.status).toBe('RECONCILED');
    expect(report.reconciliation.accountingDeltaStroops).toBe(0n);

    const mismatch = attributeRealizedYield({
      depositorAddress: lender,
      actorAddress: lender,
      sourceEvents: events,
      poolAccountingTotalStroops: 90n,
    });
    expect(mismatch.reconciliation.status).toBe('DISCREPANCY_DETECTED');
    expect(mismatch.reconciliation.accountingDeltaStroops).toBe(7n);
  });

  it('rejects mismatched ownership and invalid weights', () => {
    expect(() =>
      attributeRealizedYield({
        depositorAddress: lender,
        actorAddress: otherLender,
        sourceEvents: [],
        poolAccountingTotalStroops: 0n,
      }),
    ).toThrow(LenderYieldAttributionError);

    expect(() =>
      attributeRealizedYield({
        depositorAddress: lender,
        actorAddress: lender,
        sourceEvents: [
          {
            eventId: 'bad',
            txHash: 'tx',
            ledger: 1,
            ledgerClosedAt: '2026-06-01T00:00:00.000Z',
            eventType: 'InterestAccrued',
            category: 'INTEREST',
            poolGrossAmountStroops: 10n,
            depositorWeight: 5n,
            totalPoolWeight: 3n,
          },
        ],
        poolAccountingTotalStroops: 0n,
      }),
    ).toThrow(/invalid depositor\/pool weight/i);
  });
});
