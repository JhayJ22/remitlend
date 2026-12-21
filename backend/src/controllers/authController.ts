/**
 * POST /api/auth/register (TEST/DEV ONLY)
 * Registers a test user with email and password. Returns a fake JWT.
 */
// Only import types once at the top
import { getAuditLogs, type AuditLogFilters } from '../services/auditLogService.js';
import type { Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
export const registerTestUser = asyncHandler(
  async (req: Request, res: Response, _next: NextFunction) => {
    const { email, password } = req.body;
    if (!email || !password) {
      res.status(400).json({ success: false, message: 'Email and password required' });
      return;
    }
    // In real app, insert user into DB. For test, just return a fake token.
    // Use email as publicKey for test JWT.
    const token = `test-jwt-for-${email}`;
    res.json({ success: true, token });
  },
);
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import {
  verifySignature,
  verifyChallengeTimestamp,
  generateJwtToken,
  generateRefreshToken,
  revokeToken,
  introspectToken,
  getTokenTtl,
  verifyRefreshToken,
} from '../services/authService.js';
import logger from '../utils/logger.js';
import { consumeChallenge, issueChallenge } from '../services/challengeNonceService.js';

const logAuthFailure = (req: Request, publicKey: string | undefined, reason: string): void => {
  logger.warn('Auth attempt failed', {
    ip: req.ip,
    publicKey,
    reason,
    path: req.path,
    method: req.method,
  });
};

export const requestChallenge = async (req: Request, res: Response): Promise<void> => {
  const { publicKey } = req.body;

  if (!publicKey || typeof publicKey !== 'string') {
    logAuthFailure(req, publicKey, 'missing_public_key');
    throw AppError.badRequest('Public key is required', ErrorCode.MISSING_FIELD, 'publicKey');
  }

  let challenge;
  try {
    challenge = await issueChallenge(publicKey);
  } catch (error) {
    if (error instanceof Error && error.message === 'Invalid Stellar public key') {
      logAuthFailure(req, publicKey, 'invalid_public_key');
      throw AppError.badRequest(
        'Invalid Stellar public key',
        ErrorCode.INVALID_PUBLIC_KEY,
        'publicKey',
      );
    }
    throw error;
  }

  res.status(200).json({
    success: true,
    data: challenge,
  });
};

export const login = async (req: Request, res: Response): Promise<void> => {
  const { publicKey, message, signature } = req.body;

  if (!publicKey || typeof publicKey !== 'string') {
    logAuthFailure(req, publicKey, 'missing_public_key');
    throw AppError.badRequest('Public key is required', ErrorCode.MISSING_FIELD, 'publicKey');
  }

  if (!message || typeof message !== 'string') {
    logAuthFailure(req, publicKey, 'missing_message');
    throw AppError.badRequest('Message is required', ErrorCode.MISSING_FIELD, 'message');
  }

  if (!signature || typeof signature !== 'string') {
    logAuthFailure(req, publicKey, 'missing_signature');
    throw AppError.badRequest('Signature is required', ErrorCode.MISSING_FIELD, 'signature');
  }

  const timestampMatch = message.match(/Timestamp: (\d+)/);
  if (!timestampMatch) {
    logAuthFailure(req, publicKey, 'invalid_challenge_format');
    throw AppError.badRequest('Invalid challenge message format', ErrorCode.INVALID_CHALLENGE);
  }

  const timestamp = parseInt(timestampMatch[1]!, 10);
  if (!verifyChallengeTimestamp(timestamp)) {
    logAuthFailure(req, publicKey, 'challenge_expired');
    throw AppError.unauthorized('Challenge has expired', ErrorCode.CHALLENGE_EXPIRED);
  }

  const isValidSignature = verifySignature(publicKey, message, signature);
  if (!isValidSignature) {
    logAuthFailure(req, publicKey, 'invalid_signature');
    throw AppError.unauthorized('Invalid signature', ErrorCode.INVALID_SIGNATURE);
  }

  if (!(await consumeChallenge(publicKey, message))) {
    logAuthFailure(req, publicKey, 'challenge_replayed_or_unissued');
    throw AppError.unauthorized(
      'Challenge is invalid or has already been used',
      ErrorCode.CHALLENGE_REPLAYED,
    );
  }

  const token = generateJwtToken(publicKey);
  const cookieName = process.env.JWT_COOKIE_NAME ?? 'remitlend_jwt';

  // Set secure, HTTP-only cookie to avoid leaking tokens in URL query parameters
  // for EventSource (SSE) connections.
  res.cookie(cookieName, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/',
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
  });

  res.status(200).json({
    success: true,
    data: {
      token,
      publicKey,
    },
  });
};

export async function listAuditLogs(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // ── Deprecation header for legacy ?page=N callers ───────────────────
    if (typeof req.query.page !== 'undefined') {
      res.set('Deprecation', 'true');
      res.set('Sunset', process.env.API_LEGACY_SUNSET ?? 'Fri, 31 Jul 2027 00:00:00 GMT');
      res.set('Link', '</api/v1/admin/audit-logs>; rel="successor-version"; title="Cursor pagination"');
    }

    const result = await getAuditLogs({
      actor: req.query.actor as string | undefined,
      action: req.query.action as string | undefined,
      from: req.query.from as string | undefined,
      to: req.query.to as string | undefined,
      cursor: req.query.cursor as string | undefined,
      snapshotSeq: req.query.snapshot_seq as string | undefined,
      limit: Number(req.query.limit ?? 25),
      withTotal: req.query.withTotal === 'true',
    } as AuditLogFilters);

    res.json(result);
    return;
  } catch (error) {
    next(error);
    return;
  }
}

export const verify = (req: Request, res: Response): void => {
  res.status(200).json({
    success: true,
    data: {
      publicKey: req.user?.publicKey,
      role: req.user?.role,
      scopes: req.user?.scopes,
      valid: true,
    },
  });
};

export const logout = async (req: Request, res: Response): Promise<void> => {
  if (req.user?.jti && req.user?.exp) {
    await revokeToken(req.user.jti, req.user.exp);
  }

  const cookieName = process.env.JWT_COOKIE_NAME ?? 'remitlend_jwt';
  res.clearCookie(cookieName, { path: '/' });

  res.status(200).json({
    success: true,
    data: { message: 'Logged out' },
  });
};

export const introspect = (req: Request, res: Response): void => {
  const { token } = req.body;

  if (!token || typeof token !== 'string') {
    throw AppError.badRequest('Token is required', ErrorCode.MISSING_FIELD, 'token');
  }

  const introspection = introspectToken(token);
  res.status(200).json({
    success: true,
    data: introspection,
  });
};

export const refreshAccessToken = (req: Request, res: Response): void => {
  const { refreshToken } = req.body;

  if (!refreshToken || typeof refreshToken !== 'string') {
    throw AppError.badRequest('Refresh token is required', ErrorCode.MISSING_FIELD, 'refreshToken');
  }

  const decoded = verifyRefreshToken(refreshToken);
  if (!decoded) {
    logAuthFailure(req, undefined, 'invalid_refresh_token');
    throw AppError.unauthorized('Invalid or expired refresh token', ErrorCode.TOKEN_INVALID);
  }

  const newAccessToken = generateJwtToken(decoded.publicKey);
  const newRefreshToken = generateRefreshToken(decoded.publicKey, decoded.tokenFamily);
  const ttl = getTokenTtl(newAccessToken) || 86400;

  res.status(200).json({
    success: true,
    data: {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      expiresIn: ttl,
      tokenType: 'Bearer',
    },
  });
};
