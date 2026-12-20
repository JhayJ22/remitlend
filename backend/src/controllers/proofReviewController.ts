/**
 * Canonical proof ingestion, freshness policy, and operator review queue controller (#661, #662, #664).
 */

import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { AppError } from '../errors/AppError.js';
import { canonicalProofService } from '../services/canonicalProofService.js';
import { listFreshnessPolicies } from '../services/evidenceFreshnessService.js';
import {
  proofReviewQueueService,
  type ConflictCaseStatus,
  type ConflictType,
} from '../services/proofReviewQueueService.js';
import { evidenceDeduplicationService } from '../services/evidenceDeduplicationService.js';

/** GET /api/admin/proof-review/freshness-policies */
export const listFreshnessPoliciesHandler = asyncHandler(
  async (_req: Request, res: Response): Promise<void> => {
    res.json({
      success: true,
      data: { policies: listFreshnessPolicies() },
    });
  },
);

/** POST /api/admin/proof-review/proofs/ingest */
export const ingestCanonicalProofHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const { sourceType, sourceIdentity, remittanceId, borrowerId, payload, evaluatedAt } = req.body;
    if (!sourceType || !sourceIdentity || !payload || typeof payload !== 'object') {
      throw AppError.badRequest('sourceType, sourceIdentity, and payload object are required');
    }

    const result = await canonicalProofService.ingestProviderEvidence({
      sourceType,
      sourceIdentity,
      remittanceId,
      borrowerId,
      payload,
      evaluatedAt,
    });

    res.status(result.created ? 201 : 200).json({
      success: true,
      data: result,
    });
  },
);

/** GET /api/admin/proof-review/cases */
export const listConflictCasesHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const status =
      typeof req.query.status === 'string' ? (req.query.status as ConflictCaseStatus) : undefined;
    const conflictType =
      typeof req.query.conflictType === 'string'
        ? (req.query.conflictType as ConflictType)
        : undefined;
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;

    const cases = await proofReviewQueueService.listConflictCases({
      status,
      conflictType,
      limit,
    });

    res.json({
      success: true,
      data: { cases },
    });
  },
);

/** GET /api/admin/proof-review/cases/:caseId */
export const getConflictCaseHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const caseId = String(req.params.caseId ?? '');
    if (!caseId) {
      throw AppError.badRequest('caseId is required');
    }

    const result = await proofReviewQueueService.getConflictCase(caseId);
    res.json({
      success: true,
      data: result,
    });
  },
);

/** POST /api/admin/proof-review/cases/:caseId/decisions */
export const recordReviewDecisionHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const caseId = String(req.params.caseId ?? '');
    if (!caseId) {
      throw AppError.badRequest('caseId is required');
    }

    const reviewerId = req.user?.publicKey;
    const reviewerRole = req.user?.role ?? 'admin';
    if (!reviewerId) {
      throw AppError.unauthorized('Reviewer identity is required');
    }

    const headerKey = req.header('Idempotency-Key');
    const idempotencyKey =
      typeof req.body.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
        ? req.body.idempotencyKey.trim()
        : headerKey?.trim() || undefined;

    const result = await proofReviewQueueService.recordReviewDecision({
      caseId,
      reviewerId,
      reviewerRole,
      decision: req.body.decision,
      selectedProofId: req.body.selectedProofId,
      rationale: req.body.rationale,
      idempotencyKey,
    });

    res.status(result.idempotentReplay ? 200 : 201).json({
      success: true,
      data: result,
    });
  },
);

/** POST /api/admin/proof-review/dedup/resolve (#668) */
export const resolveDuplicateEvidenceHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const group = await evidenceDeduplicationService.resolveEvidence(req.body);
    res.status(200).json({
      success: true,
      data: group,
    });
  },
);

/** GET /api/admin/proof-review/dedup/:dedupKey (#668) */
export const getDedupGroupHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const dedupKey = String(req.params.dedupKey ?? '');
    if (!dedupKey) {
      throw AppError.badRequest('dedupKey is required');
    }
    const group = await evidenceDeduplicationService.getDedupGroup(dedupKey);
    res.json({
      success: true,
      data: group,
    });
  },
);

/** POST /api/admin/proof-review/dedup/:dedupKey/credit (#668) */
export const applyDedupCreditHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const dedupKey = String(req.params.dedupKey ?? '');
    const headerKey = req.header('Idempotency-Key');
    const idempotencyKey =
      typeof req.body.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
        ? req.body.idempotencyKey.trim()
        : headerKey?.trim() || '';

    const result = await evidenceDeduplicationService.applyCreditOnce(dedupKey, idempotencyKey);
    res.status(result.alreadyCredited ? 200 : 201).json({
      success: true,
      data: result,
    });
  },
);
