/**
 * Deterministic cross-provider evidence deduplication service (#668).
 *
 * Computes a stable deduplication key for equivalent transfers reported by
 * multiple sources, applies a deterministic precedence policy, retains all
 * provenance records without overwriting history, and prevents double credit.
 */

import crypto from 'node:crypto';
import { query } from '../db/connection.js';
import { withTransaction } from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';
import { canonicalize } from './evidenceProvenanceService.js';
import type { EvidenceSourceType } from './evidenceFreshnessService.js';
import type { ProofVerificationStatus } from './canonicalProofService.js';

export const DEDUP_POLICY_VERSION = '2026-12-01.v1';

/**
 * Deterministic source precedence ranking (lower number = higher authority).
 * Authoritative on-chain ledger sources outrank off-chain/webhook reports.
 */
export const SOURCE_PRECEDENCE_RANK: Record<EvidenceSourceType, number> = {
  stellar_horizon: 1,
  soroban_rpc: 2,
  anchor_sep24: 3,
  bank_rail: 4,
  mobile_money: 5,
  webhook_provider: 6,
};

const VERIFICATION_RANK: Record<ProofVerificationStatus, number> = {
  verified: 1,
  provisional: 2,
  unverified: 3,
  conflicted: 4,
  rejected: 5,
};

export interface TransferEvidenceCandidate {
  proofId: string;
  remittanceId?: string | null;
  externalTransferRef?: string | null;
  currency: string;
  /** Exact integer minor units. */
  amountMinor: string;
  sourceType: EvidenceSourceType;
  sourceIdentity: string;
  evidenceDigest: string;
  verificationStatus: ProofVerificationStatus;
  observedAt: string;
}

export interface DedupProvenanceEntry {
  id: string;
  dedupKey: string;
  proofId: string;
  sourceType: EvidenceSourceType;
  sourceIdentity: string;
  evidenceDigest: string;
  verificationStatus: ProofVerificationStatus;
  observedAt: string;
  precedenceRank: number;
  isWinner: boolean;
  createdAt: string;
}

export interface TransferDedupGroup {
  dedupKey: string;
  remittanceId: string | null;
  currency: string;
  amountMinor: string;
  winningProofId: string;
  winningSourceType: EvidenceSourceType;
  creditApplied: boolean;
  creditAppliedAt: string | null;
  creditIdempotencyKey: string | null;
  policyVersion: string;
  provenance: DedupProvenanceEntry[];
}

/**
 * Computes a stable, source-independent SHA-256 deduplication key for
 * equivalent transfers reported across multiple providers.
 */
