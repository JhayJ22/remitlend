import { jest } from '@jest/globals';
import {
  computePortfolioDiversification,
  LenderDiversificationService,
  type DiversificationQueryFn,
} from '../services/lenderDiversificationService.js';

const LENDER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

describe('LenderDiversificationService (#685)', () => {
  it('aggregates exposures by asset, pool, borrower risk band, and maturity and detects threshold breaches', () => {
    const report = computePortfolioDiversification({
      lenderAddress: LENDER,
      positions: [
        {
          poolId: 'pool-usdc-1',
          poolLabel: 'USDC Core Pool',
          assetCode: 'USDC',
          exposureStroops: '6000000000',
          borrowerRiskBand: 'low',
          maturityBucket: '0-30d',
        },
        {
          poolId: 'pool-xlm-1',
          poolLabel: 'XLM Growth Pool',
          assetCode: 'XLM',
          exposureStroops: '4000000000',
          borrowerRiskBand: 'high',
          maturityBucket: '180d+',
        },
      ],
    });

    expect(report.totalExposureStroops).toBe('10000000000');

    // Asset: USDC 6000 bps > 5000 bps threshold
    const usdc = report.byAsset.find((b) => b.key === 'USDC');
    expect(usdc?.exposureStroops).toBe('6000000000');
    expect(usdc?.shareBps).toBe(6000);
    expect(usdc?.exceedsThreshold).toBe(true);
    expect(usdc?.status).toBe('ok');

    // Risk band: medium has zero_exposure, high exceeds 2500 bps
    const mediumRisk = report.byBorrowerRiskBand.find((b) => b.key === 'medium');
    expect(mediumRisk?.exposureStroops).toBe('0');
    expect(mediumRisk?.status).toBe('zero_exposure');

    const highRisk = report.byBorrowerRiskBand.find((b) => b.key === 'high');
    expect(highRisk?.shareBps).toBe(4000);
    expect(highRisk?.exceedsThreshold).toBe(true);

    // Maturity: 31-90d is zero_exposure, 180d+ exceeds 3000 bps
    const midMaturity = report.byMaturity.find((b) => b.key === '31-90d');
    expect(midMaturity?.status).toBe('zero_exposure');
    const longMaturity = report.byMaturity.find((b) => b.key === '180d+');
    expect(longMaturity?.exceedsThreshold).toBe(true);
  });

  it('explicitly distinguishes missing data from zero exposure', () => {
    const report = computePortfolioDiversification({
      lenderAddress: LENDER,
      positions: [
        {
          poolId: 'pool-unknown',
          assetCode: 'USDC',
          exposureStroops: '2500000000',
          borrowerRiskBand: null,
          maturityBucket: null,
        },
      ],
    });

    const missingRisk = report.byBorrowerRiskBand.find((b) => b.status === 'missing_data');
    expect(missingRisk?.exposureStroops).toBe('2500000000');
    expect(missingRisk?.positionCount).toBe(1);

    const lowRisk = report.byBorrowerRiskBand.find((b) => b.key === 'low');
    expect(lowRisk?.status).toBe('zero_exposure');
    expect(lowRisk?.exposureStroops).toBe('0');

    expect(report.concentrationAlerts.some((a) => a.kind === 'MISSING_DATA')).toBe(true);
  });

  it('rejects non-integer exposure amounts', () => {
    expect(() =>
      computePortfolioDiversification({
        lenderAddress: LENDER,
        positions: [
          {
            poolId: 'pool-1',
            assetCode: 'USDC',
            exposureStroops: '12.34',
            borrowerRiskBand: 'low',
            maturityBucket: '0-30d',
          },
        ],
      }),
    ).toThrow(/non-negative exact integer/);
  });

  it('queries authoritative positions and propagates DB failures cleanly', async () => {
    const okQuery = jest.fn<DiversificationQueryFn>().mockResolvedValue({
      rows: [
        {
          pool_id: 'pool-1',
          pool_label: 'USDC Pool',
          asset_code: 'USDC',
          borrower_risk_band: 'low',
          maturity_bucket: '0-30d',
          exposure_stroops: '5000000000',
        },
      ],
    });
    const service = new LenderDiversificationService(okQuery);
    const report = await service.getPortfolioDiversification(LENDER);
    expect(report.totalExposureStroops).toBe('5000000000');

    const failQuery = jest.fn<DiversificationQueryFn>().mockRejectedValue(new Error('DB down'));
    const failService = new LenderDiversificationService(failQuery);
    await expect(failService.getPortfolioDiversification(LENDER)).rejects.toThrow('DB down');
  });
});
