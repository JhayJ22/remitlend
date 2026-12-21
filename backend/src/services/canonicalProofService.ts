/**
 * Canonical provider evidence normalizer & proof record service (#661).
 *
 * Normalizes heterogeneous provider payloads into a single provider-neutral
 * canonical proof record with source identity, original reference, observed
 * timestamp, exact integer minor-unit amount/currency, verification status,
 * HMAC-protected provenance, and source-type freshness evaluation (#664).
 *
 * Scoring and reconciliation consume canonical proof records instead of
 * depending on vendor payload shapes. Contradictory or incomplete proofs are
 * automatically grouped into the operator review queue (#662) without
 * overwriting any preserved source record.
 */

import crypto from 'node:crypto';
import { query } from '../db/connection.js';
import { AppError } from '../errors/AppError.js';
import { computeEvidenceDigest } from './evidenceProvenanceService.js';
import {
  evaluateEvidenceFreshness,
  type EvidenceSourceType,
  type FreshnessEvaluation,
  assertValidSourceType,
} from './evidenceFreshnessService.js';
import { proofReviewQueueService, type ConflictType } from './proofReviewQueueService.js';

export const NORMALIZER_VERSION = '2026-12-01.v1';

export const PROOF_VERIFICATION_STATUSES = [
  'verified',
  'provisional',
  'unverified',
  'rejected',
  'conflicted',
] as const;

export type ProofVerificationStatus = (typeof PROOF_VERIFICATION_STATUSES)[number];

const SIGNING_SECRET = process.env.INTERNAL_SIGNING_SECRET || 'default-dev-secret';
const SIGNING_KEY_ID = process.env.INTERNAL_SIGNING_KEY_ID || 'default-internal-key-v1';

export interface CanonicalProofRecord {
  id: string;
  sourceType: EvidenceSourceType;
  sourceIdentity: string;
  originalReference: string;
  remittanceId: string | null;
  borrowerId: string | null;
  observedAt: string;
  ingestedAt: string;
  /** Exact integer minor units (stroops, 10^7 = 1 unit), serialized as string. */
  amountMinor: string;
  currency: string;
  verificationStatus: ProofVerificationStatus;
  provenance: {
    evidenceDigest: string;
    digestAlgorithm: 'sha256';
    normalizerVersion: string;
    signingKeyId: string;
    rowHmac: string;
    rawPayloadOmitted: true;
  };
  freshness: FreshnessEvaluation;
  metadata: Record<string, unknown>;
}

export interface IngestProviderEvidenceInput {
  sourceType: EvidenceSourceType;
  sourceIdentity: string;
  remittanceId?: string | null;
  borrowerId?: string | null;
  payload: Record<string, unknown>;
  evaluatedAt?: Date | string;
}

export interface NormalizedProofDraft {
  sourceType: EvidenceSourceType;
  sourceIdentity: string;
  originalReference: string;
  observedAt: string;
  amountMinor: string;
  currency: string;
  verificationStatus: ProofVerificationStatus;
  incompleteFields: string[];
  metadata: Record<string, unknown>;
}

/**
 * Convert a vendor amount (integer minor units or decimal string/number) into
 * exact integer minor units (7 decimal places / stroops) without floating-point math.
 */
export function normalizeProviderAmountToMinor(
  rawAmount: unknown,
  unit: 'minor' | 'decimal' = 'decimal',
  decimals = 7,
): string {
  if (rawAmount === undefined || rawAmount === null || rawAmount === '') {
    throw AppError.badRequest('Provider evidence payload is missing amount');
  }

  if (unit === 'minor') {
    const str = String(rawAmount).trim();
    if (!/^\d+$/.test(str)) {
      throw AppError.badRequest(`Invalid integer minor-unit amount: ${str}`);
    }
    return BigInt(str).toString();
  }

  const str = typeof rawAmount === 'number' ? rawAmount.toString() : String(rawAmount).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw AppError.badRequest(`Invalid decimal amount in provider payload: ${str}`);
  }
  const [whole, frac = ''] = str.split('.');
  if (frac.length > decimals) {
    throw AppError.badRequest(`Provider amount precision exceeds ${decimals} decimal places`);
  }
  return BigInt(`${whole}${frac.padEnd(decimals, '0')}`).toString();
}

function normalizeProviderStatus(rawStatus: unknown): ProofVerificationStatus {
  const s = String(rawStatus ?? '')
    .trim()
    .toLowerCase();
  if (['verified', 'completed', 'settled', 'confirmed', 'success', 'succeeded'].includes(s)) {
    return 'verified';
  }
  if (['provisional', 'pending_onchain', 'pending_user_transfer_start', 'processing'].includes(s)) {
    return 'provisional';
  }
  if (['rejected', 'failed', 'error', 'cancelled', 'expired'].includes(s)) {
    return 'rejected';
  }
  return 'unverified';
}

