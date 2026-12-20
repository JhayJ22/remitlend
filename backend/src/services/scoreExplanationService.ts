export type ViewerRole = 'borrower' | 'reviewer' | 'admin';

export interface ScoreFactorContribution {
  factorId: string;
  label: string;
  points: number;
  restrictedSource?: boolean;
  sourceDetail?: string;
}

export interface ScoreSnapshotRecord {
  snapshotId: string;
  borrowerId: string;
  score: number;
  policyVersion: string;
  modelVersion: string;
  computedAtIso: string;
  factors: ReadonlyArray<ScoreFactorContribution>;
}

export type DeltaDriverKind = 'input_change' | 'policy_change' | 'model_version_change';

export interface ScoreChangeDriver {
  kind: DeltaDriverKind;
  factorId: string;
  label: string;
  previousPoints: number;
  currentPoints: number;
  deltaPoints: number;
  sourceDetail?: string;
  redacted: boolean;
}

export interface ScoreChangeExplanation {
  borrowerId: string;
  previousSnapshotId: string;
  currentSnapshotId: string;
  previousScore: number;
  currentScore: number;
  totalDelta: number;
  policyChanged: boolean;
  modelVersionChanged: boolean;
  preservedPreviousSnapshot: {
    snapshotId: string;
    score: number;
    policyVersion: string;
    modelVersion: string;
    computedAtIso: string;
  };
  drivers: ScoreChangeDriver[];
}

export function explainScoreChange(
  previous: ScoreSnapshotRecord,
  current: ScoreSnapshotRecord,
  viewerRole: ViewerRole,
): ScoreChangeExplanation {
  if (previous.borrowerId !== current.borrowerId) {
    throw new Error('SNAPSHOT_BORROWER_MISMATCH');
  }

  const canViewRestricted = viewerRole === 'reviewer' || viewerRole === 'admin';
  const prevMap = new Map<string, ScoreFactorContribution>();
  for (const f of previous.factors) {
    prevMap.set(f.factorId, f);
  }
  const currMap = new Map<string, ScoreFactorContribution>();
  for (const f of current.factors) {
    currMap.set(f.factorId, f);
  }

  const allFactorIds = new Set<string>([...prevMap.keys(), ...currMap.keys()]);
  const drivers: ScoreChangeDriver[] = [];

  for (const factorId of allFactorIds) {
    const p = prevMap.get(factorId);
    const c = currMap.get(factorId);
    const prevPoints = p?.points ?? 0;
    const currPoints = c?.points ?? 0;
    const deltaPoints = currPoints - prevPoints;
    if (deltaPoints === 0) continue;

    const isRestricted = Boolean(p?.restrictedSource || c?.restrictedSource);
    const redacted = isRestricted && !canViewRestricted;
    const rawDetail = c?.sourceDetail ?? p?.sourceDetail;

    const driver: ScoreChangeDriver = {
      kind: 'input_change',
      factorId,
      label: redacted ? 'Restricted underwriting signal' : (c?.label ?? p?.label ?? factorId),
      previousPoints: prevPoints,
      currentPoints: currPoints,
      deltaPoints,
      redacted,
      ...(!redacted && rawDetail !== undefined ? { sourceDetail: rawDetail } : {}),
    };
    drivers.push(driver);
  }

  const policyChanged = previous.policyVersion !== current.policyVersion;
  if (policyChanged) {
    drivers.push({
      kind: 'policy_change',
      factorId: 'policy_version',
      label: `Policy changed (${previous.policyVersion} -> ${current.policyVersion})`,
      previousPoints: 0,
      currentPoints: 0,
      deltaPoints: 0,
      redacted: false,
    });
  }

  const modelVersionChanged = previous.modelVersion !== current.modelVersion;
  if (modelVersionChanged) {
    drivers.push({
      kind: 'model_version_change',
      factorId: 'model_version',
      label: `Model changed (${previous.modelVersion} -> ${current.modelVersion})`,
      previousPoints: 0,
      currentPoints: 0,
      deltaPoints: 0,
      redacted: false,
    });
  }

  drivers.sort((a, b) => Math.abs(b.deltaPoints) - Math.abs(a.deltaPoints));

  return {
    borrowerId: current.borrowerId,
    previousSnapshotId: previous.snapshotId,
    currentSnapshotId: current.snapshotId,
    previousScore: previous.score,
    currentScore: current.score,
    totalDelta: current.score - previous.score,
    policyChanged,
    modelVersionChanged,
    preservedPreviousSnapshot: {
      snapshotId: previous.snapshotId,
      score: previous.score,
      policyVersion: previous.policyVersion,
      modelVersion: previous.modelVersion,
      computedAtIso: previous.computedAtIso,
    },
    drivers,
  };
}
