/**
 * Operator review queue for conflicting or incomplete proof records (#662).
 *
 * Groups contradictory or incomplete canonical proof records into reviewable
 * cases, preserves all underlying source records without overwriting verified
 * history, enforces strict state transitions, and records append-only
 * reviewer decisions with idempotency support.
 */

import crypto from 'node:crypto';
import { query } from '../db/connection.js';
import { withTransaction } from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';
import type { FreshnessEvaluation } from './evidenceFreshnessService.js';

export const CONFLICT_TYPES = [
  'amount_mismatch',
  'currency_mismatch',
  'status_contradiction',
  'incomplete_evidence',
  'stale_evidence_review',
  'duplicate_reference_divergence',
] as const;

export type ConflictType = (typeof CONFLICT_TYPES)[number];

export const CASE_STATUSES = [
  'open',
  'in_review',
  'resolved_accepted',
  'resolved_rejected',
  'escalated',
] as const;

export type ConflictCaseStatus = (typeof CASE_STATUSES)[number];

export const REVIEW_DECISIONS = [
  'accept_proof',
  'reject_all',
  'request_more_evidence',
  'escalate',
] as const;

export type ReviewDecisionType = (typeof REVIEW_DECISIONS)[number];

export const TERMINAL_CASE_STATUSES: ReadonlySet<ConflictCaseStatus> = new Set([
  'resolved_accepted',
  'resolved_rejected',
]);

export const ALLOWED_CASE_TRANSITIONS: Record<ConflictCaseStatus, readonly ConflictCaseStatus[]> = {
  open: ['in_review', 'resolved_accepted', 'resolved_rejected', 'escalated'],
  in_review: ['resolved_accepted', 'resolved_rejected', 'escalated'],
  escalated: ['in_review', 'resolved_accepted', 'resolved_rejected'],
  resolved_accepted: [],
  resolved_rejected: [],
};

