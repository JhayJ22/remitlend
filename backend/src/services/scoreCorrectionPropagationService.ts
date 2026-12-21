export type CorrectionKind = 'corrected' | 'revoked';

export interface SourceCorrectionEvent {
  correctionId: string;
  borrowerId: string;
  sourceId: string;
  kind: CorrectionKind;
  correctedPoints?: number;
  issuedBy: string;
  issuedAtIso: string;
}

export interface ActiveLoanApplicationState {
  applicationId: string;
  borrowerId: string;
  status: 'pending' | 'in_review' | 'approved' | 'disbursed';
  requiresReassessment: boolean;
  lastCorrectionId?: string;
}

export interface HistoricalSnapshotAnnotation {
  snapshotId: string;
  borrowerId: string;
  immutableScore: number;
  supersededByCorrectionIds: string[];
}

export interface CorrectionPropagationResult {
  correctionId: string;
  idempotentReplay: boolean;
  borrowerId: string;
  futureInputAction: 'updated' | 'removed';
  flaggedApplicationIds: string[];
  invalidatedCacheKeys: string[];
  annotatedSnapshotIds: string[];
  auditEntry: {
    correctionId: string;
    sourceId: string;
    kind: CorrectionKind;
    issuedBy: string;
    issuedAtIso: string;
  };
}

/**
 * Deterministic, idempotent correction propagation engine (#698).
 * Guarantees historical snapshots are never mutated in place while active
 * applications, future inputs, and cached projections stay synchronized.
 */
export class ScoreCorrectionPropagationService {
  private readonly applied = new Map<string, CorrectionPropagationResult>();
  private readonly futureInputs = new Map<string, number>();

  propagateCorrection(params: {
    event: SourceCorrectionEvent;
    activeApplications: ActiveLoanApplicationState[];
    historicalSnapshots: HistoricalSnapshotAnnotation[];
  }): CorrectionPropagationResult {
    const { event, activeApplications, historicalSnapshots } = params;
    if (!event.correctionId.trim() || !event.borrowerId.trim() || !event.sourceId.trim()) {
      throw new Error('INVALID_CORRECTION_EVENT');
    }
    if (event.kind === 'corrected' && !Number.isInteger(event.correctedPoints)) {
      throw new Error('CORRECTED_POINTS_REQUIRED_AS_INTEGER');
    }

    const existing = this.applied.get(event.correctionId);
    if (existing) {
      return { ...existing, idempotentReplay: true };
    }

    const inputKey = `${event.borrowerId}:${event.sourceId}`;
    let futureInputAction: 'updated' | 'removed';
    if (event.kind === 'revoked') {
      this.futureInputs.delete(inputKey);
      futureInputAction = 'removed';
    } else {
      this.futureInputs.set(inputKey, event.correctedPoints ?? 0);
      futureInputAction = 'updated';
    }

    const flaggedApplicationIds: string[] = [];
    for (const app of activeApplications) {
      if (
        app.borrowerId === event.borrowerId &&
        (app.status === 'pending' || app.status === 'in_review')
      ) {
        app.requiresReassessment = true;
        app.lastCorrectionId = event.correctionId;
        flaggedApplicationIds.push(app.applicationId);
      }
    }

    const annotatedSnapshotIds: string[] = [];
    for (const snap of historicalSnapshots) {
      if (snap.borrowerId === event.borrowerId) {
        if (!snap.supersededByCorrectionIds.includes(event.correctionId)) {
          snap.supersededByCorrectionIds.push(event.correctionId);
        }
        annotatedSnapshotIds.push(snap.snapshotId);
      }
    }

    const invalidatedCacheKeys = [
      `score:current:${event.borrowerId}`,
      `score:breakdown:${event.borrowerId}`,
      `score:eligibility:${event.borrowerId}`,
    ];

    const result: CorrectionPropagationResult = {
      correctionId: event.correctionId,
      idempotentReplay: false,
      borrowerId: event.borrowerId,
      futureInputAction,
      flaggedApplicationIds,
      invalidatedCacheKeys,
      annotatedSnapshotIds,
      auditEntry: {
        correctionId: event.correctionId,
        sourceId: event.sourceId,
        kind: event.kind,
        issuedBy: event.issuedBy,
        issuedAtIso: event.issuedAtIso,
      },
    };
    this.applied.set(event.correctionId, result);
    return result;
  }

  getFutureInput(borrowerId: string, sourceId: string): number | undefined {
    return this.futureInputs.get(`${borrowerId}:${sourceId}`);
  }
}
