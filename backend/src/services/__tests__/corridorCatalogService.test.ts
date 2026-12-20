/**
 * Tests for corridorCatalogService (#660).
 */

import { jest } from '@jest/globals';

class MockAppError extends Error {
  statusCode: number;
  isOperational: boolean;
  field?: string;
  details?: Record<string, unknown>;
  constructor(
    message: string,
    statusCode: number,
    isOperational = true,
    _errorCode?: unknown,
    field?: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.isOperational = isOperational;
    this.field = field;
    this.details = details;
  }
  static badRequest(msg: string, _c?: unknown, field?: string) {
    return new MockAppError(msg, 400, true, undefined, field);
  }
  static forbidden(msg: string) {
    return new MockAppError(msg, 403);
  }
  static notFound(msg: string) {
    return new MockAppError(msg, 404);
  }
  static conflict(msg: string) {
    return new MockAppError(msg, 409);
  }
  static internal(msg: string) {
    return new MockAppError(msg, 500, false);
  }
}

const mockQuery = jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>();
const mockClientQuery =
  jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>();
const mockWithTransaction = jest.fn(async (fn: (c: { query: typeof mockClientQuery }) => unknown) =>
  fn({ query: mockClientQuery }),
);

jest.unstable_mockModule('../../errors/AppError.js', () => ({ AppError: MockAppError }));
jest.unstable_mockModule('../../db/connection.js', () => ({
  query: mockQuery,
  withTransaction: mockWithTransaction,
}));
jest.unstable_mockModule('../../db/transaction.js', () => ({
  withTransaction: mockWithTransaction,
}));

const { decimalToMinorUnits, validateCorridorSelectionPure, corridorCatalogService } =
  await import('../corridorCatalogService.js');