export interface ProofConflictCase {
  id: string;
  conflictKey: string;
  remittanceId: string | null;
  conflictType: ConflictType;
  status: ConflictCaseStatus;
  proofRecordIds: string[];
  conflictSummary: Record<string, unknown>;
  freshnessSnapshot: Record<string, unknown>;
  assignedTo: string | null;
  resolvedProofId: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface ProofReviewDecision {
  id: string;
  caseId: string;
  reviewerId: string;
  reviewerRole: string;
  decision: ReviewDecisionType;
  selectedProofId: string | null;
  rationale: string;
  previousStatus: ConflictCaseStatus;
  newStatus: ConflictCaseStatus;
  idempotencyKey: string | null;
  createdAt: string;
}

export interface OpenConflictCaseInput {
  conflictKey: string;
  remittanceId?: string | null;
  conflictType: ConflictType;
  proofRecordIds: string[];
  conflictSummary: Record<string, unknown>;
  freshnessEvaluation?: FreshnessEvaluation;
}

export interface RecordReviewDecisionInput {
  caseId: string;
  reviewerId: string;
  reviewerRole: string;
  decision: ReviewDecisionType;
  selectedProofId?: string | null;
  rationale: string;
  idempotencyKey?: string;
}

export function mapDecisionToTargetStatus(decision: ReviewDecisionType): ConflictCaseStatus {
  switch (decision) {
    case 'accept_proof':
      return 'resolved_accepted';
    case 'reject_all':
      return 'resolved_rejected';
    case 'request_more_evidence':
      return 'in_review';
    case 'escalate':
      return 'escalated';
  }
}

export function assertValidCaseTransition(
  currentStatus: ConflictCaseStatus,
  nextStatus: ConflictCaseStatus,
): void {
  if (TERMINAL_CASE_STATUSES.has(currentStatus)) {
    throw new AppError(
      `Conflict case is already in terminal status '${currentStatus}' and cannot be modified`,
      409,
      true,
      undefined,
      'status',
      { code: 'CASE_ALREADY_RESOLVED', currentStatus },
    );
  }

  const allowed = ALLOWED_CASE_TRANSITIONS[currentStatus];
  if (!allowed.includes(nextStatus)) {
    throw AppError.badRequest(`Invalid transition from '${currentStatus}' to '${nextStatus}'`);
  }
}

function mapRowToCase(row: Record<string, unknown>): ProofConflictCase {
  const proofIds = Array.isArray(row.proof_record_ids) ? row.proof_record_ids.map(String) : [];
  return {
    id: String(row.id),
    conflictKey: String(row.conflict_key),
    remittanceId: row.remittance_id == null ? null : String(row.remittance_id),
    conflictType: String(row.conflict_type) as ConflictType,
    status: String(row.status) as ConflictCaseStatus,
    proofRecordIds: proofIds,
    conflictSummary: (row.conflict_summary as Record<string, unknown>) ?? {},
    freshnessSnapshot: (row.freshness_snapshot as Record<string, unknown>) ?? {},
    assignedTo: row.assigned_to == null ? null : String(row.assigned_to),
    resolvedProofId: row.resolved_proof_id == null ? null : String(row.resolved_proof_id),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    resolvedAt:
      row.resolved_at == null
        ? null
        : row.resolved_at instanceof Date
          ? row.resolved_at.toISOString()
          : String(row.resolved_at),
  };
}

function mapRowToDecision(row: Record<string, unknown>): ProofReviewDecision {
  return {
    id: String(row.id),
    caseId: String(row.case_id),
    reviewerId: String(row.reviewer_id),
    reviewerRole: String(row.reviewer_role),
    decision: String(row.decision) as ReviewDecisionType,
    selectedProofId: row.selected_proof_id == null ? null : String(row.selected_proof_id),
    rationale: String(row.rationale),
    previousStatus: String(row.previous_status) as ConflictCaseStatus,
    newStatus: String(row.new_status) as ConflictCaseStatus,
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export const proofReviewQueueService = {
  /**
   * Group conflicting or incomplete proof records into an active conflict case.
   * Never modifies or deletes underlying canonical_proof_records.
   * If an open/in_review/escalated case already exists for `conflictKey`, appends
   * the new proof IDs while preserving all existing ones.
   */
  async openOrAppendConflictCase(input: OpenConflictCaseInput): Promise<ProofConflictCase> {
    if (!CONFLICT_TYPES.includes(input.conflictType)) {
      throw AppError.badRequest(`Unsupported conflict type: ${input.conflictType}`);
    }
    if (!input.conflictKey.trim()) {
      throw AppError.badRequest('conflictKey is required');
    }

    return withTransaction(async (client) => {
      const existingRes = await client.query(
        `SELECT * FROM proof_conflict_cases
         WHERE conflict_key = $1 AND status NOT IN ('resolved_accepted', 'resolved_rejected')
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [input.conflictKey],
      );

      const freshnessSnapshot = input.freshnessEvaluation
        ? {
            policyVersion: input.freshnessEvaluation.policyVersion,
            sourceType: input.freshnessEvaluation.sourceType,
            freshnessStatus: input.freshnessEvaluation.freshnessStatus,
            effectiveOutcome: input.freshnessEvaluation.effectiveOutcome,
            maxAgeSeconds: input.freshnessEvaluation.maxAgeSeconds,
            evaluatedAt: input.freshnessEvaluation.evaluatedAt,
          }
        : {};

      if (existingRes.rows[0]) {
        const existing = mapRowToCase(existingRes.rows[0] as Record<string, unknown>);
        const mergedIds = Array.from(
          new Set([...existing.proofRecordIds, ...input.proofRecordIds]),
        );
        const mergedSummary = {
          ...existing.conflictSummary,
          ...input.conflictSummary,
        };

        const updatedRes = await client.query(
          `UPDATE proof_conflict_cases
           SET proof_record_ids = $1::jsonb,
               conflict_summary = $2::jsonb,
               freshness_snapshot = $3::jsonb,
               updated_at = current_timestamp
           WHERE id = $4
           RETURNING *`,
          [
            JSON.stringify(mergedIds),
            JSON.stringify(mergedSummary),
            JSON.stringify({ ...existing.freshnessSnapshot, ...freshnessSnapshot }),
            existing.id,
          ],
        );

        return mapRowToCase(updatedRes.rows[0] as Record<string, unknown>);
      }

      const id = crypto.randomUUID();
      const uniqueIds = Array.from(new Set(input.proofRecordIds));
      const insertRes = await client.query(
        `INSERT INTO proof_conflict_cases (
          id, conflict_key, remittance_id, conflict_type, status,
          proof_record_ids, conflict_summary, freshness_snapshot
        ) VALUES ($1, $2, $3, $4, 'open', $5::jsonb, $6::jsonb, $7::jsonb)
        RETURNING *`,
        [
          id,
          input.conflictKey,
          input.remittanceId ?? null,
          input.conflictType,
          JSON.stringify(uniqueIds),
          JSON.stringify(input.conflictSummary),
          JSON.stringify(freshnessSnapshot),
        ],
      );

      return mapRowToCase(insertRes.rows[0] as Record<string, unknown>);
    });
  },

  async listConflictCases(
    filters: {
      status?: ConflictCaseStatus;
      conflictType?: ConflictType;
      limit?: number;
    } = {},
  ): Promise<ProofConflictCase[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.status) {
      params.push(filters.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filters.conflictType) {
      params.push(filters.conflictType);
      conditions.push(`conflict_type = $${params.length}`);
    }

    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 100);
    params.push(limit);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await query(
      `SELECT * FROM proof_conflict_cases
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params,
    );

    return result.rows.map((row) => mapRowToCase(row as Record<string, unknown>));
  },

  async getConflictCase(caseId: string): Promise<{
    conflictCase: ProofConflictCase;
    sourceProofs: Record<string, unknown>[];
    decisions: ProofReviewDecision[];
  }> {
    const caseRes = await query(`SELECT * FROM proof_conflict_cases WHERE id = $1 LIMIT 1`, [
      caseId,
    ]);
    if (!caseRes.rows[0]) {
      throw AppError.notFound(`Conflict case not found: ${caseId}`);
    }

    const conflictCase = mapRowToCase(caseRes.rows[0] as Record<string, unknown>);

    const sourceProofs =
      conflictCase.proofRecordIds.length > 0
        ? (
            await query(
              `SELECT * FROM canonical_proof_records WHERE id = ANY($1::uuid[]) ORDER BY ingested_at ASC`,
              [conflictCase.proofRecordIds],
            )
          ).rows
        : [];

    const decisionsRes = await query(
      `SELECT * FROM proof_review_decisions WHERE case_id = $1 ORDER BY created_at ASC`,
      [caseId],
    );

    return {
      conflictCase,
      sourceProofs: sourceProofs as Record<string, unknown>[],
      decisions: decisionsRes.rows.map((row) => mapRowToDecision(row as Record<string, unknown>)),
    };
  },

  /**
   * Record an operator review decision on a conflict case.
   * - Idempotent when `idempotencyKey` is supplied.
   * - Rejects mutations on already-resolved terminal cases (409 Conflict).
   * - Never deletes or overwrites source proof records.
   */
  async recordReviewDecision(input: RecordReviewDecisionInput): Promise<{
    conflictCase: ProofConflictCase;
    decision: ProofReviewDecision;
    idempotentReplay: boolean;
  }> {
    if (!REVIEW_DECISIONS.includes(input.decision)) {
      throw AppError.badRequest(`Unsupported review decision: ${input.decision}`);
    }
    if (!input.rationale || !input.rationale.trim()) {
      throw AppError.badRequest('A non-empty rationale is required for reviewer decisions');
    }

    return withTransaction(async (client) => {
      if (input.idempotencyKey) {
        const existingDecRes = await client.query(
          `SELECT * FROM proof_review_decisions WHERE idempotency_key = $1 LIMIT 1`,
          [input.idempotencyKey],
        );
        if (existingDecRes.rows[0]) {
          const decision = mapRowToDecision(existingDecRes.rows[0] as Record<string, unknown>);
          const caseRes = await client.query(
            `SELECT * FROM proof_conflict_cases WHERE id = $1 LIMIT 1`,
            [decision.caseId],
          );
          if (!caseRes.rows[0]) {
            throw AppError.notFound(`Conflict case not found: ${decision.caseId}`);
          }
          return {
            conflictCase: mapRowToCase(caseRes.rows[0] as Record<string, unknown>),
            decision,
            idempotentReplay: true,
          };
        }
      }

      const caseRes = await client.query(
        `SELECT * FROM proof_conflict_cases WHERE id = $1 LIMIT 1 FOR UPDATE`,
        [input.caseId],
      );
      if (!caseRes.rows[0]) {
        throw AppError.notFound(`Conflict case not found: ${input.caseId}`);
      }

      const currentCase = mapRowToCase(caseRes.rows[0] as Record<string, unknown>);
      const targetStatus = mapDecisionToTargetStatus(input.decision);
      assertValidCaseTransition(currentCase.status, targetStatus);

      if (input.decision === 'accept_proof') {
        if (!input.selectedProofId) {
          throw AppError.badRequest('selectedProofId is required when decision is accept_proof');
        }
        if (!currentCase.proofRecordIds.includes(input.selectedProofId)) {
          throw AppError.badRequest(
            `selectedProofId ${input.selectedProofId} does not belong to conflict case ${input.caseId}`,
          );
        }
      }

      const decisionId = crypto.randomUUID();
      const decisionRes = await client.query(
        `INSERT INTO proof_review_decisions (
          id, case_id, reviewer_id, reviewer_role, decision,
          selected_proof_id, rationale, previous_status, new_status, idempotency_key
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *`,
        [
          decisionId,
          currentCase.id,
          input.reviewerId,
          input.reviewerRole,
          input.decision,
          input.selectedProofId ?? null,
          input.rationale.trim(),
          currentCase.status,
          targetStatus,
          input.idempotencyKey ?? null,
        ],
      );

      const isTerminal = TERMINAL_CASE_STATUSES.has(targetStatus);
      const updatedCaseRes = await client.query(
        `UPDATE proof_conflict_cases
         SET status = $1,
             assigned_to = $2,
             resolved_proof_id = COALESCE($3, resolved_proof_id),
             resolved_at = CASE WHEN $4 THEN current_timestamp ELSE resolved_at END,
             updated_at = current_timestamp
         WHERE id = $5
         RETURNING *`,
        [
          targetStatus,
          input.reviewerId,
          input.decision === 'accept_proof' ? (input.selectedProofId ?? null) : null,
          isTerminal,
          currentCase.id,
        ],
      );

      return {
        conflictCase: mapRowToCase(updatedCaseRes.rows[0] as Record<string, unknown>),
        decision: mapRowToDecision(decisionRes.rows[0] as Record<string, unknown>),
        idempotentReplay: false,
      };
    });
  },
};
