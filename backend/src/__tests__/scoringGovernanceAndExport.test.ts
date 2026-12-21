import { ScoringOverrideService } from '../services/scoringOverrideService.js';
import { explainScoreChange, type ScoreSnapshotRecord } from '../services/scoreExplanationService.js';
import {
  BORROWER_EXPORT_SCHEMA_VERSION,
  buildBorrowerScoreExport,
} from '../services/borrowerScoreExportService.js';

describe('Scoring overrides, change explanations, and borrower export (#703, #705, #707)', () => {
  test('human override enforces dual review and expires automatically without mutating source score', () => {
    const svc = new ScoringOverrideService({ requireDualReview: true, maxTtlMs: 3_600_000 });
    const now = 1_700_000_000_000;

    const proposed = svc.proposeOverride({
      overrideId: 'ovr-1',
      borrowerId: 'user-1',
      scope: 'loan_decision',
      sourceScore: 620,
      overrideScore: 680,
      reasonCode: 'MANUAL_REMITTANCE_VERIFIED',
      rationale: 'Verified off-chain bank receipts',
      proposedBy: 'analyst-1',
      ttlMs: 60_000,
      nowMs: now,
    });
    expect(proposed.status).toBe('pending_review');

    // Self-approval forbidden.
    expect(() => svc.reviewOverride('ovr-1', 'analyst-1', true, now + 1_000)).toThrow(
      'DUAL_REVIEW_SELF_APPROVAL_FORBIDDEN',
    );

    // Second reviewer approves -> active override visible in effective decision.
    const approved = svc.reviewOverride('ovr-1', 'reviewer-2', true, now + 2_000);
    expect(approved.status).toBe('active');
    const activeView = svc.resolveEffectiveDecision('user-1', 'loan_decision', 620, now + 30_000);
    expect(activeView.overrideApplied).toBe(true);
    expect(activeView.sourceScore).toBe(620);
    expect(activeView.effectiveScore).toBe(680);

    // After expiry, override auto-expires and authoritative source score is untouched.
    const expiredView = svc.resolveEffectiveDecision('user-1', 'loan_decision', 620, now + 60_000);
    expect(expiredView.overrideApplied).toBe(false);
    expect(expiredView.sourceScore).toBe(620);
    expect(expiredView.effectiveScore).toBe(620);
    expect(svc.getOverride('ovr-1', now + 60_000)?.status).toBe('expired');
  });

  test('score-change explanation compares adjacent snapshots and redacts restricted factors for borrowers', () => {
    const prev: ScoreSnapshotRecord = {
      snapshotId: 'snap-1',
      borrowerId: 'user-1',
      score: 600,
      policyVersion: 'v1.0',
      modelVersion: 'm1',
      computedAtIso: '2026-01-01T00:00:00.000Z',
      factors: [
        { factorId: 'repayment_history', label: 'On-time repayments', points: 40 },
        {
          factorId: 'fraud_bureau_flag',
          label: 'Internal fraud graph',
          points: -20,
          restrictedSource: true,
          sourceDetail: 'vendor-x-internal-hash',
        },
      ],
    };
    const curr: ScoreSnapshotRecord = {
      snapshotId: 'snap-2',
      borrowerId: 'user-1',
      score: 645,
      policyVersion: 'v1.1',
      modelVersion: 'm2',
      computedAtIso: '2026-02-01T00:00:00.000Z',
      factors: [
        { factorId: 'repayment_history', label: 'On-time repayments', points: 70 },
        {
          factorId: 'fraud_bureau_flag',
          label: 'Internal fraud graph',
          points: -5,
          restrictedSource: true,
          sourceDetail: 'vendor-x-cleared',
        },
      ],
    };

    const borrowerView = explainScoreChange(prev, curr, 'borrower');
    expect(borrowerView.totalDelta).toBe(45);
    expect(borrowerView.policyChanged).toBe(true);
    expect(borrowerView.modelVersionChanged).toBe(true);
    expect(borrowerView.preservedPreviousSnapshot.snapshotId).toBe('snap-1');
    const fraudDriver = borrowerView.drivers.find((d) => d.factorId === 'fraud_bureau_flag');
    expect(fraudDriver?.redacted).toBe(true);
    expect(fraudDriver?.sourceDetail).toBeUndefined();

    const reviewerView = explainScoreChange(prev, curr, 'reviewer');
    const fraudReviewer = reviewerView.drivers.find((d) => d.factorId === 'fraud_bureau_flag');
    expect(fraudReviewer?.redacted).toBe(false);
    expect(fraudReviewer?.sourceDetail).toBe('vendor-x-cleared');
  });

  test('borrower export enforces authentication, pagination, schema version, and redaction', () => {
    expect(() =>
      buildBorrowerScoreExport({
        requesterUserId: 'other-user',
        requesterRole: 'borrower',
        borrowerUserId: 'user-1',
        cursor: 0,
        limit: 10,
        evidence: [],
        decisions: [],
        exportedAtIso: '2026-02-02T00:00:00.000Z',
      }),
    ).toThrow('FORBIDDEN_BORROWER_EXPORT');

    const bundle = buildBorrowerScoreExport({
      requesterUserId: 'user-1',
      requesterRole: 'borrower',
      borrowerUserId: 'user-1',
      cursor: 0,
      limit: 1,
      evidence: [
        {
          evidenceId: 'ev-1',
          category: 'remittance',
          verified: true,
          capturedAtIso: '2026-01-15T00:00:00.000Z',
          restrictedInternalPayload: 'SECRET_BUREAU_TOKEN',
          publicSummary: '3 verified monthly transfers',
        },
      ],
      decisions: [
        {
          decisionId: 'dec-1',
          snapshotId: 'snap-1',
          score: 645,
          reasonCodes: ['ON_TIME_REPAYMENT'],
          correctionStatus: 'applied',
          decidedAtIso: '2026-02-01T00:00:00.000Z',
        },
        {
          decisionId: 'dec-2',
          snapshotId: 'snap-2',
          score: 660,
          reasonCodes: ['REMITTANCE_CONSISTENCY'],
          correctionStatus: 'none',
          decidedAtIso: '2026-02-02T00:00:00.000Z',
        },
      ],
      exportedAtIso: '2026-02-02T01:00:00.000Z',
    });

    expect(bundle.schemaVersion).toBe(BORROWER_EXPORT_SCHEMA_VERSION);
    expect(bundle.decisions).toHaveLength(1);
    expect(bundle.pagination.nextCursor).toBe(1);
    expect(bundle.evidence[0]?.redactedFields).toEqual(['restrictedInternalPayload']);
    expect(JSON.stringify(bundle)).not.toContain('SECRET_BUREAU_TOKEN');
  });
});