/**
 * Pure adapter that normalizes heterogeneous provider payload shapes into a
 * provider-neutral canonical proof draft.
 */
export function normalizeProviderPayload(input: {
  sourceType: EvidenceSourceType;
  sourceIdentity: string;
  payload: Record<string, unknown>;
}): NormalizedProofDraft {
  assertValidSourceType(input.sourceType);
  if (!input.sourceIdentity.trim()) {
    throw AppError.badRequest('sourceIdentity is required');
  }

  const p = input.payload;
  const incompleteFields: string[] = [];

  // Extract vendor-specific reference field
  const rawRef =
    p.originalReference ?? p.transaction_hash ?? p.tx_hash ?? p.external_id ?? p.reference ?? p.id;
  const originalReference = rawRef ? String(rawRef).trim() : '';
  if (!originalReference) {
    incompleteFields.push('originalReference');
  }

  // Extract vendor-specific observation timestamp
  const rawObserved = p.observedAt ?? p.observed_at ?? p.settled_at ?? p.created_at ?? p.timestamp;
  const observedDate = rawObserved ? new Date(String(rawObserved)) : new Date(NaN);
  if (!rawObserved || Number.isNaN(observedDate.getTime())) {
    incompleteFields.push('observedAt');
  }

  // Extract amount & unit
  let amountMinor = '0';
  if (
    p.amountMinor !== undefined ||
    p.amount_minor !== undefined ||
    p.amount_stroops !== undefined
  ) {
    amountMinor = normalizeProviderAmountToMinor(
      p.amountMinor ?? p.amount_minor ?? p.amount_stroops,
      'minor',
    );
  } else if (p.amount_in !== undefined || p.tx_amount !== undefined || p.amount !== undefined) {
    amountMinor = normalizeProviderAmountToMinor(p.amount_in ?? p.tx_amount ?? p.amount, 'decimal');
  } else {
    incompleteFields.push('amountMinor');
  }

  // Extract currency
  const rawCurrency = p.currency ?? p.asset_code ?? p.payout_currency ?? p.amount_in_asset ?? '';
  const currency = String(rawCurrency).trim().toUpperCase();
  if (!currency) {
    incompleteFields.push('currency');
  }

  const verificationStatus = normalizeProviderStatus(
    p.verificationStatus ?? p.verification_status ?? p.status,
  );

  return {
    sourceType: input.sourceType,
    sourceIdentity: input.sourceIdentity.trim(),
    originalReference: originalReference || `missing-ref-${crypto.randomUUID()}`,
    observedAt: Number.isNaN(observedDate.getTime())
      ? new Date(0).toISOString()
      : observedDate.toISOString(),
    amountMinor,
    currency: currency || 'UNKNOWN',
    verificationStatus: incompleteFields.length > 0 ? 'unverified' : verificationStatus,
    incompleteFields,
    metadata: {
      corridorId: p.corridorId ?? p.corridor_id ?? null,
      ledger: p.ledger ?? null,
      providerCode: p.provider_code ?? p.provider ?? null,
      incompleteFields,
    },
  };
}

export function computeProofRowHmac(params: {
  id: string;
  sourceType: string;
  sourceIdentity: string;
  originalReference: string;
  observedAtIso: string;
  amountMinor: string;
  currency: string;
  verificationStatus: string;
  evidenceDigest: string;
  freshnessPolicyVersion: string;
}): string {
  const message = [
    params.id,
    params.sourceType,
    params.sourceIdentity,
    params.originalReference,
    params.observedAtIso,
    params.amountMinor,
    params.currency,
    params.verificationStatus,
    params.evidenceDigest,
    params.freshnessPolicyVersion,
  ].join('|');
  return crypto.createHmac('sha256', SIGNING_SECRET).update(message).digest('hex');
}

