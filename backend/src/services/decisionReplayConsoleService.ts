import { createHmac } from 'node:crypto';

export type ReviewerRole = 'reviewer' | 'admin' | 'borrower';

export interface StoredDecisionArtifact {
  decisionId: string;
  borrowerId: string;
  modelVersion: string;
  policyVersion: string;
  baseScore: number;
  minEligibleScore: number;
  featureInputs: Readonly<Record<string, number>>;
  featureWeightsBps: Readonly<Record<string, number>>;
  originalScore: number;
  originalEligible: boolean;
}

export interface DecisionReplayComparison {
  decisionId: string;
  modelVersion: string;
  policyVersion: string;
  originalScore: number;
  replayedScore: number;
  scoreDrift: number;
  originalEligible: boolean;
  replayedEligible: boolean;
  exactMatch: boolean;
}

export interface SignedReviewOutcome {
  reviewId: string;
  decisionId: string;
  reviewerId: string;
  outcome: 'confirmed' | 'escalated' | 'remediation_required';
  notes: string;
  reviewedAtIso: string;
  comparison: DecisionReplayComparison;
  signatureHex: string;
}

function clampScore(value: number): number {
  return Math.max(300, Math.min(850, value));
}

export function replayStoredDecision(
  artifact: StoredDecisionArtifact,
  actorRole: ReviewerRole,
): DecisionReplayComparison {
  if (actorRole !== 'reviewer' && actorRole !== 'admin') {
    throw new Error('FORBIDDEN_REVIEWER_REPLAY');
  }

  let acc = artifact.baseScore;
  for (const [key, weightBps] of Object.entries(artifact.featureWeightsBps)) {
    const val = artifact.featureInputs[key] ?? 0;
    acc += Math.trunc((val * weightBps) / 10_000);
  }
  const replayedScore = clampScore(acc);
  const replayedEligible = replayedScore >= artifact.minEligibleScore;

  return {
    decisionId: artifact.decisionId,
    modelVersion: artifact.modelVersion,
    policyVersion: artifact.policyVersion,
    originalScore: artifact.originalScore,
    replayedScore,
    scoreDrift: replayedScore - artifact.originalScore,
    originalEligible: artifact.originalEligible,
    replayedEligible,
    exactMatch:
      replayedScore === artifact.originalScore &&
      replayedEligible === artifact.originalEligible,
  };
}

export function signDecisionReviewOutcome(params: {
  reviewId: string;
  reviewerId: string;
  reviewerRole: ReviewerRole;
  outcome: SignedReviewOutcome['outcome'];
  notes: string;
  reviewedAtIso: string;
  comparison: DecisionReplayComparison;
  signingSecret: string;
}): SignedReviewOutcome {
  if (params.reviewerRole !== 'reviewer' && params.reviewerRole !== 'admin') {
    throw new Error('FORBIDDEN_REVIEWER_SIGN_OFF');
  }
  if (!params.signingSecret.trim() || !params.notes.trim()) {
    throw new Error('INVALID_REVIEW_SIGNING_INPUT');
  }

  const canonical = JSON.stringify({
    reviewId: params.reviewId,
    decisionId: params.comparison.decisionId,
    reviewerId: params.reviewerId,
    outcome: params.outcome,
    reviewedAtIso: params.reviewedAtIso,
    exactMatch: params.comparison.exactMatch,
    replayedScore: params.comparison.replayedScore,
  });
  const signatureHex = createHmac('sha256', params.signingSecret)
    .update(canonical)
    .digest('hex');

  return {
    reviewId: params.reviewId,
    decisionId: params.comparison.decisionId,
    reviewerId: params.reviewerId,
    outcome: params.outcome,
    notes: params.notes,
    reviewedAtIso: params.reviewedAtIso,
    comparison: params.comparison,
    signatureHex,
  };
}
