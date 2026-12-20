import { createHash } from 'node:crypto';
import type { SimulatedBorrowerOutcome } from './scoringPolicySimulatorService.js';

export interface CohortValidationThresholds {
  approvedCohorts: ReadonlyArray<string>;
  minSampleSize: number;
  minPrivacyCellCount: number;
  /** Minimum post-policy approval-rate ratio vs reference cohort in bps (e.g. 8000 = 80%). */
  minDisparateImpactRatioBps: number;
}

export interface CohortMetrics {
  cohortId: string;
  sampleSize: number;
  suppressedForPrivacy: boolean;
  preApprovalRateBps: number | null;
  postApprovalRateBps: number | null;
  approvalDeltaBps: number | null;
  disparateImpactRatioBps: number | null;
  passed: boolean;
  failureReasons: string[];
}

export interface CohortSignOffRecord {
  signedBy: string;
  signedAtIso: string;
  notes: string;
}

export interface CohortPolicyValidationReport {
  reportId: string;
  candidatePolicyVersion: string;
  deterministicDigest: string;
  allChecksPassed: boolean;
  cohorts: CohortMetrics[];
  signOff?: CohortSignOffRecord;
}

export function evaluatePolicyAgainstCohorts(params: {
  reportId: string;
  candidatePolicyVersion: string;
  outcomes: ReadonlyArray<SimulatedBorrowerOutcome>;
  thresholds: CohortValidationThresholds;
}): CohortPolicyValidationReport {
  const approvedSet = new Set(params.thresholds.approvedCohorts);
  const grouped = new Map<string, SimulatedBorrowerOutcome[]>();

  for (const outcome of params.outcomes) {
    if (!approvedSet.has(outcome.cohortId)) {
      throw new Error(`UNAPPROVED_COHORT:${outcome.cohortId}`);
    }
    const list = grouped.get(outcome.cohortId) ?? [];
    list.push(outcome);
    grouped.set(outcome.cohortId, list);
  }

  // First pass: compute raw approval rates to determine the highest reference rate.
  const rawRates = new Map<string, { preBps: number; postBps: number; n: number; suppressed: boolean }>();
  let maxPostRateBps = 0;

  for (const cohortId of [...params.thresholds.approvedCohorts].sort()) {
    const items = grouped.get(cohortId) ?? [];
    const n = items.length;
    const preApproved = items.filter((o) => o.baselineEligible).length;
    const postApproved = items.filter((o) => o.simulatedEligible).length;
    const suppressed =
      n < params.thresholds.minPrivacyCellCount ||
      (postApproved > 0 && postApproved < params.thresholds.minPrivacyCellCount);
    const preBps = n > 0 ? Math.trunc((preApproved * 10_000) / n) : 0;
    const postBps = n > 0 ? Math.trunc((postApproved * 10_000) / n) : 0;
    rawRates.set(cohortId, { preBps, postBps, n, suppressed });
    if (!suppressed && n >= params.thresholds.minSampleSize && postBps > maxPostRateBps) {
      maxPostRateBps = postBps;
    }
  }

  const cohorts: CohortMetrics[] = [];
  let allChecksPassed = true;

  for (const cohortId of [...params.thresholds.approvedCohorts].sort()) {
    const stat = rawRates.get(cohortId);
    const n = stat?.n ?? 0;
    const suppressed = stat?.suppressed ?? true;
    const failureReasons: string[] = [];

    if (n < params.thresholds.minSampleSize) {
      failureReasons.push('INSUFFICIENT_SAMPLE_SIZE');
    }
    if (suppressed) {
      failureReasons.push('PRIVACY_CELL_SUPPRESSED');
    }

    let ratioBps: number | null = null;
    if (!suppressed && stat && maxPostRateBps > 0) {
      ratioBps = Math.trunc((stat.postBps * 10_000) / maxPostRateBps);
      if (ratioBps < params.thresholds.minDisparateImpactRatioBps) {
        failureReasons.push('DISPARATE_IMPACT_BELOW_THRESHOLD');
      }
    }

    const passed = failureReasons.length === 0;
    if (!passed) allChecksPassed = false;

    cohorts.push({
      cohortId,
      sampleSize: n,
      suppressedForPrivacy: suppressed,
      preApprovalRateBps: suppressed ? null : (stat?.preBps ?? 0),
      postApprovalRateBps: suppressed ? null : (stat?.postBps ?? 0),
      approvalDeltaBps: suppressed || !stat ? null : stat.postBps - stat.preBps,
      disparateImpactRatioBps: ratioBps,
      passed,
      failureReasons,
    });
  }

  const digestPayload = JSON.stringify({
    candidatePolicyVersion: params.candidatePolicyVersion,
    cohorts,
  });
  const deterministicDigest = createHash('sha256').update(digestPayload).digest('hex');

  return {
    reportId: params.reportId,
    candidatePolicyVersion: params.candidatePolicyVersion,
    deterministicDigest,
    allChecksPassed,
    cohorts,
  };
}

export function recordCohortValidationSignOff(
  report: CohortPolicyValidationReport,
  signOff: CohortSignOffRecord,
): CohortPolicyValidationReport {
  if (!report.allChecksPassed) {
    throw new Error('CANNOT_SIGN_OFF_FAILED_COHORT_REPORT');
  }
  if (!signOff.signedBy.trim() || !signOff.notes.trim()) {
    throw new Error('INVALID_SIGN_OFF_DETAILS');
  }
  return {
    ...report,
    signOff: { ...signOff },
  };
}

export function canActivateScoringPolicy(report: CohortPolicyValidationReport): boolean {
  return report.allChecksPassed && report.signOff !== undefined;
}
