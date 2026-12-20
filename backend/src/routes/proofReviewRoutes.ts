import { Router } from 'express';
import { requireJwtAuth, requireRoles } from '../middleware/jwtAuth.js';
import {
  listFreshnessPoliciesHandler,
  ingestCanonicalProofHandler,
  listConflictCasesHandler,
  getConflictCaseHandler,
  recordReviewDecisionHandler,
} from '../controllers/proofReviewController.js';

const router = Router();

router.get(
  '/freshness-policies',
  requireJwtAuth,
  requireRoles('admin'),
  listFreshnessPoliciesHandler,
);
router.post('/proofs/ingest', requireJwtAuth, requireRoles('admin'), ingestCanonicalProofHandler);
router.get('/cases', requireJwtAuth, requireRoles('admin'), listConflictCasesHandler);
router.get('/cases/:caseId', requireJwtAuth, requireRoles('admin'), getConflictCaseHandler);
router.post(
  '/cases/:caseId/decisions',
  requireJwtAuth,
  requireRoles('admin'),
  recordReviewDecisionHandler,
);

export default router;
