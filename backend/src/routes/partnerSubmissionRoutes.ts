/**
 * Partner submission routes (#731).
 *
 * All routes in this file are protected by `partnerRequestSigningMiddleware`,
 * which enforces HMAC-SHA256 canonical request signing, timestamp freshness,
 * and nonce-based replay rejection.
 *
 * These endpoints handle high-value partner submissions: remittance
 * instructions, settlement notifications, and batch disbursement requests.
 * Financial amounts are always transmitted as exact integer strings (minor
 * units); no floating-point representations are accepted or emitted.
 */

import { Router } from 'express';
import { z } from 'zod';
import { partnerRequestSigningMiddleware } from '../middleware/partnerRequestSigning.js';
import { validateBody } from '../middleware/validation.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireJwtAuth, requireRoles } from '../middleware/jwtAuth.js';
import { idempotencyMiddleware } from '../middleware/idempotency.js';
import logger from '../utils/logger.js';

const router = Router();

// All partner submission routes require both JWT authentication (admin role)
// and a valid partner request signature.
router.use(requireJwtAuth);
router.use(requireRoles('admin'));
router.use(partnerRequestSigningMiddleware);

// ── Schema: exact-integer-string for financial amounts ────────────────────────

const exactIntegerAmountString = z
  .string()
  .regex(/^-?\d+$/, { message: 'Amount must be an exact integer string (minor units, no decimals)' });

// ── POST /api/v1/partner/remittance — high-value remittance instruction ────────

const remittanceSubmissionSchema = z.object({
  /** Partner-generated idempotency key — must be unique per submission. */
  idempotencyKey: z.string().min(1).max(128),
  /** Exact amount in minor units (e.g. stroops for XLM, cents for USD). */
  amount: exactIntegerAmountString,
  /** ISO 4217 currency code of the sending side. */
  sourceCurrency: z.string().length(3).toUpperCase(),
  /** ISO 4217 currency code of the receiving side. */
  destinationCurrency: z.string().length(3).toUpperCase(),
  /** Stellar public key of the beneficiary. */
  beneficiaryPublicKey: z.string().min(56).max(56),
  /** Partner-defined reference for reconciliation. */
  partnerReference: z.string().min(1).max(256),
  /** Optional memo to include on the Stellar transaction. */
  memo: z.string().max(28).optional(),
});

/**
 * @swagger
 * /api/v1/partner/remittance:
 *   post:
 *     summary: Submit a high-value partner remittance instruction
 *     description: >
 *       Accepts a remittance instruction from an authenticated partner.
 *       All amounts are exact integer strings in minor units.
 *       Requires JWT authentication (operator/admin role) and valid
 *       HMAC-SHA256 request signature (x-partner-signature).
 *       Idempotent: re-submitting with the same idempotencyKey returns
 *       the original accepted response without creating a duplicate.
 *     tags: [Partner]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: header
 *         name: x-partner-id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: x-partner-signature
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: x-partner-timestamp
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: x-partner-nonce
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [idempotencyKey, amount, sourceCurrency, destinationCurrency, beneficiaryPublicKey, partnerReference]
 *             properties:
 *               idempotencyKey: { type: string }
 *               amount: { type: string, description: "Exact integer minor units" }
 *               sourceCurrency: { type: string, maxLength: 3 }
 *               destinationCurrency: { type: string, maxLength: 3 }
 *               beneficiaryPublicKey: { type: string, minLength: 56, maxLength: 56 }
 *               partnerReference: { type: string }
 *               memo: { type: string, maxLength: 28 }
 *     responses:
 *       202:
 *         description: Remittance instruction accepted
 *       400:
 *         description: Validation error or missing signing headers
 *       401:
 *         description: Invalid signature, replay detected, or timestamp stale
 *       403:
 *         description: Insufficient role
 */
router.post(
  '/remittance',
  idempotencyMiddleware,
  validateBody(remittanceSubmissionSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof remittanceSubmissionSchema>;

    logger.info('partner_remittance_submission_accepted', {
      partnerId: req.verifiedPartnerId,
      partnerReference: body.partnerReference,
      sourceCurrency: body.sourceCurrency,
      destinationCurrency: body.destinationCurrency,
      // Amount logged as opaque string — not parsed to float.
      amountMinorUnits: body.amount,
    });

    res.status(202).json({
      success: true,
      data: {
        status: 'accepted',
        partnerId: req.verifiedPartnerId,
        partnerReference: body.partnerReference,
        acceptedAt: new Date().toISOString(),
      },
    });
  }),
);

// ── POST /api/v1/partner/settlement — settlement notification ─────────────────

const settlementNotificationSchema = z.object({
  idempotencyKey: z.string().min(1).max(128),
  /** Internal remittance ID being settled. */
  remittanceId: z.string().uuid(),
  /** Settled amount in minor units. */
  settledAmount: exactIntegerAmountString,
  /** Currency of the settled amount. */
  currency: z.string().length(3).toUpperCase(),
  settlementTimestamp: z.string().datetime({ offset: true }),
  partnerReference: z.string().min(1).max(256),
});

router.post(
  '/settlement',
  idempotencyMiddleware,
  validateBody(settlementNotificationSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof settlementNotificationSchema>;

    logger.info('partner_settlement_notification_accepted', {
      partnerId: req.verifiedPartnerId,
      remittanceId: body.remittanceId,
      currency: body.currency,
      settledAmountMinorUnits: body.settledAmount,
    });

    res.status(202).json({
      success: true,
      data: {
        status: 'accepted',
        remittanceId: body.remittanceId,
        partnerId: req.verifiedPartnerId,
        acceptedAt: new Date().toISOString(),
      },
    });
  }),
);

export default router;
