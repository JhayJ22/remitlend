/**
 * Tests for canonicalProofService (#661) and freshness integration (#664).
 */

import { jest } from '@jest/globals';

class MockAppError extends Error {
  statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
  static badRequest(msg: string) {
    return new MockAppError(msg, 400);
  }
}

const mockQuery = jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>();
const mockOpenOrAppendConflictCase = jest.fn<(...args: unknown[]) => Promise<{ id: string }>>();

jest.unstable_mockModule('../../errors/AppError.js', () => ({ AppError: MockAppError }));
jest.unstable_mockModule('../../db/connection.js', () => ({
  query: mockQuery,
  withTransaction: jest.fn(),
}));
jest.unstable_mockModule('../../db/transaction.js', () => ({
  withTransaction: jest.fn(),
}));
jest.unstable_mockModule('../proofReviewQueueService.js', () => ({
  proofReviewQueueService: {
    openOrAppendConflictCase: mockOpenOrAppendConflictCase,
  },
}));

const { normalizeProviderAmountToMinor, normalizeProviderPayload, canonicalProofService } =
  await import('../canonicalProofService.js');

describe('canonicalProofService (#661)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('normalizes heterogeneous vendor payloads into a canonical proof draft with integer minor units', () => {
    expect(normalizeProviderAmountToMinor('25.50', 'decimal')).toBe('255000000');
    expect(normalizeProviderAmountToMinor('255000000', 'minor')).toBe('255000000');

    const anchorDraft = normalizeProviderPayload({
      sourceType: 'anchor_sep24',
      sourceIdentity: 'anchor:coins-ph',
      payload: {
        external_id: 'sep24-tx-99',
        amount_in: '42.125',
        asset_code: 'usdc',
        status: 'completed',
        settled_at: '2026-12-01T10:00:00.000Z',
      },
    });

    expect(anchorDraft.originalReference).toBe('sep24-tx-99');
    expect(anchorDraft.amountMinor).toBe('421250000');
    expect(anchorDraft.currency).toBe('USDC');
    expect(anchorDraft.verificationStatus).toBe('verified');
    expect(anchorDraft.incompleteFields).toEqual([]);
  });

  it('is idempotent when the exact same payload digest is ingested twice', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'proof-1',
          source_type: 'stellar_horizon',
          source_identity: 'horizon:testnet',
          original_reference: 'tx-abc',
          remittance_id: null,
          borrower_id: 'GABC',
          observed_at: new Date('2026-12-01T10:00:00.000Z'),
          ingested_at: new Date('2026-12-01T10:01:00.000Z'),
          amount_minor: '100000000',
          currency: 'USDC',
          verification_status: 'verified',
          evidence_digest: 'abc',
          digest_algorithm: 'sha256',
          normalizer_version: '2026-12-01.v1',
          signing_key_id: 'default-internal-key-v1',
          row_hmac: 'hmac',
          freshness_policy_version: '2026-12-01.v1',
          freshness_status: 'fresh',
          freshness_outcome: 'accept',
          metadata: {},
        },
      ],
      rowCount: 1,
    });

    const res = await canonicalProofService.ingestProviderEvidence({
      sourceType: 'stellar_horizon',
      sourceIdentity: 'horizon:testnet',
      payload: {
        tx_hash: 'tx-abc',
        amount: '10',
        currency: 'USDC',
        status: 'confirmed',
        created_at: '2026-12-01T10:00:00.000Z',
      },
    });

    expect(res.created).toBe(false);
    expect(res.record.id).toBe('proof-1');
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('opens a conflict review case when an incoming proof contradicts a prior proof for the same remittance', async () => {
    mockQuery
      // idempotency check -> not found
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      // prior proofs for remittance -> 1 existing with different amount
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'proof-existing',
            source_identity: 'horizon:testnet',
            original_reference: 'tx-1',
            amount_minor: '100000000',
            currency: 'USDC',
            verification_status: 'verified',
            evidence_digest: 'digest-1',
          },
        ],
        rowCount: 1,
      })
      // insert new proof
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'proof-new',
            source_type: 'anchor_sep24',
            source_identity: 'anchor:coins-ph',
            original_reference: 'sep24-1',
            remittance_id: 'remit-1',
            borrower_id: 'GABC',
            observed_at: new Date('2026-12-01T10:00:00.000Z'),
            ingested_at: new Date('2026-12-01T10:01:00.000Z'),
            amount_minor: '95000000',
            currency: 'USDC',
            verification_status: 'conflicted',
            evidence_digest: 'digest-2',
            digest_algorithm: 'sha256',
            normalizer_version: '2026-12-01.v1',
            signing_key_id: 'default-internal-key-v1',
            row_hmac: 'hmac-2',
            freshness_policy_version: '2026-12-01.v1',
            freshness_status: 'fresh',
            freshness_outcome: 'accept',
            metadata: {},
          },
        ],
        rowCount: 1,
      });

    mockOpenOrAppendConflictCase.mockResolvedValueOnce({ id: 'case-123' });

    const res = await canonicalProofService.ingestProviderEvidence({
      sourceType: 'anchor_sep24',
      sourceIdentity: 'anchor:coins-ph',
      remittanceId: 'remit-1',
      borrowerId: 'GABC',
      evaluatedAt: '2026-12-01T10:01:00.000Z',
      payload: {
        external_id: 'sep24-1',
        amount_in: '9.5',
        asset_code: 'USDC',
        status: 'completed',
        settled_at: '2026-12-01T10:00:00.000Z',
      },
    });

    expect(res.created).toBe(true);
    expect(res.conflictCaseId).toBe('case-123');
    expect(res.record.verificationStatus).toBe('conflicted');
    expect(mockOpenOrAppendConflictCase).toHaveBeenCalledWith(
      expect.objectContaining({
        conflictType: 'amount_mismatch',
        remittanceId: 'remit-1',
        proofRecordIds: expect.arrayContaining(['proof-existing', 'proof-new']),
      }),
    );
  });

  it('excludes stale and conflicted proofs from scoring while keeping fresh verified proofs', async () => {
    const now = new Date('2026-12-01T12:00:00.000Z');
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'proof-fresh',
          source_type: 'stellar_horizon',
          source_identity: 'horizon:testnet',
          original_reference: 'tx-fresh',
          remittance_id: 'remit-1',
          borrower_id: 'GABC',
          observed_at: new Date('2026-12-01T11:58:00.000Z'), // 120s old -> fresh
          ingested_at: new Date('2026-12-01T11:59:00.000Z'),
          amount_minor: '100000000',
          currency: 'USDC',
          verification_status: 'verified',
          evidence_digest: 'd1',
          digest_algorithm: 'sha256',
          normalizer_version: '2026-12-01.v1',
          signing_key_id: 'k1',
          row_hmac: 'h1',
          freshness_policy_version: '2026-12-01.v1',
          freshness_status: 'fresh',
          freshness_outcome: 'accept',
          metadata: {},
        },
        {
          id: 'proof-stale',
          source_type: 'stellar_horizon',
          source_identity: 'horizon:testnet',
          original_reference: 'tx-stale',
          remittance_id: 'remit-2',
          borrower_id: 'GABC',
          observed_at: new Date('2026-12-01T11:00:00.000Z'), // 3600s old -> stale
          ingested_at: new Date('2026-12-01T11:01:00.000Z'),
          amount_minor: '200000000',
          currency: 'USDC',
          verification_status: 'verified',
          evidence_digest: 'd2',
          digest_algorithm: 'sha256',
          normalizer_version: '2026-12-01.v1',
          signing_key_id: 'k1',
          row_hmac: 'h2',
          freshness_policy_version: '2026-12-01.v1',
          freshness_status: 'fresh',
          freshness_outcome: 'accept',
          metadata: {},
        },
      ],
      rowCount: 2,
    });

    const { eligibleProofs, excludedProofs } =
      await canonicalProofService.getCanonicalProofsForScoring('GABC', now);

    expect(eligibleProofs).toHaveLength(1);
    expect(eligibleProofs[0].id).toBe('proof-fresh');
    expect(excludedProofs).toHaveLength(1);
    expect(excludedProofs[0].record.id).toBe('proof-stale');
    expect(excludedProofs[0].reason).toBe('freshness:stale:reject');
  });
});
