export type OverrideScope = 'loan_decision' | 'credit_limit' | 'rate_tier';

export type OverrideStatus = 'pending_review' | 'active' | 'expired' | 'revoked' | 'rejected';

export interface HumanOverridePolicy {
  requireDualReview: boolean;
  maxTtlMs: number;
  maxScoreDelta: number;
}

export interface HumanOverrideRecord {
  overrideId: string;
  borrowerId: string;
  scope: OverrideScope;
  sourceScore: number;
  overrideScore: number;
  reasonCode: string;
  rationale: string;
  proposedBy: string;
  reviewedBy?: string;
  status: OverrideStatus;
  createdAtMs: number;
  expiresAtMs: number;
  decidedAtMs?: number;
}

export interface ProposeOverrideInput {
  overrideId: string;
  borrowerId: string;
  scope: OverrideScope;
  sourceScore: number;
  overrideScore: number;
  reasonCode: string;
  rationale: string;
  proposedBy: string;
  ttlMs: number;
  nowMs: number;
}

export interface EffectiveDecisionView {
  borrowerId: string;
  scope: OverrideScope;
  sourceScore: number;
  effectiveScore: number;
  overrideApplied: boolean;
  overrideId?: string;
  overrideReasonCode?: string;
  overrideExpiresAtMs?: number;
}

export const DEFAULT_OVERRIDE_POLICY: HumanOverridePolicy = {
  requireDualReview: true,
  maxTtlMs: 7 * 24 * 60 * 60 * 1000,
  maxScoreDelta: 100,
};

export class ScoringOverrideService {
  private readonly records = new Map<string, HumanOverrideRecord>();
  private readonly policy: HumanOverridePolicy;

  constructor(policy: Partial<HumanOverridePolicy> = {}) {
    this.policy = { ...DEFAULT_OVERRIDE_POLICY, ...policy };
  }

  proposeOverride(input: ProposeOverrideInput): HumanOverrideRecord {
    if (!input.overrideId.trim() || !input.borrowerId.trim() || !input.proposedBy.trim()) {
      throw new Error('INVALID_OVERRIDE_ACTORS');
    }
    if (!input.reasonCode.trim() || !input.rationale.trim()) {
      throw new Error('OVERRIDE_REASON_REQUIRED');
    }
    if (!Number.isInteger(input.sourceScore) || !Number.isInteger(input.overrideScore)) {
      throw new Error('SCORES_MUST_BE_EXACT_INTEGERS');
    }
    if (input.overrideScore < 300 || input.overrideScore > 850) {
      throw new Error('OVERRIDE_SCORE_OUT_OF_RANGE');
    }
    if (Math.abs(input.overrideScore - input.sourceScore) > this.policy.maxScoreDelta) {
      throw new Error('OVERRIDE_DELTA_EXCEEDS_POLICY');
    }
    if (input.ttlMs <= 0 || input.ttlMs > this.policy.maxTtlMs) {
      throw new Error('OVERRIDE_TTL_OUT_OF_RANGE');
    }
    if (this.records.has(input.overrideId)) {
      throw new Error('OVERRIDE_ALREADY_EXISTS');
    }

    const status: OverrideStatus = this.policy.requireDualReview ? 'pending_review' : 'active';
    const record: HumanOverrideRecord = {
      overrideId: input.overrideId,
      borrowerId: input.borrowerId,
      scope: input.scope,
      sourceScore: input.sourceScore,
      overrideScore: input.overrideScore,
      reasonCode: input.reasonCode.trim(),
      rationale: input.rationale.trim(),
      proposedBy: input.proposedBy,
      status,
      createdAtMs: input.nowMs,
      expiresAtMs: input.nowMs + input.ttlMs,
      ...(status === 'active' ? { decidedAtMs: input.nowMs } : {}),
    };
    this.records.set(record.overrideId, record);
    return { ...record };
  }

  reviewOverride(
    overrideId: string,
    reviewerId: string,
    approve: boolean,
    nowMs: number,
  ): HumanOverrideRecord {
    const existing = this.records.get(overrideId);
    if (!existing) {
      throw new Error('OVERRIDE_NOT_FOUND');
    }
    if (existing.status !== 'pending_review') {
      throw new Error('OVERRIDE_NOT_PENDING_REVIEW');
    }
    if (nowMs >= existing.expiresAtMs) {
      existing.status = 'expired';
      throw new Error('OVERRIDE_EXPIRED');
    }
    if (reviewerId === existing.proposedBy) {
      throw new Error('DUAL_REVIEW_SELF_APPROVAL_FORBIDDEN');
    }

    existing.reviewedBy = reviewerId;
    existing.decidedAtMs = nowMs;
    existing.status = approve ? 'active' : 'rejected';
    return { ...existing };
  }

  revokeOverride(overrideId: string, nowMs: number): HumanOverrideRecord {
    const existing = this.records.get(overrideId);
    if (!existing) {
      throw new Error('OVERRIDE_NOT_FOUND');
    }
    if (existing.status === 'expired' || nowMs >= existing.expiresAtMs) {
      existing.status = 'expired';
      return { ...existing };
    }
    existing.status = 'revoked';
    existing.decidedAtMs = nowMs;
    return { ...existing };
  }

  /**
   * Resolve the effective decision score without ever mutating the authoritative source score.
   * Automatically expires elapsed overrides on read.
   */
  resolveEffectiveDecision(
    borrowerId: string,
    scope: OverrideScope,
    authoritativeSourceScore: number,
    nowMs: number,
  ): EffectiveDecisionView {
    let latestActive: HumanOverrideRecord | undefined;
    for (const rec of this.records.values()) {
      if (rec.borrowerId !== borrowerId || rec.scope !== scope) continue;
      if (rec.status === 'active' && nowMs >= rec.expiresAtMs) {
        rec.status = 'expired';
      }
      if (rec.status === 'active') {
        if (!latestActive || rec.createdAtMs >= latestActive.createdAtMs) {
          latestActive = rec;
        }
      }
    }

    if (!latestActive) {
      return {
        borrowerId,
        scope,
        sourceScore: authoritativeSourceScore,
        effectiveScore: authoritativeSourceScore,
        overrideApplied: false,
      };
    }

    return {
      borrowerId,
      scope,
      sourceScore: authoritativeSourceScore,
      effectiveScore: latestActive.overrideScore,
      overrideApplied: true,
      overrideId: latestActive.overrideId,
      overrideReasonCode: latestActive.reasonCode,
      overrideExpiresAtMs: latestActive.expiresAtMs,
    };
  }

  getOverride(overrideId: string, nowMs: number): HumanOverrideRecord | undefined {
    const rec = this.records.get(overrideId);
    if (!rec) return undefined;
    if (rec.status === 'active' && nowMs >= rec.expiresAtMs) {
      rec.status = 'expired';
    }
    return { ...rec };
  }
}