const BASE_CORRIDOR = {
  id: '00000000-0000-0000-0000-000000000001',
  corridorId: 'US-PH-USDC-PHP',
  version: 2,
  originCountry: 'US',
  destinationCountry: 'PH',
  sendCurrency: 'USDC',
  payoutCurrency: 'PHP',
  minAmountMinor: '10000000', // 1 USDC
  maxAmountMinor: '10000000000', // 1000 USDC
  kycTierRequired: 'standard' as const,
  settlementMinSeconds: 5,
  settlementMaxSeconds: 300,
  settlementWindowLabel: 'Instant - 5 mins',
  providerId: 'stellar-anchor-ph',
  providerStatus: 'available' as const,
  status: 'active' as const,
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveUntil: null,
  createdBy: 'admin-1',
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('corridorCatalogService (#660)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('decimalToMinorUnits', () => {
    it('converts decimal amounts to exact integer minor units without float drift', () => {
      expect(decimalToMinorUnits('1.2345678')).toBe(12345678n);
      expect(decimalToMinorUnits(100)).toBe(1000000000n);
      expect(decimalToMinorUnits('0.0000001')).toBe(1n);
    });

    it('rejects excess precision and malformed amounts', () => {
      expect(() => decimalToMinorUnits('1.12345678')).toThrow(/exceeds 7 decimal places/);
      expect(() => decimalToMinorUnits('-5')).toThrow(/Invalid financial amount/);
    });
  });

  describe('validateCorridorSelectionPure', () => {
    it('accepts a valid active corridor selection at exact boundaries', () => {
      const selected = validateCorridorSelectionPure(BASE_CORRIDOR, BASE_CORRIDOR, {
        corridorId: 'US-PH-USDC-PHP',
        corridorVersion: 2,
        fromCurrency: 'usdc',
        toCurrency: 'php',
        amountMinor: 10000000n, // exact min boundary
        kycTier: 'standard',
        now: new Date('2026-06-01T00:00:00.000Z'),
      });
      expect(selected.corridorId).toBe('US-PH-USDC-PHP');
      expect(selected.version).toBe(2);
    });

    it('rejects stale corridor version with 409 and latestVersion metadata', () => {
      try {
        validateCorridorSelectionPure(BASE_CORRIDOR, BASE_CORRIDOR, {
          corridorId: 'US-PH-USDC-PHP',
          corridorVersion: 1,
          fromCurrency: 'USDC',
          toCurrency: 'PHP',
          amountMinor: 50000000n,
          kycTier: 'standard',
        });
        throw new Error('Expected stale version rejection');
      } catch (err) {
        const appErr = err as MockAppError;
        expect(appErr.statusCode).toBe(409);
        expect(appErr.details?.code).toBe('CORRIDOR_VERSION_STALE');
        expect(appErr.details?.latestVersion).toBe(2);
      }
    });

    it('rejects unavailable provider with 503', () => {
      const unavailable = { ...BASE_CORRIDOR, providerStatus: 'unavailable' as const };
      try {
        validateCorridorSelectionPure(unavailable, unavailable, {
          corridorId: 'US-PH-USDC-PHP',
          corridorVersion: 2,
          fromCurrency: 'USDC',
          toCurrency: 'PHP',
          amountMinor: 50000000n,
          kycTier: 'standard',
        });
        throw new Error('Expected provider unavailable rejection');
      } catch (err) {
        const appErr = err as MockAppError;
        expect(appErr.statusCode).toBe(503);
        expect(appErr.details?.code).toBe('CORRIDOR_PROVIDER_UNAVAILABLE');
      }
    });

    it('rejects insufficient KYC tier with 403', () => {
      try {
        validateCorridorSelectionPure(BASE_CORRIDOR, BASE_CORRIDOR, {
          corridorId: 'US-PH-USDC-PHP',
          corridorVersion: 2,
          fromCurrency: 'USDC',
          toCurrency: 'PHP',
          amountMinor: 50000000n,
          kycTier: 'basic',
        });
        throw new Error('Expected KYC forbidden error');
      } catch (err) {
        expect((err as MockAppError).statusCode).toBe(403);
      }
    });

    it('rejects out-of-bounds amounts and currency mismatches', () => {
      expect(() =>
        validateCorridorSelectionPure(BASE_CORRIDOR, BASE_CORRIDOR, {
          corridorId: 'US-PH-USDC-PHP',
          corridorVersion: 2,
          fromCurrency: 'USDC',
          toCurrency: 'PHP',
          amountMinor: 9999999n,
          kycTier: 'standard',
        }),
      ).toThrow(/outside corridor/);

      expect(() =>
        validateCorridorSelectionPure(BASE_CORRIDOR, BASE_CORRIDOR, {
          corridorId: 'US-PH-USDC-PHP',
          corridorVersion: 2,
          fromCurrency: 'EURC',
          toCurrency: 'PHP',
          amountMinor: 50000000n,
          kycTier: 'standard',
        }),
      ).toThrow(/not supported/);
    });
  });

  describe('publishCorridorVersion', () => {
    it('increments version monotonically and deprecates prior active version', async () => {
      mockClientQuery
        .mockResolvedValueOnce({ rows: [{ max_version: 1 }], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [], rowCount: 1 })
        .mockResolvedValueOnce({
          rows: [
            {
              id: '00000000-0000-0000-0000-000000000002',
              corridor_id: 'US-PH-USDC-PHP',
              version: 2,
              origin_country: 'US',
              destination_country: 'PH',
              send_currency: 'USDC',
              payout_currency: 'PHP',
              min_amount_minor: '10000000',
              max_amount_minor: '10000000000',
              kyc_tier_required: 'standard',
              settlement_min_seconds: 5,
              settlement_max_seconds: 300,
              settlement_window_label: 'Instant - 5 mins',
              provider_id: 'stellar-anchor-ph',
              provider_status: 'available',
              status: 'active',
              effective_from: new Date('2026-06-01T00:00:00.000Z'),
              effective_until: null,
              created_by: 'admin-1',
              created_at: new Date('2026-06-01T00:00:00.000Z'),
            },
          ],
          rowCount: 1,
        });

      const created = await corridorCatalogService.publishCorridorVersion(
        {
          corridorId: 'US-PH-USDC-PHP',
          originCountry: 'US',
          destinationCountry: 'PH',
          sendCurrency: 'USDC',
          payoutCurrency: 'PHP',
          minAmountMinor: '10000000',
          maxAmountMinor: '10000000000',
          kycTierRequired: 'standard',
          settlementMinSeconds: 5,
          settlementMaxSeconds: 300,
          settlementWindowLabel: 'Instant - 5 mins',
          providerId: 'stellar-anchor-ph',
          providerStatus: 'available',
        },
        'admin-1',
      );

      expect(created.version).toBe(2);
      expect(mockClientQuery).toHaveBeenCalledTimes(3);
    });
  });
});