function mapRowToCanonicalProof(row: Record<string, unknown>): CanonicalProofRecord {
  const sourceType = String(row.source_type) as EvidenceSourceType;
  const observedAt =
    row.observed_at instanceof Date ? row.observed_at.toISOString() : String(row.observed_at);
  const ingestedAt =
    row.ingested_at instanceof Date ? row.ingested_at.toISOString() : String(row.ingested_at);
  const freshness = evaluateEvidenceFreshness({
    sourceType,
    observedAt,
    evaluatedAt: ingestedAt,
  });

  return {
    id: String(row.id),
    sourceType,
    sourceIdentity: String(row.source_identity),
    originalReference: String(row.original_reference),
    remittanceId: row.remittance_id == null ? null : String(row.remittance_id),
    borrowerId: row.borrower_id == null ? null : String(row.borrower_id),
    observedAt,
    ingestedAt,
    amountMinor: String(row.amount_minor),
    currency: String(row.currency),
    verificationStatus: String(row.verification_status) as ProofVerificationStatus,
    provenance: {
      evidenceDigest: String(row.evidence_digest),
      digestAlgorithm: 'sha256',
      normalizerVersion: String(row.normalizer_version),
      signingKeyId: String(row.signing_key_id),
      rowHmac: String(row.row_hmac),
      rawPayloadOmitted: true,
    },
    freshness: {
      ...freshness,
      policyVersion: String(row.freshness_policy_version),
      freshnessStatus: String(row.freshness_status) as FreshnessEvaluation['freshnessStatus'],
      effectiveOutcome: String(row.freshness_outcome) as FreshnessEvaluation['effectiveOutcome'],
    },
    metadata: (row.metadata as Record<string, unknown>) ?? {},
  };
}

