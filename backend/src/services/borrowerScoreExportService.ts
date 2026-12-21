export const BORROWER_EXPORT_SCHEMA_VERSION = '1.0.0';
export const MAX_EXPORT_PAGE_SIZE = 100;

export interface BorrowerEvidenceItem {
  evidenceId: string;
  category: string;
  verified: boolean;
  capturedAtIso: string;
  restrictedInternalPayload?: string;
  publicSummary: string;
}

export interface BorrowerDecisionHistoryEntry {
  decisionId: string;
  snapshotId: string;
  score: number;
  reasonCodes: ReadonlyArray<string>;
  correctionStatus: 'none' | 'pending' | 'applied' | 'rejected';
  decidedAtIso: string;
  overrideId?: string;
}

export interface BorrowerExportRequest {
  requesterUserId: string;
  requesterRole: 'borrower' | 'admin';
  borrowerUserId: string;
  cursor: number;
  limit: number;
  evidence: ReadonlyArray<BorrowerEvidenceItem>;
  decisions: ReadonlyArray<BorrowerDecisionHistoryEntry>;
  exportedAtIso: string;
}

export interface RedactedEvidenceItem {
  evidenceId: string;
  category: string;
  verified: boolean;
  capturedAtIso: string;
  summary: string;
  redactedFields: string[];
}

export interface BorrowerScoreExportBundle {
  schemaVersion: string;
  borrowerUserId: string;
  exportedAtIso: string;
  pagination: {
    cursor: number;
    limit: number;
    totalDecisions: number;
    nextCursor: number | null;
  };
  evidence: RedactedEvidenceItem[];
  decisions: BorrowerDecisionHistoryEntry[];
}

export function buildBorrowerScoreExport(
  request: BorrowerExportRequest,
): BorrowerScoreExportBundle {
  if (
    request.requesterRole !== 'admin' &&
    request.requesterUserId !== request.borrowerUserId
  ) {
    throw new Error('FORBIDDEN_BORROWER_EXPORT');
  }
  if (!Number.isInteger(request.cursor) || request.cursor < 0) {
    throw new Error('INVALID_EXPORT_CURSOR');
  }
  if (
    !Number.isInteger(request.limit) ||
    request.limit <= 0 ||
    request.limit > MAX_EXPORT_PAGE_SIZE
  ) {
    throw new Error('INVALID_EXPORT_LIMIT');
  }

  const totalDecisions = request.decisions.length;
  const start = Math.min(request.cursor, totalDecisions);
  const end = Math.min(start + request.limit, totalDecisions);
  const pageDecisions = request.decisions.slice(start, end);
  const nextCursor = end < totalDecisions ? end : null;

  const redactedEvidence: RedactedEvidenceItem[] = request.evidence.map((item) => {
    const redactedFields: string[] = [];
    if (item.restrictedInternalPayload !== undefined) {
      redactedFields.push('restrictedInternalPayload');
    }
    return {
      evidenceId: item.evidenceId,
      category: item.category,
      verified: item.verified,
      capturedAtIso: item.capturedAtIso,
      summary: item.publicSummary,
      redactedFields,
    };
  });

  return {
    schemaVersion: BORROWER_EXPORT_SCHEMA_VERSION,
    borrowerUserId: request.borrowerUserId,
    exportedAtIso: request.exportedAtIso,
    pagination: {
      cursor: start,
      limit: request.limit,
      totalDecisions,
      nextCursor,
    },
    evidence: redactedEvidence,
    decisions: pageDecisions.map((d) => ({
      ...d,
      reasonCodes: [...d.reasonCodes],
    })),
  };
}
