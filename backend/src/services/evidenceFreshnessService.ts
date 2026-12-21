/**
 * Source-type evidence freshness policy & deterministic evaluator (#664).
 *
 * Enforces explicit freshness windows per evidence source type, produces
 * deterministic stale-evidence outcomes, and exposes the effective policy
 * to scoring, operator review, and audit records.
 */

import { AppError } from '../errors/AppError.js';

export const FRESHNESS_POLICY_VERSION = '2026-12-01.v1';

export const EVIDENCE_SOURCE_TYPES = [
  'stellar_horizon',
  'soroban_rpc',
  'anchor_sep24',
  'bank_rail',
  'mobile_money',
  'webhook_provider',
] as const;

export type EvidenceSourceType = (typeof EVIDENCE_SOURCE_TYPES)[number];

export const STALE_OUTCOMES = ['reject', 'downgrade_to_provisional', 'require_review'] as const;

export type StaleEvidenceOutcome = (typeof STALE_OUTCOMES)[number];

export type FreshnessStatus = 'fresh' | 'stale' | 'invalid_future_timestamp';

export type EffectiveFreshnessOutcome = 'accept' | StaleEvidenceOutcome;

export interface SourceFreshnessPolicy {
  policyVersion: string;
  sourceType: EvidenceSourceType;
  maxAgeSeconds: number;
  clockSkewToleranceSeconds: number;
  staleOutcome: StaleEvidenceOutcome;
  description: string;
}

export interface FreshnessEvaluation {
  policyVersion: string;
  sourceType: EvidenceSourceType;
  maxAgeSeconds: number;
  staleOutcome: StaleEvidenceOutcome;
  ageSeconds: number;
  observedAt: string;
  evaluatedAt: string;
  freshnessStatus: FreshnessStatus;
  effectiveOutcome: EffectiveFreshnessOutcome;
  eligibleForScoring: boolean;
}

export const FRESHNESS_POLICY_REGISTRY: Record<EvidenceSourceType, SourceFreshnessPolicy> = {
  stellar_horizon: {
    policyVersion: FRESHNESS_POLICY_VERSION,
    sourceType: 'stellar_horizon',
    maxAgeSeconds: 300,
    clockSkewToleranceSeconds: 60,
    staleOutcome: 'reject',
    description: 'On-chain Horizon ledger observations expire after 5 minutes.',
  },
  soroban_rpc: {
    policyVersion: FRESHNESS_POLICY_VERSION,
    sourceType: 'soroban_rpc',
    maxAgeSeconds: 300,
    clockSkewToleranceSeconds: 60,
    staleOutcome: 'reject',
    description: 'Soroban RPC contract event observations expire after 5 minutes.',
  },
  anchor_sep24: {
    policyVersion: FRESHNESS_POLICY_VERSION,
    sourceType: 'anchor_sep24',
    maxAgeSeconds: 3600,
    clockSkewToleranceSeconds: 60,
    staleOutcome: 'require_review',
    description: 'SEP-24 anchor settlement proofs older than 1 hour require operator review.',
  },
  bank_rail: {
    policyVersion: FRESHNESS_POLICY_VERSION,
    sourceType: 'bank_rail',
    maxAgeSeconds: 86400,
    clockSkewToleranceSeconds: 120,
    staleOutcome: 'require_review',
    description: 'Bank rail settlement proofs older than 24 hours require operator review.',
  },
  mobile_money: {
    policyVersion: FRESHNESS_POLICY_VERSION,
    sourceType: 'mobile_money',
    maxAgeSeconds: 7200,
    clockSkewToleranceSeconds: 60,
    staleOutcome: 'require_review',
    description: 'Mobile money payout proofs older than 2 hours require operator review.',
  },
  webhook_provider: {
    policyVersion: FRESHNESS_POLICY_VERSION,
    sourceType: 'webhook_provider',
    maxAgeSeconds: 1800,
    clockSkewToleranceSeconds: 60,
    staleOutcome: 'downgrade_to_provisional',
    description: 'Inbound provider webhooks older than 30 minutes are downgraded to provisional.',
  },
};

