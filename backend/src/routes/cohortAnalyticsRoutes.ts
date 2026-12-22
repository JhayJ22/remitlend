/**
 * Cohort analytics REST endpoint (#734).
 *
 * GET /api/v1/analytics/cohort
 *
 * Requires JWT authentication with the `analytics` or `admin` role.
 * Enforces approved-dimension allowlist, group-size suppression
 * (MIN_COHORT_SIZE = 5), and filter-count limits (MAX_COHORT_FILTERS = 2)
 * to prevent re-identification.
 *
 * Query parameters:
 *   dimension  (required) one of: score_tier | corridor | loan_status | origination_month
 *   from       (optional) ISO 8601 datetime — defaults to 30 days ago
 *   to         (optional) ISO 8601 datetime — defaults to now
 *   filter[]   (optional) repeated param: "dimension:value" pairs (max 2)
 */

import { Router } from 'express';
import { z } from 'zod';
import { DistributedRateLimiter } from '../middleware/distributedRateLimiter.js';
import { requireJwtAuth, requireRoles } from '../middleware/jwtAuth.js';
import { validateQuery } from '../middleware/validation.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  computeCohortAnalytics,
  APPROVED_COHORT_DIMENSIONS,
  MAX_COHORT_FILTERS,
  UnapprovedCohortDimensionError,
  TooManyCohortFiltersError,
  type CohortDimension,
  type CohortFilter,
} from '../services/cohortAnalyticsService.js';
import { AppError } from '../errors/AppError.js';

const router = Router();

const cohortRateLimiter = new DistributedRateLimiter({
  windowMs: 60_000,
  max: 5,
  tier: 'user',
  keyGenerator: (req) => {
    const user = (req as unknown as { user?: { publicKey: string } }).user;
    return user?.publicKey ?? `ip:${req.ip ?? 'unknown'}`;
  },
  skip: () => process.env.NODE_ENV === 'test',
}).middleware();

const cohortQuerySchema = z.object({
  dimension: z.enum(APPROVED_COHORT_DIMENSIONS),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  /**
   * Repeated `filter` params are expressed as "dimension:value" strings.
   * Accepts a single string or an array (Express normalises both).
   * Example: ?filter=corridor:USD-NGN&filter=score_tier:A
   */
  filter: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((v) => {
      if (v === undefined) return [];
      return Array.isArray(v) ? v : [v];
    }),
});

/**
 * Parse "dimension:value" filter strings into CohortFilter objects.
 * Validation of the dimension name happens in computeCohortAnalytics.
 */
function parseFilterParams(rawFilters: string[]): CohortFilter[] {
  return rawFilters.map((f) => {
    const colonIdx = f.indexOf(':');
    if (colonIdx < 1) {
      throw AppError.badRequest(
        `Invalid filter format: "${f}". Expected "dimension:value" (e.g. corridor:USD-NGN).`,
      );
    }
    return {
      dimension: f.slice(0, colonIdx) as CohortDimension,
      value: f.slice(colonIdx + 1),
    };
  });
}

/**
 * @swagger
 * /analytics/cohort:
 *   get:
 *     summary: Cohort analytics with privacy-preserving minimum groups
 *     description: >
 *       Returns aggregated metrics for an approved cohort dimension.
 *       Segments with fewer than 5 members are suppressed (count and metrics
 *       returned as null, suppressedForPrivacy: true) to prevent
 *       re-identification. At most 2 simultaneous filter dimensions are
 *       accepted.  Requires analytics or admin role.
 *     tags: [Analytics]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: dimension
 *         required: true
 *         schema:
 *           type: string
 *           enum: [score_tier, corridor, loan_status, origination_month]
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: filter
 *         schema:
 *           type: array
 *           items: { type: string, example: "corridor:USD-NGN" }
 *         style: form
 *         explode: true
 *     responses:
 *       200:
 *         description: Cohort analytics result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: object
 *                   properties:
 *                     dimension: { type: string }
 *                     minCohortSize: { type: integer, example: 5 }
 *                     totalSegments: { type: integer }
 *                     suppressedSegments: { type: integer }
 *                     segments:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           dimensionValues: { type: object }
 *                           count: { type: integer, nullable: true }
 *                           suppressedForPrivacy: { type: boolean }
 *                           avgOriginationAmountMinorUnits: { type: string, nullable: true }
 *                           avgRepaidAmountMinorUnits: { type: string, nullable: true }
 *                           defaultRate: { type: number, nullable: true }
 *       400:
 *         description: Invalid or unapproved dimension / filter
 *       401:
 *         description: Unauthenticated
 *       403:
 *         description: Insufficient role
 *       429:
 *         description: Rate limit exceeded
 */
router.get(
  '/cohort',
  cohortRateLimiter,
  requireJwtAuth,
  requireRoles('admin'),
  validateQuery(cohortQuerySchema),
  asyncHandler(async (req, res) => {
    const q = req.query as z.infer<typeof cohortQuerySchema>;

    const minute = 60_000;
    const to = q.to ? new Date(q.to) : new Date(Math.floor(Date.now() / minute) * minute);
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 24 * 3600 * 1000);

    // Parse and validate filter count before the service call
    const filters = parseFilterParams(q.filter ?? []);
    if (filters.length > MAX_COHORT_FILTERS) {
      throw AppError.badRequest(
        `Too many filters: ${filters.length} provided, maximum is ${MAX_COHORT_FILTERS}.`,
      );
    }

    try {
      const result = await computeCohortAnalytics(q.dimension, filters, from, to);
      res.json({ success: true, data: result });
    } catch (err) {
      if (err instanceof UnapprovedCohortDimensionError) {
        throw AppError.badRequest(err.message);
      }
      if (err instanceof TooManyCohortFiltersError) {
        throw AppError.badRequest(err.message);
      }
      throw err;
    }
  }),
);

export default router;
