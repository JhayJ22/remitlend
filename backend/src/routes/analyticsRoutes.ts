import { Router } from 'express';
import { z } from 'zod';
import { DistributedRateLimiter } from '../middleware/distributedRateLimiter.js';
import { requireJwtAuth, requireRoles } from '../middleware/jwtAuth.js';
import { validateBody, validateQuery } from '../middleware/validation.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { analyticsExportRequestSchema } from '../schemas/analyticsExportSchemas.js';
import {
  createAnalyticsExport,
  downloadAnalyticsExport,
  getAnalyticsExportManifest,
  getAnalyticsExportVerificationKey,
} from '../controllers/analyticsExportController.js';
import { createSwrCacheMiddleware } from '../middleware/swrCacheMiddleware.js';
import { CacheKeys } from '../utils/cacheKeys.js';
import { ANALYTICS_BUCKETS, computeProtocolStats, computeExceptionSummary } from '../services/analyticsService.js';
import cohortAnalyticsRouter from './cohortAnalyticsRoutes.js';

const router = Router();

export const PROTOCOL_STATS_FRESH_TTL_SECONDS = 300;

const querySchema = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  bucket: z.enum(ANALYTICS_BUCKETS).default('day'),
});

/** Resolve a request's window; defaults to the last 30 days, rounded to the minute for cache reuse. */
export function resolveWindow(q: { from?: string; to?: string; bucket?: string }) {
  const minute = 60_000;
  const to = q.to ? new Date(q.to) : new Date(Math.floor(Date.now() / minute) * minute);
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 24 * 3600 * 1000);
  return { from, to, bucket: (q.bucket ?? 'day') as (typeof ANALYTICS_BUCKETS)[number] };
}

const protocolStatsRateLimiter = new DistributedRateLimiter({
  windowMs: 60 * 1000,
  max: 10,
  tier: 'ip',
  keyGenerator: (req) => `ip:${req.ip ?? 'unknown'}`,
  skip: () => process.env.NODE_ENV === 'test',
}).middleware();

const protocolStatsCache = createSwrCacheMiddleware({
  key: (req) => {
    const { from, to, bucket } = resolveWindow(req.query as Record<string, string>);
    return CacheKeys.protocolStats(from.toISOString(), to.toISOString(), bucket);
  },
  compute: (req) => {
    const { from, to, bucket } = resolveWindow(req.query as Record<string, string>);
    return computeProtocolStats(from, to, bucket);
  },
  version: 1,
  freshTtl: PROTOCOL_STATS_FRESH_TTL_SECONDS,
  staleTtl: PROTOCOL_STATS_FRESH_TTL_SECONDS * 2,
});

/**
 * @swagger
 * /analytics/protocol-stats:
 *   get:
 *     summary: Protocol-wide aggregated metrics
 *     description: >
 *       Returns loans by status, time-bucketed origination/repayment volume, default rate by
 *       corridor and credit score distribution. Cached with stale-while-revalidate (5 min).
 *       Rate limited to 10 requests/minute per IP.
 *     tags: [Analytics]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: bucket
 *         schema: { type: string, enum: [day, week, month], default: day }
 *     responses:
 *       200:
 *         description: Protocol statistics
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 loansByStatus: { type: object, additionalProperties: { type: integer } }
 *                 volumeByBucket:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       timestamp: { type: string, format: date-time }
 *                       totalOriginated: { type: string }
 *                       totalRepaid: { type: string }
 *                 defaultRateByCorridor: { type: object, additionalProperties: { type: number } }
 *                 scoreDistribution:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       bucket: { type: string }
 *                       count: { type: integer }
 *       429:
 *         description: Rate limit exceeded
 */
router.get(
  '/protocol-stats',
  protocolStatsRateLimiter,
  requireJwtAuth,
  validateQuery(querySchema),
  protocolStatsCache,
);

const exceptionsQuerySchema = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

/**
 * @swagger
 * /analytics/exceptions:
 *   get:
 *     summary: Settlement and payout exceptions aggregated by source and age
 *     description: >
 *       Returns open/critical reconciliation discrepancies (settlement and payout
 *       exceptions) grouped by source and age bucket, plus a recent list. Read-only:
 *       no financial data is corrected. Permissioned to admins.
 *     tags: [Analytics]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Exception summary
 */