export function assertValidSourceType(
  sourceType: string,
): asserts sourceType is EvidenceSourceType {
  if (!EVIDENCE_SOURCE_TYPES.includes(sourceType as EvidenceSourceType)) {
    throw AppError.badRequest(
      `Unsupported evidence source type: ${sourceType}. Allowed: ${EVIDENCE_SOURCE_TYPES.join(', ')}`,
    );
  }
}

export function getFreshnessPolicy(sourceType: EvidenceSourceType): SourceFreshnessPolicy {
  assertValidSourceType(sourceType);
  return FRESHNESS_POLICY_REGISTRY[sourceType];
}

export function listFreshnessPolicies(): SourceFreshnessPolicy[] {
  return EVIDENCE_SOURCE_TYPES.map((sourceType) => FRESHNESS_POLICY_REGISTRY[sourceType]);
}

export interface EvaluateFreshnessInput {
  sourceType: EvidenceSourceType;
  observedAt: Date | string;
  evaluatedAt?: Date | string;
  policyOverride?: Partial<Pick<SourceFreshnessPolicy, 'maxAgeSeconds' | 'staleOutcome'>>;
}

/**
 * Deterministically evaluate evidence freshness against the source-type policy.
 */
export function evaluateEvidenceFreshness(input: EvaluateFreshnessInput): FreshnessEvaluation {
  const basePolicy = getFreshnessPolicy(input.sourceType);
  const policy: SourceFreshnessPolicy = {
    ...basePolicy,
    maxAgeSeconds: input.policyOverride?.maxAgeSeconds ?? basePolicy.maxAgeSeconds,
    staleOutcome: input.policyOverride?.staleOutcome ?? basePolicy.staleOutcome,
  };

  const observedDate =
    input.observedAt instanceof Date ? input.observedAt : new Date(input.observedAt);
  if (Number.isNaN(observedDate.getTime())) {
    throw AppError.badRequest('Invalid observedAt timestamp');
  }

  const evaluatedDate = input.evaluatedAt
    ? input.evaluatedAt instanceof Date
      ? input.evaluatedAt
      : new Date(input.evaluatedAt)
    : new Date();
  if (Number.isNaN(evaluatedDate.getTime())) {
    throw AppError.badRequest('Invalid evaluatedAt timestamp');
  }

  const deltaSeconds = Math.floor((evaluatedDate.getTime() - observedDate.getTime()) / 1000);

  if (deltaSeconds < -policy.clockSkewToleranceSeconds) {
    return {
      policyVersion: policy.policyVersion,
      sourceType: policy.sourceType,
      maxAgeSeconds: policy.maxAgeSeconds,
      staleOutcome: policy.staleOutcome,
      ageSeconds: deltaSeconds,
      observedAt: observedDate.toISOString(),
      evaluatedAt: evaluatedDate.toISOString(),
      freshnessStatus: 'invalid_future_timestamp',
      effectiveOutcome: 'reject',
      eligibleForScoring: false,
    };
  }

  const ageSeconds = Math.max(0, deltaSeconds);
  const isFresh = ageSeconds <= policy.maxAgeSeconds;

  return {
    policyVersion: policy.policyVersion,
    sourceType: policy.sourceType,
    maxAgeSeconds: policy.maxAgeSeconds,
    staleOutcome: policy.staleOutcome,
    ageSeconds,
    observedAt: observedDate.toISOString(),
    evaluatedAt: evaluatedDate.toISOString(),
    freshnessStatus: isFresh ? 'fresh' : 'stale',
    effectiveOutcome: isFresh ? 'accept' : policy.staleOutcome,
    eligibleForScoring: isFresh,
  };
}
