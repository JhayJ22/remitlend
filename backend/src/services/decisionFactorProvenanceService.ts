export type ProvenanceSourceStatus = 'active' | 'missing' | 'superseded';

export interface FactorProvenance {
  sourceId: string;
  observedAtIso: string | null;
  transformationVersion: string;
  /** Confidence score in basis points (0..=10_000). */
  confidenceBps: number;
  sourceStatus: ProvenanceSourceStatus;
  supersededBySourceId?: string;
}

export interface ProvenancedDecisionFactor {
  factorId: string;
  label: string;
  points: number;
  provenance: FactorProvenance;
}

export function attachDecisionFactorProvenance(
  factor: ProvenancedDecisionFactor,
): ProvenancedDecisionFactor {
  const { provenance } = factor;
  if (!factor.factorId.trim() || !provenance.sourceId.trim()) {
    throw new Error('INVALID_PROVENANCE_IDENTIFIERS');
  }
  if (!provenance.transformationVersion.trim()) {
    throw new Error('TRANSFORMATION_VERSION_REQUIRED');
  }
  if (
    !Number.isInteger(provenance.confidenceBps) ||
    provenance.confidenceBps < 0 ||
    provenance.confidenceBps > 10_000
  ) {
    throw new Error('INVALID_CONFIDENCE_BPS');
  }
  if (provenance.sourceStatus === 'active' && provenance.observedAtIso === null) {
    throw new Error('ACTIVE_SOURCE_REQUIRES_OBSERVATION_TIME');
  }
  if (
    provenance.sourceStatus === 'superseded' &&
    (!provenance.supersededBySourceId || !provenance.supersededBySourceId.trim())
  ) {
    throw new Error('SUPERSEDED_SOURCE_REQUIRES_REPLACEMENT_ID');
  }

  return {
    factorId: factor.factorId,
    label: factor.label,
    points: factor.points,
    provenance: {
      sourceId: provenance.sourceId,
      observedAtIso: provenance.observedAtIso,
      transformationVersion: provenance.transformationVersion,
      confidenceBps: provenance.confidenceBps,
      sourceStatus: provenance.sourceStatus,
      ...(provenance.supersededBySourceId !== undefined
        ? { supersededBySourceId: provenance.supersededBySourceId }
        : {}),
    },
  };
}

export function summarizeProvenanceQuality(
  factors: ReadonlyArray<ProvenancedDecisionFactor>,
): {
  total: number;
  activeCount: number;
  missingCount: number;
  supersededCount: number;
} {
  let activeCount = 0;
  let missingCount = 0;
  let supersededCount = 0;
  for (const f of factors) {
    if (f.provenance.sourceStatus === 'active') activeCount += 1;
    else if (f.provenance.sourceStatus === 'missing') missingCount += 1;
    else supersededCount += 1;
  }
  return { total: factors.length, activeCount, missingCount, supersededCount };
}
