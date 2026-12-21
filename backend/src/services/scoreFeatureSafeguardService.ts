import type { ScoreReasonCode } from './scoreReasonLocalizationService.js';

export type FeatureFreshness = 'fresh' | 'stale' | 'unavailable';
export type FeatureVerification = 'verified' | 'partially_verified' | 'unverified';

export interface RawScoreFeature {
  featureId: string;
  rawPoints: number;
  freshness: FeatureFreshness;
  verification: FeatureVerification;
}

export interface EvaluatedFeatureResult {
  featureId: string;
  rawPoints: number;
  appliedPoints: number;
  freshness: FeatureFreshness;
  verification: FeatureVerification;
  fallbackReason?: ScoreReasonCode;
}

export interface FeatureSafeguardSummary {
  totalAppliedPoints: number;
  evaluated: EvaluatedFeatureResult[];
  fallbackReasons: ScoreReasonCode[];
}

export interface FeatureSafeguardPolicy {
  staleDampingBps: number;
  partiallyVerifiedMaxPositivePoints: number;
}

export const DEFAULT_FEATURE_SAFEGUARD_POLICY: FeatureSafeguardPolicy = {
  staleDampingBps: 5_000, // 50% weight for stale features
  partiallyVerifiedMaxPositivePoints: 25,
};

/**
 * Evaluate score features with explicit safeguards:
 * - `unavailable` evidence is strictly neutral (`0` points) — never penalized.
 * - `unverified` evidence is excluded (`0` points) with `FEATURE_UNVERIFIED_EXCLUDED`.
 * - `stale` evidence is damped using exact integer basis-point arithmetic.
 * - `partially_verified` positive signals are capped to limit unverified inflation.
 */
export function evaluateFeaturesWithSafeguards(
  features: ReadonlyArray<RawScoreFeature>,
  policy: Partial<FeatureSafeguardPolicy> = {},
): FeatureSafeguardSummary {
  const cfg: FeatureSafeguardPolicy = { ...DEFAULT_FEATURE_SAFEGUARD_POLICY, ...policy };
  if (
    !Number.isInteger(cfg.staleDampingBps) ||
    cfg.staleDampingBps < 0 ||
    cfg.staleDampingBps > 10_000
  ) {
    throw new Error('INVALID_STALE_DAMPING_BPS');
  }

  const evaluated: EvaluatedFeatureResult[] = [];
  const fallbackReasons: ScoreReasonCode[] = [];
  let totalAppliedPoints = 0;

  for (const feature of features) {
    if (!Number.isInteger(feature.rawPoints)) {
      throw new Error(`FEATURE_POINTS_MUST_BE_INTEGER:${feature.featureId}`);
    }

    if (feature.freshness === 'unavailable') {
      const reason: ScoreReasonCode = 'FEATURE_UNAVAILABLE_NEUTRAL';
      fallbackReasons.push(reason);
      evaluated.push({
        featureId: feature.featureId,
        rawPoints: feature.rawPoints,
        appliedPoints: 0,
        freshness: feature.freshness,
        verification: feature.verification,
        fallbackReason: reason,
      });
      continue;
    }

    if (feature.verification === 'unverified') {
      const reason: ScoreReasonCode = 'FEATURE_UNVERIFIED_EXCLUDED';
      fallbackReasons.push(reason);
      evaluated.push({
        featureId: feature.featureId,
        rawPoints: feature.rawPoints,
        appliedPoints: 0,
        freshness: feature.freshness,
        verification: feature.verification,
        fallbackReason: reason,
      });
      continue;
    }

    let applied = feature.rawPoints;
    let fallbackReason: ScoreReasonCode | undefined;

    if (feature.freshness === 'stale') {
      applied = Math.trunc((applied * cfg.staleDampingBps) / 10_000);
      fallbackReason = 'FEATURE_STALE_DAMPED';
      fallbackReasons.push(fallbackReason);
    }

    if (
      feature.verification === 'partially_verified' &&
      applied > cfg.partiallyVerifiedMaxPositivePoints
    ) {
      applied = cfg.partiallyVerifiedMaxPositivePoints;
      fallbackReason = 'FEATURE_PARTIALLY_VERIFIED_CAPPED';
      fallbackReasons.push(fallbackReason);
    }

    totalAppliedPoints += applied;
    evaluated.push({
      featureId: feature.featureId,
      rawPoints: feature.rawPoints,
      appliedPoints: applied,
      freshness: feature.freshness,
      verification: feature.verification,
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    });
  }

  return {
    totalAppliedPoints,
    evaluated,
    fallbackReasons,
  };
}