export const canonicalProofService = {
  /**
   * Normalize and persist provider evidence idempotently.
   * Detects contradictions against existing proofs for the same remittance or
   * source+reference, or incomplete/stale-review evidence, and opens a
   * conflict review case while preserving all source records.
   */
  async ingestProviderEvidence(input: IngestProviderEvidenceInput): Promise<{
    record: CanonicalProofRecord;
    created: boolean;
    conflictCaseId: string | null;
  }> {
    const draft = normalizeProviderPayload({
      sourceType: input.sourceType,
      sourceIdentity: input.sourceIdentity,
      payload: input.payload,
    });

    const evidenceDigest = computeEvidenceDigest(input.payload);

    // Idempotency check: same source, reference, and content digest
    const existingRes = await query(
      `SELECT * FROM canonical_proof_records
       WHERE source_identity = $1 AND original_reference = $2 AND evidence_digest = $3
       LIMIT 1`,
      [draft.sourceIdentity, draft.originalReference, evidenceDigest],
    );
    if (existingRes.rows[0]) {
      return {
        record: mapRowToCanonicalProof(existingRes.rows[0] as Record<string, unknown>),
        created: false,
        conflictCaseId: null,
      };
    }

    const freshness = evaluateEvidenceFreshness({
      sourceType: draft.sourceType,
      observedAt: draft.observedAt,
      evaluatedAt: input.evaluatedAt,
    });

    let effectiveStatus: ProofVerificationStatus = draft.verificationStatus;
    if (freshness.effectiveOutcome === 'reject') {
      effectiveStatus = 'rejected';
    } else if (
      freshness.effectiveOutcome === 'downgrade_to_provisional' &&
      effectiveStatus === 'verified'
    ) {
      effectiveStatus = 'provisional';
    }

    // Check for contradictory existing records
    const priorRes = input.remittanceId
      ? await query(
          `SELECT * FROM canonical_proof_records WHERE remittance_id = $1 ORDER BY ingested_at ASC`,
          [input.remittanceId],
        )
      : await query(
          `SELECT * FROM canonical_proof_records
           WHERE source_identity = $1 AND original_reference = $2
           ORDER BY ingested_at ASC`,
          [draft.sourceIdentity, draft.originalReference],
        );

    let detectedConflict: ConflictType | null = null;
    const relatedIds: string[] = [];

    for (const row of priorRes.rows as Record<string, unknown>[]) {
      relatedIds.push(String(row.id));
      if (String(row.currency) !== draft.currency) {
        detectedConflict = 'currency_mismatch';
      } else if (String(row.amount_minor) !== draft.amountMinor) {
        detectedConflict = 'amount_mismatch';
      } else if (String(row.verification_status) === 'verified' && effectiveStatus === 'rejected') {
        detectedConflict = 'status_contradiction';
      } else if (
        String(row.source_identity) === draft.sourceIdentity &&
        String(row.original_reference) === draft.originalReference &&
        String(row.evidence_digest) !== evidenceDigest
      ) {
        detectedConflict = 'duplicate_reference_divergence';
      }
    }

    if (!detectedConflict && draft.incompleteFields.length > 0) {
      detectedConflict = 'incomplete_evidence';
    } else if (!detectedConflict && freshness.effectiveOutcome === 'require_review') {
      detectedConflict = 'stale_evidence_review';
    }

    if (detectedConflict && effectiveStatus !== 'rejected') {
      effectiveStatus = 'conflicted';
    }

    const id = crypto.randomUUID();
    const rowHmac = computeProofRowHmac({
      id,
      sourceType: draft.sourceType,
      sourceIdentity: draft.sourceIdentity,
      originalReference: draft.originalReference,
      observedAtIso: draft.observedAt,
      amountMinor: draft.amountMinor,
      currency: draft.currency,
      verificationStatus: effectiveStatus,
      evidenceDigest,
      freshnessPolicyVersion: freshness.policyVersion,
    });

    const insertRes = await query(
      `INSERT INTO canonical_proof_records (
        id, source_type, source_identity, original_reference,
        remittance_id, borrower_id, observed_at, amount_minor, currency,
        verification_status, evidence_digest, digest_algorithm, normalizer_version,
        signing_key_id, row_hmac, freshness_policy_version, freshness_status,
        freshness_outcome, metadata
      ) VALUES (
        $1, $2, $3, $4,
        $5, $6, $7::timestamp, $8, $9,
        $10, $11, 'sha256', $12,
        $13, $14, $15, $16,
        $17, $18::jsonb
      ) RETURNING *`,
      [
        id,
        draft.sourceType,
        draft.sourceIdentity,
        draft.originalReference,
        input.remittanceId ?? null,
        input.borrowerId ?? null,
        draft.observedAt,
        draft.amountMinor,
        draft.currency,
        effectiveStatus,
        evidenceDigest,
        NORMALIZER_VERSION,
        SIGNING_KEY_ID,
        rowHmac,
        freshness.policyVersion,
        freshness.freshnessStatus,
        freshness.effectiveOutcome,
        JSON.stringify(draft.metadata),
      ],
    );

    const record = mapRowToCanonicalProof(insertRes.rows[0] as Record<string, unknown>);
    let conflictCaseId: string | null = null;

    if (detectedConflict) {
      const conflictKey = input.remittanceId
        ? `remittance:${input.remittanceId}`
        : `ref:${draft.sourceIdentity}:${draft.originalReference}`;

      const conflictCase = await proofReviewQueueService.openOrAppendConflictCase({
        conflictKey,
        remittanceId: input.remittanceId ?? null,
        conflictType: detectedConflict,
        proofRecordIds: [...relatedIds, record.id],
        conflictSummary: {
          latestProofId: record.id,
          sourceIdentity: draft.sourceIdentity,
          originalReference: draft.originalReference,
          amountMinor: draft.amountMinor,
          currency: draft.currency,
          incompleteFields: draft.incompleteFields,
        },
        freshnessEvaluation: freshness,
      });
      conflictCaseId = conflictCase.id;
    }

    return { record, created: true, conflictCaseId };
  },

  /**
   * Read canonical proof records for scoring, evaluating freshness at `evaluatedAt`
   * so stale or rejected/conflicted evidence is never silently counted.
   */
  async getCanonicalProofsForScoring(
    borrowerId: string,
    evaluatedAt: Date = new Date(),
  ): Promise<{
    eligibleProofs: CanonicalProofRecord[];
    excludedProofs: Array<{ record: CanonicalProofRecord; reason: string }>;
  }> {
    const res = await query(
      `SELECT * FROM canonical_proof_records
       WHERE borrower_id = $1
       ORDER BY observed_at DESC`,
      [borrowerId],
    );

    const eligibleProofs: CanonicalProofRecord[] = [];
    const excludedProofs: Array<{ record: CanonicalProofRecord; reason: string }> = [];

    for (const row of res.rows as Record<string, unknown>[]) {
      const record = mapRowToCanonicalProof(row);
      const currentFreshness = evaluateEvidenceFreshness({
        sourceType: record.sourceType,
        observedAt: record.observedAt,
        evaluatedAt,
      });
      const updatedRecord: CanonicalProofRecord = { ...record, freshness: currentFreshness };

      if (record.verificationStatus !== 'verified') {
        excludedProofs.push({
          record: updatedRecord,
          reason: `verification_status:${record.verificationStatus}`,
        });
      } else if (!currentFreshness.eligibleForScoring) {
        excludedProofs.push({
          record: updatedRecord,
          reason: `freshness:${currentFreshness.freshnessStatus}:${currentFreshness.effectiveOutcome}`,
        });
      } else {
        eligibleProofs.push(updatedRecord);
      }
    }

    return { eligibleProofs, excludedProofs };
  },

  async getCanonicalProofsForReconciliation(remittanceId: string): Promise<CanonicalProofRecord[]> {
    const res = await query(
      `SELECT * FROM canonical_proof_records
       WHERE remittance_id = $1
       ORDER BY ingested_at ASC`,
      [remittanceId],
    );
    return res.rows.map((row) => mapRowToCanonicalProof(row as Record<string, unknown>));
  },
};
