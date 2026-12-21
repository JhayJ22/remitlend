/**
 * Tests for evidenceDeduplicationService (#668).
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
  computeTransferDeduplicationKey,
  selectWinningEvidencePure,
  evidenceDeduplicationService,
} = await import('../evidenceDeduplicationService.js');

describe('evidenceDeduplicationService (#668)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('produces identical deduplication keys across different providers for the same transfer', () => {
    const k1 = computeTransferDeduplicationKey({
      remittanceId: '11111111-1111-4111-8111-111111111111',
      currency: 'usdc',
      amountMinor: '50000000',
    });
    const k2 = computeTransferDeduplicationKey({
      remittanceId: '11111111-1111-4111-8111-111111111111',
      currency: 'USDC',
      amountMinor: 50000000n,
    });
    expect(k1).toBe(k2);
    expect(k1).toHaveLength(64);
  });

  it('deterministically prefers authoritative on-chain evidence over webhook/off-chain', () => {
    const { winner } = selectWinningEvidencePure([
      {
        proofId: 'p-webhook',
        remittanceId: 'rem-1',
        currency: 'USDC',
        amountMinor: '50000000',
        sourceType: 'webhook_provider',
        sourceIdentity: 'wh:partner',
        evidenceDigest: 'a'.repeat(64),
        verificationStatus: 'verified',
        observedAt: '2026-12-20T10:00:00.000Z',
      },
      {
        proofId: 'p-horizon',
        remittanceId: 'rem-1',
        currency: 'USDC',
        amountMinor: '50000000',
        sourceType: 'stellar_horizon',
        sourceIdentity: 'horizon:testnet',
        evidenceDigest: 'b'.repeat(64),
        verificationStatus: 'verified',
        observedAt: '2026-12-20T10:00:05.000Z',
      },
    ]);

    expect(winner.proofId).toBe('p-horizon');
    expect(winner.sourceType).toBe('stellar_horizon');
  });

  it('prevents double credit when applyCreditOnce is called a second time', async () => {
    const now = new Date('2026-12-20T10:00:00.000Z');
    mockClientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            dedup_key: 'd'.repeat(64),
            remittance_id: 'rem-1',
            currency: 'USDC',
            amount_minor: '50000000',
            winning_proof_id: 'p-horizon',
            winning_source_type: 'stellar_horizon',
            credit_applied: true,
            credit_applied_at: now,
            credit_idempotency_key: 'cred-1',
            policy_version: '2026-12-01.v1',
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const res = await evidenceDeduplicationService.applyCreditOnce('d'.repeat(64), 'cred-2');
    expect(res.applied).toBe(false);
    expect(res.alreadyCredited).toBe(true);
  });
});
