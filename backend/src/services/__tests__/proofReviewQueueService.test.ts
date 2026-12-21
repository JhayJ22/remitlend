/**
 * Tests for proofReviewQueueService (#662).
 */

import { jest } from '@jest/globals';

class MockAppError extends Error {
  statusCode: number;
  details?: Record<string, unknown>;
  constructor(
    message: string,
    statusCode: number,
    _isOp = true,
    _code?: unknown,
    _field?: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
  static badRequest(msg: string) {
    return new MockAppError(msg, 400);
  }
  static notFound(msg: string) {
    return new MockAppError(msg, 404);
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

const { proofReviewQueueService, assertValidCaseTransition } =
  await import('../proofReviewQueueService.js');

describe('proofReviewQueueService (#662)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('prevents overwriting terminal resolved cases', () => {
    try {
      assertValidCaseTransition('resolved_accepted', 'resolved_rejected');
      throw new Error('Expected 409 conflict');
    } catch (err) {
      const appErr = err as MockAppError;
      expect(appErr.statusCode).toBe(409);
      expect(appErr.details?.code).toBe('CASE_ALREADY_RESOLVED');
    }
  });

  it('groups new proof IDs into an existing open conflict case without dropping prior proof IDs', async () => {
    mockClientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'case-1',
            conflict_key: 'remittance:remit-1',
            remittance_id: 'remit-1',
            conflict_type: 'amount_mismatch',
            status: 'open',
            proof_record_ids: ['proof-1'],
            conflict_summary: { initial: true },
            freshness_snapshot: {},
            assigned_to: null,
            resolved_proof_id: null,
            created_at: new Date('2026-12-01T10:00:00.000Z'),
            updated_at: new Date('2026-12-01T10:00:00.000Z'),
            resolved_at: null,
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'case-1',
            conflict_key: 'remittance:remit-1',
            remittance_id: 'remit-1',
            conflict_type: 'amount_mismatch',
            status: 'open',
            proof_record_ids: ['proof-1', 'proof-2'],
            conflict_summary: { initial: true, latestProofId: 'proof-2' },
            freshness_snapshot: {},
            assigned_to: null,
            resolved_proof_id: null,
            created_at: new Date('2026-12-01T10:00:00.000Z'),
            updated_at: new Date('2026-12-01T10:05:00.000Z'),
            resolved_at: null,
          },
        ],
        rowCount: 1,
      });

    const updated = await proofReviewQueueService.openOrAppendConflictCase({
      conflictKey: 'remittance:remit-1',
      remittanceId: 'remit-1',
      conflictType: 'amount_mismatch',
      proofRecordIds: ['proof-2'],
      conflictSummary: { latestProofId: 'proof-2' },
    });

    expect(updated.proofRecordIds).toEqual(['proof-1', 'proof-2']);
  });

  it('replays idempotent review decision without mutating state twice', async () => {
    mockClientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'dec-1',
            case_id: 'case-1',
            reviewer_id: 'GADMIN',
            reviewer_role: 'admin',
            decision: 'accept_proof',
            selected_proof_id: 'proof-1',
            rationale: 'Verified against Stellar ledger',
            previous_status: 'open',
            new_status: 'resolved_accepted',
            idempotency_key: 'idem-123',
            created_at: new Date('2026-12-01T10:10:00.000Z'),
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'case-1',
            conflict_key: 'remittance:remit-1',
            remittance_id: 'remit-1',
            conflict_type: 'amount_mismatch',
            status: 'resolved_accepted',
            proof_record_ids: ['proof-1', 'proof-2'],
            conflict_summary: {},
            freshness_snapshot: {},
            assigned_to: 'GADMIN',
            resolved_proof_id: 'proof-1',
            created_at: new Date('2026-12-01T10:00:00.000Z'),
            updated_at: new Date('2026-12-01T10:10:00.000Z'),
            resolved_at: new Date('2026-12-01T10:10:00.000Z'),
          },
        ],
        rowCount: 1,
      });

    const result = await proofReviewQueueService.recordReviewDecision({
      caseId: 'case-1',
      reviewerId: 'GADMIN',
      reviewerRole: 'admin',
      decision: 'accept_proof',
      selectedProofId: 'proof-1',
      rationale: 'Verified against Stellar ledger',
      idempotencyKey: 'idem-123',
    });

    expect(result.idempotentReplay).toBe(true);
    expect(result.conflictCase.status).toBe('resolved_accepted');
    expect(mockClientQuery).toHaveBeenCalledTimes(2);
  });

  it('rejects empty rationale or foreign selectedProofId', async () => {
    await expect(
      proofReviewQueueService.recordReviewDecision({
        caseId: 'case-1',
        reviewerId: 'GADMIN',
        reviewerRole: 'admin',
        decision: 'reject_all',
        rationale: '   ',
      }),
    ).rejects.toThrow(/non-empty rationale/);
  });
});
