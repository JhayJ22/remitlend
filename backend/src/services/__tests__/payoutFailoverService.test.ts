/**
 * Tests for payoutFailoverService (#665).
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
  selectProviderPure,
  evaluateFailoverEligibilityPure,
  assertValidAttemptTransition,
  payoutFailoverService,
} = await import('../payoutFailoverService.js');

const PROVIDERS = [
  {
    id: 'p1',
    corridorId: 'US-PH-USDC-PHP',
    providerId: 'stellar-anchor-ph',
    priority: 1,
    healthStatus: 'outage' as const,
    supportsFailover: true,
    updatedAt: '2026-12-20T00:00:00.000Z',
  },
  {
    id: 'p2',
    corridorId: 'US-PH-USDC-PHP',
    providerId: 'stellar-anchor-ph-backup',
    priority: 2,
    healthStatus: 'healthy' as const,
    supportsFailover: true,
    updatedAt: '2026-12-20T00:00:00.000Z',
  },
];

describe('payoutFailoverService (#665)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('skips outage providers and selects next healthy priority provider', () => {
    const selected = selectProviderPure(PROVIDERS);
    expect(selected.providerId).toBe('stellar-anchor-ph-backup');
  });

  it('allows safe failover after pre-submission failed_retryable attempt', () => {
    const result = evaluateFailoverEligibilityPure([
      {
        id: 'att-1',
        remittanceId: 'rem-1',
        corridorId: 'US-PH-USDC-PHP',
        providerId: 'stellar-anchor-ph',
        attemptNumber: 1,
        idempotencyKey: 'k1',
        state: 'failed_retryable',
        failureReason: 'pre-submission timeout',
        externalRef: null,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:01.000Z',
      },
    ]);
    expect(result).toEqual({
      canFailover: true,
      excludedProviderIds: ['stellar-anchor-ph'],
      nextAttemptNumber: 2,
    });
  });

  it('blocks failover for ambiguous in-flight transfers to prevent duplicate value movement', () => {
    expect(() =>
      evaluateFailoverEligibilityPure([
        {
          id: 'att-1',
          remittanceId: 'rem-1',
          corridorId: 'US-PH-USDC-PHP',
          providerId: 'stellar-anchor-ph',
          attemptNumber: 1,
          idempotencyKey: 'k1',
          state: 'ambiguous_in_flight',
          failureReason: 'gateway 504 after submit',
          externalRef: 'ext-1',
          createdAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-20T00:00:01.000Z',
        },
      ]),
    ).toThrow(/prevent duplicate value movement/);
  });

  it('rejects invalid state transitions', () => {
    expect(() => assertValidAttemptTransition('settled', 'failed_retryable')).toThrow(
      /Invalid payout attempt transition/,
    );
  });

  it('returns idempotent replay when same idempotencyKey is retried', async () => {
    const now = new Date('2026-12-20T00:00:00.000Z');
    mockClientQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'att-1',
          remittance_id: 'rem-1',
          corridor_id: 'US-PH-USDC-PHP',
          provider_id: 'stellar-anchor-ph',
          attempt_number: 1,
          idempotency_key: 'idem-1',
          state: 'pre_submission',
          failure_reason: null,
          external_ref: null,
          created_at: now,
          updated_at: now,
        },
      ],
      rowCount: 1,
    });

    const res = await payoutFailoverService.initiateOrFailoverPayout({
      remittanceId: 'rem-1',
      corridorId: 'US-PH-USDC-PHP',
      idempotencyKey: 'idem-1',
    });

    expect(res.idempotentReplay).toBe(true);
    expect(res.attempt.id).toBe('att-1');
  });
});
