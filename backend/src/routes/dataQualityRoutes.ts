import { Router } from 'express';
import { requireJwtAuth, requireRoles } from '../middleware/jwtAuth.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  listDataQualityContracts,
  runDataQualityContracts,
  getDataQualityContract,
} from '../controllers/dataQualityContractController.js';

const router = Router();

/**
 * @swagger
 * /admin/data-quality/contracts:
 *   get:
 *     summary: List data quality contracts with latest run results
 *     description: >
 *       Returns the full static contract registry enriched with the most
 *       recent run result for each contract. Responds 200 when all critical
 *       contracts pass, 503 when any critical contract has a failing latest
 *       result. Read-only; never modifies financial data.
 *     tags: [Admin]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: All critical contracts passing
 *       401:
 *         description: Missing JWT
 *       403:
 *         description: Non-admin role
 *       503:
 *         description: One or more critical contracts are failing
 */
router.get(
  '/contracts',
  requireJwtAuth,
  requireRoles('admin'),
  asyncHandler(listDataQualityContracts),
);

/**
 * @swagger
 * /admin/data-quality/contracts/run:
 *   post:
 *     summary: Trigger an on-demand data quality contract run
 *     description: >
 *       Runs all enabled contracts (or a named subset), persists each result
 *       to the append-only data_quality_contract_runs table, and returns the
 *       full report. Responds 200 when all contracts pass, 503 when any
 *       critical contract fails. No financial side effects.
 *     tags: [Admin]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               contractNames:
 *                 type: array
 *                 items: { type: string }
 *                 description: Optional subset of contract names to run.
 *     responses:
 *       200:
 *         description: All requested contracts passed
 *       400:
 *         description: Invalid contractNames
 *       401:
 *         description: Missing JWT
 *       403:
 *         description: Non-admin role
 *       503:
 *         description: One or more critical contracts failed
 */
router.post(
  '/contracts/run',
  requireJwtAuth,
  requireRoles('admin'),
  asyncHandler(runDataQualityContracts),
);

/**
 * @swagger
 * /admin/data-quality/contracts/{name}:
 *   get:
 *     summary: Fetch a single data quality contract with run history
 *     description: >
 *       Returns the static contract definition and the most recent run results
 *       from the append-only audit trail.
 *     tags: [Admin]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         required: false
 *         schema: { type: integer, default: 50, maximum: 200 }
 *     responses:
 *       200:
 *         description: Contract definition and run history
 *       401:
 *         description: Missing JWT
 *       403:
 *         description: Non-admin role
 *       404:
 *         description: Unknown contract name
 */
router.get(
  '/contracts/:name',
  requireJwtAuth,
  requireRoles('admin'),
  asyncHandler(getDataQualityContract),
);

export default router;
