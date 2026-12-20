/**
 * Tests for evidenceFreshnessService (#664).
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

jest.unstable_mockModule('../../errors/AppError.js', () => ({ AppError: MockAppError }));

const {
  FRESHNESS_POLICY_VERSION,
  EVIDENCE_SOURCE_TYPES,
  evaluateEvidenceFreshness,
  getFreshnessPolicy,
  listFreshnessPolicies,
} = await import('../evidenceFreshnessService.js');

describe('evidenceFreshnessService (#664)', () => {
  it('exposes policies for every supported source type', () => {
    const policies = listFreshnessPolicies();
    expect(policies).toHaveLength(EVIDENCE_SOURCE_TYPES.length);
    for (const st of EVIDENCE_SOURCE_TYPES) {
      const policy = getFreshnessPolicy(st);
      expect(policy.policyVersion).toBe(FRESHNESS_POLICY_VERSION);
      expect(policy.maxAgeSeconds).toBeGreaterThan(0);
    }
  });

  it('accepts evidence at exact maxAgeSeconds boundary and marks it eligible for scoring', () => {
    const evaluatedAt = new Date('2026-12-01T12:05:00.000Z');
    const observedAt = new Date('2026-12-01T12:00:00.000Z'); // 300s (stellar_horizon limit = 300s)

    const result = evaluateEvidenceFreshness({
      sourceType: 'stellar_horizon',
      observedAt,
      evaluatedAt,
    });

    expect(result.freshnessStatus).toBe('fresh');
    expect(result.effectiveOutcome).toBe('accept');
    expect(result.eligibleForScoring).toBe(true);
    expect(result.ageSeconds).toBe(300);
    expect(result.policyVersion).toBe(FRESHNESS_POLICY_VERSION);
  });

  it('enforces deterministic stale-evidence outcomes per source type', () => {
    const evaluatedAt = new Date('2026-12-01T14:00:00.000Z');

    // stellar_horizon: 301s -> reject
    const horizonStale = evaluateEvidenceFreshness({
      sourceType: 'stellar_horizon',
      observedAt: new Date(evaluatedAt.getTime() - 301 * 1000),
      evaluatedAt,
    });
    expect(horizonStale.freshnessStatus).toBe('stale');
    expect(horizonStale.effectiveOutcome).toBe('reject');
    expect(horizonStale.eligibleForScoring).toBe(false);

    // webhook_provider: 1801s -> downgrade_to_provisional
    const webhookStale = evaluateEvidenceFreshness({
      sourceType: 'webhook_provider',
      observedAt: new Date(evaluatedAt.getTime() - 1801 * 1000),
      evaluatedAt,
    });
    expect(webhookStale.freshnessStatus).toBe('stale');
    expect(webhookStale.effectiveOutcome).toBe('downgrade_to_provisional');
    expect(webhookStale.eligibleForScoring).toBe(false);

    // anchor_sep24: 3601s -> require_review
    const anchorStale = evaluateEvidenceFreshness({
      sourceType: 'anchor_sep24',
      observedAt: new Date(evaluatedAt.getTime() - 3601 * 1000),
      evaluatedAt,
    });
    expect(anchorStale.freshnessStatus).toBe('stale');
    expect(anchorStale.effectiveOutcome).toBe('require_review');
    expect(anchorStale.eligibleForScoring).toBe(false);
  });

  it('rejects future timestamps beyond clock-skew tolerance', () => {
    const evaluatedAt = new Date('2026-12-01T12:00:00.000Z');
    const observedAt = new Date('2026-12-01T12:05:00.000Z'); // 300s in future

    const result = evaluateEvidenceFreshness({
      sourceType: 'bank_rail',
      observedAt,
      evaluatedAt,
    });

    expect(result.freshnessStatus).toBe('invalid_future_timestamp');
    expect(result.effectiveOutcome).toBe('reject');
    expect(result.eligibleForScoring).toBe(false);
  });
});
