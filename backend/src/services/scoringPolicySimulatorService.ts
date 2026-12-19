export type SimulatorEnvironment = 'development' | 'staging' | 'sandbox' | 'production';

export interface ImmutableHistoricalSnapshot {
  readonly snapshotId: string;
  readonly borrowerId: string;
  readonly cohortId: string;
  readonly baselineScore: number;
  readonly featureValues: Readonly<Record<string, number>>;
}

export interface CandidateScoringPolicy {
  policyVersion: string;
  baseScore: number;
  minEligibleScore: number;
  featureWeightsBps: Readonly<Record<string, number>>;
}

export interface SimulatedBorrowerOutcome {
  readonly isSimulation: true;
  readonly snapshotId: string;
  readonly borrowerId: string;
  readonly cohortId: string;
  readonly baselineScore: number;
  readonly simulatedScore: number;
  readonly delta: number;
  readonly baselineEligible: boolean;
  readonly simulatedEligible: boolean;
}

export interface PolicySimulationReport {
  readonly isSimulation: true;
  readonly simulationId: string;
  readonly environment: Exclude<SimulatorEnvironment, 'production'>;
  readonly candidatePolicyVersion: string;
  readonly baselineMinEligibleScore: number;
  readonly totalEvaluated: number;
  readonly approvalsBefore: number;
  readonly approvalsAfter: number;
  readonly outcomes: ReadonlyArray<SimulatedBorrowerOutcome>;
}

function clampScore(value: number): number {
  return Math.max(300, Math.min(850, value));
}

/**
 * Isolated non-production policy simulator (#704).
 * Accepts strictly read-only snapshots, refuses to execute in production, and
 * has zero write handles to live score or eligibility stores.
 */
export function runIsolatedPolicySimulation(params: {
  simulationId: string;
  environment: SimulatorEnvironment;
  baselineMinEligibleScore: number;
  candidatePolicy: CandidateScoringPolicy;
  snapshots: ReadonlyArray<ImmutableHistoricalSnapshot>;
}): PolicySimulationReport {
  if (params.environment === 'production') {
    throw new Error('SIMULATOR_DISALLOWED_IN_PRODUCTION');
  }
  if (!params.simulationId.trim() || !params.candidatePolicy.policyVersion.trim()) {
    throw new Error('INVALID_SIMULATION_METADATA');
  }

  const outcomes: SimulatedBorrowerOutcome[] = [];
  let approvalsBefore = 0;
  let approvalsAfter = 0;

  for (const snap of params.snapshots) {
    let weightedSum = params.candidatePolicy.baseScore;
    for (const [featureKey, weightBps] of Object.entries(
      params.candidatePolicy.featureWeightsBps,
    )) {
      const val = snap.featureValues[featureKey] ?? 0;
      weightedSum += Math.trunc((val * weightBps) / 10_000);
    }

    const simulatedScore = clampScore(weightedSum);
    const baselineEligible = snap.baselineScore >= params.baselineMinEligibleScore;
    const simulatedEligible = simulatedScore >= params.candidatePolicy.minEligibleScore;
    if (baselineEligible) approvalsBefore += 1;
    if (simulatedEligible) approvalsAfter += 1;

    outcomes.push(
      Object.freeze({
        isSimulation: true as const,
        snapshotId: snap.snapshotId,
        borrowerId: snap.borrowerId,
        cohortId: snap.cohortId,
        baselineScore: snap.baselineScore,
        simulatedScore,
        delta: simulatedScore - snap.baselineScore,
        baselineEligible,
        simulatedEligible,
      }),
    );
  }

  return Object.freeze({
    isSimulation: true as const,
    simulationId: params.simulationId,
    environment: params.environment,
    candidatePolicyVersion: params.candidatePolicy.policyVersion,
    baselineMinEligibleScore: params.baselineMinEligibleScore,
    totalEvaluated: outcomes.length,
    approvalsBefore,
    approvalsAfter,
    outcomes: Object.freeze(outcomes),
  });
}