router.get(
  '/exceptions',
  protocolStatsRateLimiter,
  requireJwtAuth,
  requireRoles('admin'),
  validateQuery(exceptionsQuerySchema),
  asyncHandler(async (req, res) => {
    const minute = 60_000;
    const to = req.query.to ? new Date(String(req.query.to)) : new Date(Math.floor(Date.now() / minute) * minute);
    const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 30 * 24 * 3600 * 1000);
    const summary = await computeExceptionSummary(from, to);
    res.json(summary);
  }),
);

/**
 * @swagger
 * /analytics/reports/exports:
 *   post:
 *     summary: Issue a signed, lineage-aware manifest for a regulated analytics report
 *     description: >
 *       Generates the canonical report bytes server-side (protocol aggregates,
 *       settlement exceptions, or the reconciliation discrepancy ledger) and
 *       returns a signed manifest binding the payload digest, schema version,
 *       resolved filters, source checkpoints, money units, and redaction
 *       policy. settlement_exceptions and discrepancy_ledger require the
 *       admin role. Subject-level identifiers are pseudonymised; amounts stay
 *       exact integer stroop strings.
 *     tags: [Analytics]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reportType]
 *             properties:
 *               reportType:
 *                 type: string
 *                 enum: [protocol_stats, settlement_exceptions, discrepancy_ledger]
 *               format:
 *                 type: string
 *                 enum: [csv, json]
 *                 default: csv
 *               filters:
 *                 type: object
 *                 properties:
 *                   from: { type: string, format: date-time }
 *                   to: { type: string, format: date-time }
 *                   bucket: { type: string, enum: [day, week, month] }
 *                   status: { type: string, enum: [open, resolved] }
 *                   severity: { type: string, enum: [info, warning, critical] }
 *     responses:
 *       201:
 *         description: Signed manifest plus the canonical payload and download URLs
 *       400:
 *         description: Invalid report type, format, or filter window
 *       401:
 *         description: Missing JWT
 *       403:
 *         description: Report requires the admin role
 *       503:
 *         description: Signing key or report/lineage dependencies unavailable
 */
router.post(
  '/reports/exports',
  protocolStatsRateLimiter,
  requireJwtAuth,
  validateBody(analyticsExportRequestSchema),
  asyncHandler(createAnalyticsExport),
);

/**
 * @swagger
 * /analytics/reports/exports/{manifestId}:
 *   get:
 *     summary: Download the exact report bytes sealed by a manifest
 *     description: >
 *       Replays the persisted canonical payload for an issued export manifest.
 *       The response carries the manifest id and the signed manifest in
 *       URL-encoded X-Export-Manifest headers so the download can be verified
 *       against the published verification key without a second request.
 *     tags: [Analytics]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: manifestId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Canonical report bytes (CSV or JSON)
 *       401:
 *         description: Missing JWT
 *       403:
 *         description: Report requires the admin role
 *       404:
 *         description: Unknown manifest id
 */
router.get(
  '/reports/exports/:manifestId',
  requireJwtAuth,
  asyncHandler(downloadAnalyticsExport),
);

/**
 * @swagger
 * /analytics/reports/exports/{manifestId}/manifest:
 *   get:
 *     summary: Fetch the signed manifest for an issued export
 *     tags: [Analytics]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: manifestId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Signed manifest
 *       401:
 *         description: Missing JWT
 *       404:
 *         description: Unknown manifest id
 */
router.get(
  '/reports/exports/:manifestId/manifest',
  requireJwtAuth,
  asyncHandler(getAnalyticsExportManifest),
);

/**
 * @swagger
 * /analytics/reports/verification-key:
 *   get:
 *     summary: Public verification key for analytics export manifests
 *     description: >
 *       Returns the Ed25519 public key that verifies analytics export manifest
 *       signatures. Public endpoint; no private signing material is exposed.
 *     tags: [Analytics]
 *     responses:
 *       200:
 *         description: Verification key
 *       503:
 *         description: No valid signing key configured
 */
router.get('/reports/verification-key', asyncHandler(getAnalyticsExportVerificationKey));

// ── Cohort analytics (#734) ────────────────────────────────────────────────────
router.use(cohortAnalyticsRouter);

export default router;
