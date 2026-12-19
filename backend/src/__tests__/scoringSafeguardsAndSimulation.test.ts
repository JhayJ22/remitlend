import { localizeReasonCodes } from '../services/scoreReasonLocalizationService.js';
import { evaluateFeaturesWithSafeguards } from '../services/scoreFeatureSafeguardService.js';
import {
  runIsolatedPolicySimulation,
  type ImmutableHistoricalSnapshot,
} from '../services/scoringPolicySimulatorService.js';
import {
  canActivateScoringPolicy,
  evaluatePolicyAgainstCohorts,
  recordCohortValidationSignOff,
} from '../services/cohortPolicyValidationService.js';

describe('Scoring localization, feature safeguards, isolated simulator, and cohort validation (#701, #702, #704, #706)', () => {
  test('reason-code localization keeps stable machine identifiers and falls back safely', () => {
    const en = localizeReasonCodes(['ON_TIME_REPAYMENT', 'FEATURE_UNAVAILABLE_NEUTRAL'], 'en-US');
    const es = localizeReasonCodes(['ON_TIME_REPAYMENT', 'FEATURE_UNAVAILABLE_NEUTRAL'], 'es-MX');
    const unknown = localizeReasonCodes(['POLICY_THRESHOLD_NOT_MET'], 'de-DE');

    expect(en.map((r) => r.code)).toEqual(es.map((r) => r.code));
    expect(es[0]?.locale).toBe('es');
    expect(es[0]?.label).not.toBe(en[0]?.label);
    expect(unknown[0]?.locale).toBe('en');
    expect(unknown[0]?.fallbackUsed).toBe(true);
  });

  test('feature safeguards treat unavailable evidence neutrally and emit measurable fallback reason codes', () => {
    const summary = evaluateFeaturesWithSafeguards([
      {
        featureId: 'remittance_inflow',
        rawPoints: -40,
        freshness: 'unavailable',
        verification: 'verified',
      },
      {
        featureId: 'repayment_history',
        rawPoints: 60,
        freshness: 'stale',
        verification: 'verified',
      },
      {
        featureId: 'income_attestation',
        rawPoints: 50,
        freshness: 'fresh',
        verification: 'partially_verified',
      },
      {
        featureId: 'self_reported_assets',
        rawPoints: 30,
        freshness: 'fresh',
        verification: 'unverified',
      },
    ]);

    // 0 (unavailable neutral) + 30 (60 * 50% stale) + 25 (capped partially verified) + 0 (unverified) = 55
    expect(summary.totalAppliedPoints).toBe(55);
    expect(summary.fallbackReasons).toEqual([
      'FEATURE_UNAVAILABLE_NEUTRAL',
      'FEATURE_STALE_DAMPED',
      'FEATURE_PARTIALLY_VERIFIED_CAPPED',
      'FEATURE_UNVERIFIED_EXCLUDED',
    ]);
  });

  test('policy simulator rejects production execution and labels isolated simulation outputs', () => {
    const snapshots: ImmutableHistoricalSnapshot[] = [
      Object.freeze({
        snapshotId: 's1',
        borrowerId: 'b1',
        cohortId: 'cohort_a',
        baselineScore: 600,
        featureValues: Object.freeze({ remittance: 100 }),
      }),
    ];

    expect(() =>
      runIsolatedPolicySimulation({
        simulationId: 'sim-prod',
        environment: 'production',
        baselineMinEligibleScore: 600,
        candidatePolicy: {
          policyVersion: 'v2.0',
          baseScore: 550,
          minEligibleScore: 600,
          featureWeightsBps: { remittance: 10_000 },
        },
        snapshots,
      }),
    ).toThrow('SIMULATOR_DISALLOWED_IN_PRODUCTION');

    const report = runIsolatedPolicySimulation({
      simulationId: 'sim-1',
      environment: 'sandbox',
      baselineMinEligibleScore: 600,
      candidatePolicy: {
        policyVersion: 'v2.0',
        baseScore: 550,
        minEligibleScore: 600,
        featureWeightsBps: { remittance: 10_000 },
      },
      snapshots,
    });

    expect(report.isSimulation).toBe(true);
    expect(report.outcomes[0]?.simulatedScore).toBe(650);
    expect(snapshots[0]?.baselineScore).toBe(600);
  });

  test('cohort validation enforces sample size, privacy suppression, disparate impact, and sign-off', () => {
    const snapshots: ImmutableHistoricalSnapshot[] = [];
    for (let i = 0; i < 10; i++) {
      snapshots.push({
        snapshotId: `a-${i}`,
        borrowerId: `ba-${i}`,
        cohortId: 'cohort_a',
        baselineScore: 620,
        featureValues: { remittance: 100 },
      });
      snapshots.push({
        snapshotId: `b-${i}`,
        borrowerId: `bb-${i}`,
        cohortId: 'cohort_b',
        baselineScore: 620,
        featureValues: { remittance: 95 },
      });
    }

    const sim = runIsolatedPolicySimulation({
      simulationId: 'sim-fairness',
      environment: 'staging',
      baselineMinEligibleScore: 600,
      candidatePolicy: {
        policyVersion: 'v2.1',
        baseScore: 550,
        minEligibleScore: 600,
        featureWeightsBps: { remittance: 10_000 },
      },
      snapshots,
    });

    const report = evaluatePolicyAgainstCohorts({
      reportId: 'rep-1',
      candidatePolicyVersion: 'v2.1',
      outcomes: sim.outcomes,
      thresholds: {
        approvedCohorts: ['cohort_a', 'cohort_b'],
        minSampleSize: 10,
        minPrivacyCellCount: 5,
        minDisparateImpactRatioBps: 8_000,
      },
    });

    expect(report.allChecksPassed).toBe(true);
    expect(canActivateScoringPolicy(report)).toBe(false);

    const signed = recordCohortValidationSignOff(report, {
      signedBy: 'risk-lead-1',
      signedAtIso: '2026-02-05T12:00:00.000Z',
      notes: 'Disparate impact ratio 10000 bps across both cohorts',
    });
    expect(canActivateScoringPolicy(signed)).toBe(true);
  });
});
