/**
 * Express middleware for partner request signing (#731).
 *
 * Validates that high-value partner submissions carry a valid HMAC-SHA256
 * signature, a fresh timestamp, and a unique nonce. Fails closed on any
 * ambiguous input.
 *
 * Required request headers:
 *   x-partner-id        — partner identifier (must have a key record in DB)
 *   x-partner-signature — HMAC-SHA256 hex of the canonical string
 *   x-partner-timestamp — Unix epoch seconds (string)
 *   x-partner-nonce     — 128-bit minimum entropy hex string (at least 32 chars)
 *
 * Secret resolution
 * ─────────────────
 * Raw secrets are never stored in the database — only their SHA-256 hash.
 * This middleware loads secrets from the environment variable
 * `PARTNER_SIGNING_SECRETS`, a JSON object mapping partnerId to an array of
 * raw secrets (current and, during rotation, the overlap secret):
 *
 *   PARTNER_SIGNING_SECRETS={"partner-a":["new-secret","old-overlap-secret"]}
 *
 * The service builds a lookup table of hash → rawSecret so the DB-stored
 * hash can be used to identify which secret to verify against.
 *
 * Error responses
 * ───────────────
 * 400 BAD_REQUEST      — missing or malformed headers
 * 401 UNAUTHORIZED     — signature invalid, replay detected, or key not found
 * 401 UNAUTHORIZED     — timestamp outside the per-partner window
 */

import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors/AppError.js';
import {
  verifyPartnerRequest,
  signPartnerRequest,
  PartnerSignatureError,
  PartnerTimestampError,
  PartnerReplayError,
  PartnerKeyNotFoundError,
  hashPartnerSecret,
  PARTNER_ID_HEADER,
  PARTNER_SIGNATURE_HEADER,
  PARTNER_TIMESTAMP_HEADER,
  PARTNER_NONCE_HEADER,
} from '../services/partnerSigningService.js';
import logger from '../utils/logger.js';

declare global {
  namespace Express {
    interface Request {
      /** Set by partnerRequestSigningMiddleware once the request is verified. */
      verifiedPartnerId?: string;
    }
  }
}

/**
 * Build the secretsByHash lookup from the PARTNER_SIGNING_SECRETS environment
 * variable. Returned map: SHA-256(secret) → rawSecret.
 *
 * We build this map per-request so key rotations in the env var take effect
 * immediately without a restart. The map is small (O(partners × keys_per_partner)).
 */
function buildSecretsByHashForPartner(partnerId: string): Record<string, string> {
  const raw = process.env.PARTNER_SIGNING_SECRETS ?? '{}';
  let all: Record<string, string[]>;
  try {
    all = JSON.parse(raw) as Record<string, string[]>;
  } catch {
    logger.error('PARTNER_SIGNING_SECRETS is not valid JSON', { partnerId });
    return {};
  }

  const secrets: string[] = Array.isArray(all[partnerId]) ? all[partnerId] : [];
  const result: Record<string, string> = {};
  for (const s of secrets) {
    if (s) result[hashPartnerSecret(s)] = s;
  }
  return result;
}

/**
 * Express middleware that enforces partner request signing on the route it is
 * applied to. Apply to any route that handles high-value partner submissions.
 */
export async function partnerRequestSigningMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const partnerId = req.headers[PARTNER_ID_HEADER];
  const signature = req.headers[PARTNER_SIGNATURE_HEADER];
  const timestamp = req.headers[PARTNER_TIMESTAMP_HEADER];
  const nonce = req.headers[PARTNER_NONCE_HEADER];

  // Validate header presence and type
  if (!partnerId || typeof partnerId !== 'string') {
    return next(
      AppError.badRequest(
        `Missing or invalid ${PARTNER_ID_HEADER} header. High-value partner submissions require partner identification.`,
      ),
    );
  }

  if (!signature || typeof signature !== 'string') {
    return next(
      AppError.badRequest(
        `Missing ${PARTNER_SIGNATURE_HEADER} header. All partner submissions must be signed.`,
      ),
    );
  }

  if (!timestamp || typeof timestamp !== 'string') {
    return next(AppError.badRequest(`Missing ${PARTNER_TIMESTAMP_HEADER} header.`));
  }

  if (!nonce || typeof nonce !== 'string') {
    return next(AppError.badRequest(`Missing ${PARTNER_NONCE_HEADER} header.`));
  }

  const secretsByHash = buildSecretsByHashForPartner(partnerId);

  const bodyForVerification =
    typeof req.body === 'string' ? req.body : (req.body as Record<string, unknown>) ?? null;

  try {
    await verifyPartnerRequest({
      partnerId,
      method: req.method,
      path: req.path,
      body: bodyForVerification,
      signature,
      timestamp,
      nonce,
      secretsByHash,
    });

    req.verifiedPartnerId = partnerId;
    next();
  } catch (err) {
    if (err instanceof PartnerReplayError) {
      logger.warn('partner_request_replay_detected', {
        partnerId,
        path: req.path,
        nonce,
        timestamp,
      });
      return next(
        AppError.unauthorized(
          'Replay detected: this nonce has already been used. Generate a fresh nonce for each request.',
        ),
      );
    }

    if (err instanceof PartnerTimestampError) {
      return next(AppError.unauthorized(err.message));
    }

    if (err instanceof PartnerSignatureError) {
      logger.warn('partner_request_signature_invalid', { partnerId, path: req.path });
      return next(AppError.unauthorized('Partner request signature invalid.'));
    }

    if (err instanceof PartnerKeyNotFoundError) {
      logger.warn('partner_request_key_not_found', { partnerId, path: req.path });
      return next(
        AppError.unauthorized(
          `No active signing key found for partner. Ensure key registration is complete.`,
        ),
      );
    }

    logger.error('partner_request_signing_unexpected_error', { err, partnerId, path: req.path });
    return next(AppError.internal('Failed to verify partner request signature.'));
  }
}

/**
 * Build the headers a partner client must attach to every request.
 * This is the client-side counterpart of partnerRequestSigningMiddleware and
 * is used in tests and integration tooling.
 */
export function buildPartnerRequestHeaders(
  partnerId: string,
  method: string,
  path: string,
  body: Record<string, unknown> | string | null | undefined,
  secret: string,
): Record<string, string> {
  const { signature, timestamp, nonce } = signPartnerRequest(method, path, body, secret);
  return {
    [PARTNER_ID_HEADER]: partnerId,
    [PARTNER_SIGNATURE_HEADER]: signature,
    [PARTNER_TIMESTAMP_HEADER]: timestamp,
    [PARTNER_NONCE_HEADER]: nonce,
  };
}
