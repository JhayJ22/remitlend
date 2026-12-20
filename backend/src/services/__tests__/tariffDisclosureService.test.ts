/**
 * Tests for tariffDisclosureService (#667).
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

jest.unstable_mockModule('../../errors/AppError.js', () => ({ AppError: MockAppError }));

const mockQuery = jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>();
const mockClientQuery =
  jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>();
const mockWithTransaction = jest.fn(async (fn: (c: { query: typeof mockClientQuery }) => unknown) =>
  fn({ query: mockClientQuery }),
);

jest.unstable_mockModule('../../db/connection.js', () => ({
  query: mockQuery,
  withTransaction: mockWithTransaction,
}));

jest.unstable_mockModule('../../db/transaction.js', () => ({
  withTransaction: mockWithTransaction,
}));

const {
  calculateFeeDisclosurePure,
  reconcileReceiptWithDisclosurePure,
  tariffDisclosureService,
} = await import('../tariffDisclosureService.js');

const BASE_TARIFF = {
  id: '22222222-2222-4222-8222-222222222222',
  tariffId: 'TRF-US-PH-USDC-PHP',
  corridorId: 'US-PH-USDC-PHP',
  version: 1,
  status: 'active' as const,
  currency: 'USDC',
  platformFeeFixedMinor: '1000000', // 0.1 USDC
  platformFeeBps: 25, // 0.25%
  providerFeeFixedMinor: '2500000', // 0.25 USDC
  providerFeeBps: 35, // 0.35%
  networkFeeFixedMinor: '100', // 100 stroops
  fxMarkupBps: 50, // 0.50%
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveUntil: null,
  createdBy: 'system-seed',
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('tariffDisclosureService (#667)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('publishes an explainable breakdown whose components sum to totalFeeMinor', () => {
    const disclosure = calculateFeeDisclosurePure(
      BASE_TARIFF,
      '1000000000', // 100 USDC
      new Date('2026-06-01T00:00:00.000Z'),
    );

    expect(disclosure.platformFeeMinor).toBe('3500000'); // 1_000_000 + 2_500_000
    expect(disclosure.providerFeeMinor).toBe('6000000'); // 2_500_000 + 3_500_000
    expect(disclosure.networkFeeMinor).toBe('100');
    expect(disclosure.fxFeeMinor).toBe('5000000');
    expect(disclosure.totalFeeMinor).toBe('14500100');
    expect(disclosure.totalPayableMinor).toBe('1014500100');
    expect(disclosure.reconciles).toBe(true);
    expect(disclosure.breakdown).toHaveLength(4);
  });

  it('reconciles displayed total against final settlement receipt', () => {
    const disclosure = calculateFeeDisclosurePure(
      BASE_TARIFF,
      '1000000000',
      new Date('2026-06-01T00:00:00.000Z'),
    );

    expect(reconcileReceiptWithDisclosurePure(disclosure, '14500100')).toEqual({
      reconciled: true,
      discrepancyMinor: '0',
    });

    expect(reconcileReceiptWithDisclosurePure(disclosure, '14500200')).toEqual({
      reconciled: false,
      discrepancyMinor: '100',
    });
  });

  it('rejects stale tariff version requests with 409 conflict', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: BASE_TARIFF.id,
          tariff_id: BASE_TARIFF.tariffId,
          corridor_id: BASE_TARIFF.corridorId,
          version: 2,
          status: 'active',
          currency: 'USDC',
          platform_fee_fixed_minor: '1000000',
          platform_fee_bps: 25,
          provider_fee_fixed_minor: '2500000',
          provider_fee_bps: 35,
          network_fee_fixed_minor: '100',
          fx_markup_bps: 50,
          effective_from: new Date('2026-01-01T00:00:00.000Z'),
          effective_until: null,
          created_by: 'admin',
          created_at: new Date('2026-01-01T00:00:00.000Z'),
        },
      ],
      rowCount: 1,
    });

    await expect(
      tariffDisclosureService.calculateDisclosure({
        corridorId: 'US-PH-USDC-PHP',
        tariffVersion: 1,
        sendAmountMinor: '1000000000',
      }),
    ).rejects.toThrow(/stale/i);
  });
});