export function computeTransferDeduplicationKey(input: {
  remittanceId?: string | null;
  externalTransferRef?: string | null;
  currency: string;
  amountMinor: bigint | string;
}): string {
  const transferAnchor =
    input.remittanceId?.trim() || input.externalTransferRef?.trim() || '';
  if (!transferAnchor) {
    throw AppError.badRequest(
      'Either remittanceId or externalTransferRef is required to compute deduplication key',
    );
  }
  const currency = input.currency.trim().toUpperCase();
  const amountStr =
    typeof input.amountMinor === 'bigint'
      ? input.amountMinor.toString()
      : String(input.amountMinor).trim();

  if (!/^\d+$/.test(amountStr)) {
    throw AppError.badRequest('amountMinor must be a non-negative integer string');
  }

  const canonical = canonicalize({
    anchor: transferAnchor,
    currency,
    amountMinor: BigInt(amountStr).toString(),
  });

  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Deterministically ranks equivalent transfer evidence candidates according to:
 * 1. Source precedence rank (on-chain > anchor > bank/mobile > webhook)
 * 2. Verification status rank (verified > provisional > unverified > conflicted > rejected)
 * 3. Earliest observedAt timestamp
 * 4. Lexicographically smallest proofId (total order guarantee)
 */
export function selectWinningEvidencePure(
  candidates: TransferEvidenceCandidate[],
): { winner: TransferEvidenceCandidate; ranked: Array<TransferEvidenceCandidate & { rank: number }> } {
  if (candidates.length === 0) {
    throw AppError.badRequest('At least one evidence candidate is required');
  }

  const sorted = [...candidates].sort((a, b) => {
    const srcDiff = SOURCE_PRECEDENCE_RANK[a.sourceType] - SOURCE_PRECEDENCE_RANK[b.sourceType];
    if (srcDiff !== 0) return srcDiff;

    const verDiff =
      VERIFICATION_RANK[a.verificationStatus] - VERIFICATION_RANK[b.verificationStatus];
    if (verDiff !== 0) return verDiff;

    const timeDiff = new Date(a.observedAt).getTime() - new Date(b.observedAt).getTime();
    if (timeDiff !== 0) return timeDiff;

    return a.proofId.localeCompare(b.proofId);
  });

  const ranked = sorted.map((c) => ({
    ...c,
    rank: SOURCE_PRECEDENCE_RANK[c.sourceType],
  }));

  return { winner: sorted[0], ranked };
}

function mapGroupRow(
  row: Record<string, unknown>,
  provenance: DedupProvenanceEntry[],
): TransferDedupGroup {
  return {
    dedupKey: String(row.dedup_key),
    remittanceId: row.remittance_id == null ? null : String(row.remittance_id),
    currency: String(row.currency),
    amountMinor: String(row.amount_minor),
    winningProofId: String(row.winning_proof_id),
    winningSourceType: String(row.winning_source_type) as EvidenceSourceType,
    creditApplied: Boolean(row.credit_applied),
    creditAppliedAt:
      row.credit_applied_at == null
        ? null
        : row.credit_applied_at instanceof Date
          ? row.credit_applied_at.toISOString()
          : String(row.credit_applied_at),
    creditIdempotencyKey:
      row.credit_idempotency_key == null ? null : String(row.credit_idempotency_key),
    policyVersion: String(row.policy_version),
    provenance,
  };
}

function mapProvenanceRow(row: Record<string, unknown>): DedupProvenanceEntry {
  return {
    id: String(row.id),
    dedupKey: String(row.dedup_key),
    proofId: String(row.proof_id),
    sourceType: String(row.source_type) as EvidenceSourceType,
    sourceIdentity: String(row.source_identity),
    evidenceDigest: String(row.evidence_digest),
    verificationStatus: String(row.verification_status) as ProofVerificationStatus,
    observedAt:
      row.observed_at instanceof Date ? row.observed_at.toISOString() : String(row.observed_at),
    precedenceRank: Number(row.precedence_rank),
    isWinner: Boolean(row.is_winner),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export const evidenceDeduplicationService = {
  async resolveEvidence(candidate: TransferEvidenceCandidate): Promise<TransferDedupGroup> {
    const dedupKey = computeTransferDeduplicationKey({
      remittanceId: candidate.remittanceId,
      externalTransferRef: candidate.externalTransferRef,
      currency: candidate.currency,
      amountMinor: candidate.amountMinor,
    });

    const currency = candidate.currency.trim().toUpperCase();
    const amountMinor = BigInt(candidate.amountMinor).toString();
    const now = new Date().toISOString();

    return withTransaction(async (client) => {
      const groupRes = await client.query(
        `SELECT * FROM transfer_dedup_groups WHERE dedup_key = $1 FOR UPDATE`,
        [dedupKey],
      );

      if (!groupRes.rows[0]) {
        await client.query(
          `INSERT INTO transfer_dedup_groups (
            dedup_key, remittance_id, currency, amount_minor,
            winning_proof_id, winning_source_type, credit_applied,
            policy_version, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8, $8)`,
          [
            dedupKey,
            candidate.remittanceId ?? null,
            currency,
            amountMinor,
            candidate.proofId,
            candidate.sourceType,
            DEDUP_POLICY_VERSION,
            now,
          ],
        );
      }

      // Retain all provenance without deleting or overwriting prior records.
      await client.query(
        `INSERT INTO transfer_dedup_provenance (
          id, dedup_key, proof_id, source_type, source_identity,
          evidence_digest, verification_status, observed_at,
          precedence_rank, is_winner, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false, $10)
        ON CONFLICT (dedup_key, proof_id) DO NOTHING`,
        [
          crypto.randomUUID(),
          dedupKey,
          candidate.proofId,
          candidate.sourceType,
          candidate.sourceIdentity,
          candidate.evidenceDigest,
          candidate.verificationStatus,
          candidate.observedAt,
          SOURCE_PRECEDENCE_RANK[candidate.sourceType],
          now,
        ],
      );

      const provRes = await client.query(
        `SELECT * FROM transfer_dedup_provenance WHERE dedup_key = $1`,
        [dedupKey],
      );
      const provenanceRows = provRes.rows.map((r) =>
        mapProvenanceRow(r as Record<string, unknown>),
      );

      const { winner } = selectWinningEvidencePure(
        provenanceRows.map((p) => ({
          proofId: p.proofId,
          remittanceId: candidate.remittanceId,
          currency,
          amountMinor,
          sourceType: p.sourceType,
          sourceIdentity: p.sourceIdentity,
          evidenceDigest: p.evidenceDigest,
          verificationStatus: p.verificationStatus,
          observedAt: p.observedAt,
        })),
      );

      await client.query(
        `UPDATE transfer_dedup_provenance
         SET is_winner = (proof_id = $1)
         WHERE dedup_key = $2`,
        [winner.proofId, dedupKey],
      );

      const updatedGroupRes = await client.query(
        `UPDATE transfer_dedup_groups
         SET winning_proof_id = $1, winning_source_type = $2, updated_at = $3
         WHERE dedup_key = $4
         RETURNING *`,
        [winner.proofId, winner.sourceType, now, dedupKey],
      );

      const finalProvRes = await client.query(
        `SELECT * FROM transfer_dedup_provenance WHERE dedup_key = $1 ORDER BY precedence_rank ASC, observed_at ASC`,
        [dedupKey],
      );

      return mapGroupRow(
        updatedGroupRes.rows[0] as Record<string, unknown>,
        finalProvRes.rows.map((r) => mapProvenanceRow(r as Record<string, unknown>)),
      );
    });
  },

  async getDedupGroup(dedupKey: string): Promise<TransferDedupGroup> {
    const groupRes = await query(`SELECT * FROM transfer_dedup_groups WHERE dedup_key = $1`, [
      dedupKey,
    ]);
    if (!groupRes.rows[0]) {
      throw AppError.notFound(`Deduplication group not found: ${dedupKey}`);
    }
    const provRes = await query(
      `SELECT * FROM transfer_dedup_provenance WHERE dedup_key = $1 ORDER BY precedence_rank ASC, observed_at ASC`,
      [dedupKey],
    );
    return mapGroupRow(
      groupRes.rows[0] as Record<string, unknown>,
      provRes.rows.map((r) => mapProvenanceRow(r as Record<string, unknown>)),
    );
  },

  /**
   * Applies credit at most once per deduplication group, preventing double credit
   * even when multiple providers report the same transfer.
   */
  async applyCreditOnce(
    dedupKey: string,
    idempotencyKey: string,
  ): Promise<{ applied: boolean; alreadyCredited: boolean; group: TransferDedupGroup }> {
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw AppError.badRequest('idempotencyKey is required');
    }

    return withTransaction(async (client) => {
      const groupRes = await client.query(
        `SELECT * FROM transfer_dedup_groups WHERE dedup_key = $1 FOR UPDATE`,
        [dedupKey],
      );
      if (!groupRes.rows[0]) {
        throw AppError.notFound(`Deduplication group not found: ${dedupKey}`);
      }

      const row = groupRes.rows[0] as Record<string, unknown>;
      const provRes = await client.query(
        `SELECT * FROM transfer_dedup_provenance WHERE dedup_key = $1 ORDER BY precedence_rank ASC, observed_at ASC`,
        [dedupKey],
      );
      const provenance = provRes.rows.map((r) => mapProvenanceRow(r as Record<string, unknown>));

      if (Boolean(row.credit_applied)) {
        return {
          applied: false,
          alreadyCredited: true,
          group: mapGroupRow(row, provenance),
        };
      }

      const now = new Date().toISOString();
      const updated = await client.query(
        `UPDATE transfer_dedup_groups
         SET credit_applied = true,
             credit_applied_at = $1,
             credit_idempotency_key = $2,
             updated_at = $1
         WHERE dedup_key = $3
         RETURNING *`,
        [now, idempotencyKey.trim(), dedupKey],
      );

      return {
        applied: true,
        alreadyCredited: false,
        group: mapGroupRow(updated.rows[0] as Record<string, unknown>, provenance),
      };
    });
  },
};
