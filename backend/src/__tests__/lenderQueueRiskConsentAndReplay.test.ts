import { LenderWithdrawalQueueService } from '../services/lenderWithdrawalQueueService.js';
import { LenderRiskAcknowledgementService } from '../services/lenderRiskAcknowledgementService.js';
import { ScoreInputConsentService } from '../services/scoreInputConsentService.js';
import {
  replayStoredDecision,
  signDecisionReviewOutcome,
  type StoredDecisionArtifact,
} from '../services/decisionReplayConsoleService.js';

describe('Withdrawal queue, risk acknowledgement, consent binding, and decision replay (#687, #693, #696, #700)', () => {
  test('queued withdrawals track exact stroop partitions and reconcile finalized events idempotently', () => {
    const svc = new LenderWithdrawalQueueService();
    const pos = svc.createWithdrawalPosition({
      positionId: 'wd-1',
      lenderAddress: 'GLENDER1',
      poolId: 'pool-usdc',
      requestedStroops: 1_000_000n,
      immediatelyEligibleStroops: 400_000n,
      delayReason: 'pool_utilization_high',
      ledgerSeq: 100,
    });
    expect(pos.queuedStroops).toBe(600_000n);
    expect(pos.delayReason).toBe('pool_utilization_high');

    const partial = svc.reconcileFinalizedWithdrawEvent({
      txHash: 'tx-1',
      ledgerSeq: 105,
      positionId: 'wd-1',
      settledStroops: 400_000n,
    });
    expect(partial.completedStroops).toBe(400_000n);
    expect(partial.eligibleStroops).toBe(0n);
    expect(partial.queuedStroops).toBe(600_000n);
    expect(partial.status).toBe('partially_completed');

    // Idempotent replay of tx-1 does not double-count.
    const replay = svc.reconcileFinalizedWithdrawEvent({
      txHash: 'tx-1',
      ledgerSeq: 105,
      positionId: 'wd-1',
      settledStroops: 400_000n,
    });
    expect(replay.completedStroops).toBe(400_000n);

    const done = svc.reconcileFinalizedWithdrawEvent({
      txHash: 'tx-2',
      ledgerSeq: 120,
      positionId: 'wd-1',
      settledStroops: 600_000n,
    });
    expect(done.status).toBe('completed');
    expect(done.queuedStroops).toBe(0n);
    expect(done.delayReason).toBe('none');
  });

  test('lender risk acknowledgement requires renewed consent after material disclosure change', () => {
    const svc = new LenderRiskAcknowledgementService();
    const v1 = svc.publishDisclosure({
      poolId: 'pool-usdc',
      materialChange: true,
      publishedAtIso: '2026-01-01T00:00:00.000Z',
      risks: {
        asset: 'USDC issuer freeze risk',
        liquidity: 'High utilization may queue withdrawals',
        oracle: 'Rate oracle staleness fallback',
        smartContract: 'Soroban upgrade timelock governance',
      },
    });

    expect(() => svc.requireValidAcknowledgement('GL1', 'pool-usdc')).toThrow(
      'RISK_ACKNOWLEDGEMENT_REQUIRED',
    );
    svc.recordAcknowledgement({
      lenderAddress: 'GL1',
      poolId: 'pool-usdc',
      version: v1.version,
      digest: v1.digest,
      acknowledgedAtIso: '2026-01-02T00:00:00.000Z',
    });
    expect(svc.hasValidAcknowledgement('GL1', 'pool-usdc')).toBe(true);

    // Non-material typo fix does not invalidate v1 consent.
    svc.publishDisclosure({
      poolId: 'pool-usdc',
      materialChange: false,
      publishedAtIso: '2026-01-10T00:00:00.000Z',
      risks: { ...v1.risks, oracle: 'Rate oracle staleness fallback (clarified)' },
    });
    expect(svc.hasValidAcknowledgement('GL1', 'pool-usdc')).toBe(true);

    // Material change requires renewed consent.
    const v3 = svc.publishDisclosure({
      poolId: 'pool-usdc',
      materialChange: true,
      publishedAtIso: '2026-02-01T00:00:00.000Z',
      risks: { ...v1.risks, liquidity: 'Extended cooldown window to 7 days' },
    });
    expect(() => svc.requireValidAcknowledgement('GL1', 'pool-usdc')).toThrow(
      'RENEWED_RISK_CONSENT_REQUIRED',
    );
    svc.recordAcknowledgement({
      lenderAddress: 'GL1',
      poolId: 'pool-usdc',
      version: v3.version,
      digest: v3.digest,
      acknowledgedAtIso: '2026-02-02T00:00:00.000Z',
    });
    expect(svc.hasValidAcknowledgement('GL1', 'pool-usdc')).toBe(true);
  });

  test('consent service enforces purpose binding and preserves revocation history', () => {
    const svc = new ScoreInputConsentService();
    svc.grantConsent({
      consentId: 'c-1',
      borrowerId: 'u-1',
      sourceCategory: 'remittance_history',
      purpose: 'loan_underwriting',
      grantedAtIso: '2026-01-01T00:00:00.000Z',
    });

    expect(
      svc.assertPurposeBoundConsent('u-1', 'remittance_history', 'loan_underwriting').consentId,
    ).toBe('c-1');
    expect(() =>
      svc.assertPurposeBoundConsent('u-1', 'remittance_history', 'credit_limit_review'),
    ).toThrow('CONSENT_NOT_GRANTED');

    svc.revokeConsent({
      borrowerId: 'u-1',
      consentId: 'c-1',
      revokedAtIso: '2026-02-01T00:00:00.000Z',
      reason: 'borrower_request',
    });
    expect(() =>
      svc.assertPurposeBoundConsent('u-1', 'remittance_history', 'loan_underwriting'),
    ).toThrow('CONSENT_REVOKED');
    expect(svc.getConsentHistory('u-1')[0]?.revokedAtIso).toBe('2026-02-01T00:00:00.000Z');
  });

  test('reviewer console replays decisions deterministically and signs review outcome', () => {
    const artifact: StoredDecisionArtifact = {
      decisionId: 'dec-99',
      borrowerId: 'u-1',
      modelVersion: 'm2.0',
      policyVersion: 'p1.4',
      baseScore: 520,
      minEligibleScore: 600,
      featureInputs: { repayments: 100, remittances: 50 },
      featureWeightsBps: { repayments: 10_000, remittances: 5_000 },
      originalScore: 645,
      originalEligible: true,
    };

    expect(() => replayStoredDecision(artifact, 'borrower')).toThrow('FORBIDDEN_REVIEWER_REPLAY');

    const comparison = replayStoredDecision(artifact, 'reviewer');
    expect(comparison.exactMatch).toBe(true);
    expect(comparison.replayedScore).toBe(645);
    expect(comparison.scoreDrift).toBe(0);

    const signed = signDecisionReviewOutcome({
      reviewId: 'rev-1',
      reviewerId: 'reviewer-7',
      reviewerRole: 'reviewer',
      outcome: 'confirmed',
      notes: 'Exact replay match verified',
      reviewedAtIso: '2026-02-03T00:00:00.000Z',
      comparison,
      signingSecret: 'test-review-hmac-key',
    });
    expect(signed.signatureHex).toHaveLength(64);
  });
});
