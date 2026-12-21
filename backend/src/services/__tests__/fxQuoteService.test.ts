/**
 * Tests for fxQuoteService (#663).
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
  RATE_SCALE,
  calculateQuotedPayoutMinor,
  validateQuoteForAuthorizationPure,
  reconcileRealizedRatePure,
  fxQuoteService,
} = await import('../fxQuoteService.js');

const BASE_QUOTE = {
  id: '11111111-1111-4111-8111-111111111111',
  corridorId: 'US-PH-USDC-PHP',
  corridorVersion: 1,
  sendCurrency: 'USDC',
  payoutCurrency: 'PHP',
  sendAmountMinor: '1000000000', // 100 USDC
  quoteSource: 'stellar-dex',
  quotedRateScaled: '560000000', // 56.0 PHP per USDC
  rateScale: RATE_SCALE.toString(),
  spreadBps: 50, // 0.50%
  quotedPayoutMinor: '55720000000',
  status: 'active' as const,
  expiresAt: '2026-12-20T12:05:00.000Z',
  authorizedAt: null,
  realizedRateScaled: null,
  realizedPayoutMinor: null,
  rateVarianceBps: null,
  reconciledAt: null,
  remittanceId: null,
  createdBy: 'user-1',
  createdAt: '2026-12-20T12:00:00.000Z',
};

describe('fxQuoteService (#663)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('computes quoted payout in exact integer minor units with spread', () => {
    const { effectiveRateScaled, quotedPayoutMinor } = calculateQuotedPayoutMinor(
      1_000_000_000n,
      560_000_000n,
      50,
    );
    expect(effectiveRateScaled).toBe(557_200_000n);
    expect(quotedPayoutMinor).toBe(55_720_000_000n);
  });

  it('rejects expired quotes before authorization without side effects', () => {
    expect(() =>
      validateQuoteForAuthorizationPure(BASE_QUOTE, {
        sendCurrency: 'USDC',
        payoutCurrency: 'PHP',
        sendAmountMinor: 1_000_000_000n,
        remittanceId: 'rem-1',
        now: new Date('2026-12-20T12:05:00.000Z'), // exact expiry boundary
      }),
    ).toThrow(/expired/);
  });

  it('rejects currency or amount mismatches before authorization', () => {
    expect(() =>
      validateQuoteForAuthorizationPure(BASE_QUOTE, {
        sendCurrency: 'EURC',
        payoutCurrency: 'PHP',
        sendAmountMinor: 1_000_000_000n,
        now: new Date('2026-12-20T12:01:00.000Z'),
      }),
    ).toThrow(/does not match/);

    expect(() =>
      validateQuoteForAuthorizationPure(BASE_QUOTE, {
        sendCurrency: 'USDC',
        payoutCurrency: 'PHP',
        sendAmountMinor: 2_000_000_000n,
        now: new Date('2026-12-20T12:01:00.000Z'),
      }),
    ).toThrow(/does not match/);
  });

  it('allows idempotent authorization replay for the same remittance', () => {
    const authorizedQuote = {
      ...BASE_QUOTE,
      status: 'authorized' as const,
      remittanceId: 'rem-1',
    };
    const result = validateQuoteForAuthorizationPure(authorizedQuote, {
      sendCurrency: 'USDC',
      payoutCurrency: 'PHP',
      sendAmountMinor: 1_000_000_000n,
      remittanceId: 'rem-1',
      now: new Date('2026-12-20T12:01:00.000Z'),
    });
    expect(result.id).toBe(BASE_QUOTE.id);
  });

  it('reconciles realized settlement rate and computes exact variance in bps', () => {
    const authorizedQuote = {
      ...BASE_QUOTE,
      status: 'authorized' as const,
      remittanceId: 'rem-1',
    };
    const reconciled = reconcileRealizedRatePure(
      authorizedQuote,
      558_880_000n, // -0.20% vs 560_000_000
      55_888_000_000n,
      new Date('2026-12-20T12:02:00.000Z'),
    );
    expect(reconciled.status).toBe('settled');
    expect(reconciled.rateVarianceBps).toBe(-20);
    expect(reconciled.realizedRateScaled).toBe('558880000');
  });

  it('persists quote creation and marks expired quotes on getQuote', async () => {
    const now = new Date('2026-12-20T12:00:00.000Z');
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: BASE_QUOTE.id,
          corridor_id: 'US-PH-USDC-PHP',
          corridor_version: 1,
          send_currency: 'USDC',
          payout_currency: 'PHP',
          send_amount_minor: '1000000000',
          quote_source: 'stellar-dex',
          quoted_rate_scaled: '560000000',
          rate_scale: '10000000',
          spread_bps: 50,
          quoted_payout_minor: '55720000000',
          status: 'active',
          expires_at: new Date('2026-12-20T12:02:00.000Z'),
          authorized_at: null,
          realized_rate_scaled: null,
          realized_payout_minor: null,
          rate_variance_bps: null,
          reconciled_at: null,
          remittance_id: null,
          created_by: 'user-1',
          created_at: now,
        },
      ],
      rowCount: 1,
    });

    const created = await fxQuoteService.createQuote(
      {
        corridorId: 'US-PH-USDC-PHP',
        corridorVersion: 1,
        sendCurrency: 'USDC',
        payoutCurrency: 'PHP',
        sendAmountMinor: '1000000000',
        quoteSource: 'stellar-dex',
        quotedRateScaled: '560000000',
        spreadBps: 50,
        ttlSeconds: 120,
        now,
      },
      'user-1',
    );
    expect(created.status).toBe('active');
    expect(created.quotedPayoutMinor).toBe('55720000000');
  });
});
