/**
 * Partner request signing service (#731).
 *
 * Implements canonical request serialisation, timestamp-window validation,
 * per-partner nonce storage, replay rejection, and zero-downtime key rotation
 * for high-value partner submissions.
 *
 * Design decisions
 * ────────────────
 * Canonical serialisation
 *   METHOD\nPATH\nCANONICAL_BODY\nTIMESTAMP\nNONCE
 *   Body canonicalisation: JSON.stringify with keys sorted alphabetically
 *   (deep). This removes ambiguity caused by key-ordering differences between
 *   partner SDKs. The canonical form is published in the test-vector suite
 *   (see partnerRequestSigning.test.ts) so partners can reproduce it.
 *
 * Timestamp window
 *   Each partner key carries a `timestamp_window_seconds` value (default 300 s).
 *   Requests outside the window are rejected before nonce lookup to bound
 *   the nonce table's effective growth.
 *
 * Nonce storage
 *   A (partner_id, nonce) pair is inserted into `partner_request_nonces` inside
 *   the same DB transaction as the nonce-existence check. The unique constraint
 *   makes replay detection atomic and durable — a replay attempt raises
 *   `PartnerReplayError` regardless of concurrency.
 *
 * Fail closed
 *   Any ambiguous input (missing headers, non-hex signature, body that cannot be
 *   serialised) results in rejection. The middleware never allows a request
 *   through on an error path.
 *
 * Key rotation (zero-downtime overlap)
 *   During rotation: the new key is marked active, the old key is flagged
 *   `is_overlap = true`. Both are accepted for verification; signing always
 *   uses the new (active, non-overlap) key. After the overlap window expires
 *   the old key is revoked and removed from the accepted set.
 */

import crypto from 'crypto';
import { query } from '../db/connection.js';
import logger from '../utils/logger.js';

// ── Error types ───────────────────────────────────────────────────────────────

export class PartnerSignatureError extends Error {
  readonly code = 'PARTNER_SIGNATURE_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'PartnerSignatureError';
  }
}

export class PartnerTimestampError extends Error {
  readonly code = 'PARTNER_TIMESTAMP_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'PartnerTimestampError';
  }
}

export class PartnerReplayError extends Error {
  readonly code = 'PARTNER_REPLAY_DETECTED';
  constructor(message: string) {
    super(message);
    this.name = 'PartnerReplayError';
  }
}

export class PartnerKeyNotFoundError extends Error {
  readonly code = 'PARTNER_KEY_NOT_FOUND';
  constructor(partnerId: string) {
    super(`No active signing key found for partner: ${partnerId}`);
    this.name = 'PartnerKeyNotFoundError';
  }
}

// ── Constants ─────────────────────────────────────────────────────────────────

export const PARTNER_SIGNATURE_HEADER = 'x-partner-signature';
export const PARTNER_TIMESTAMP_HEADER = 'x-partner-timestamp';
export const PARTNER_NONCE_HEADER = 'x-partner-nonce';
export const PARTNER_ID_HEADER = 'x-partner-id';

/** Minimum nonce length in hex characters (128 bits = 32 hex chars). */
const MIN_NONCE_HEX_LENGTH = 32;

// ── Canonical serialisation ───────────────────────────────────────────────────

/**
 * Recursively sort an object's keys alphabetically so the canonical JSON
 * representation is deterministic regardless of key-insertion order.
 */
function sortObjectKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObjectKeysDeep);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortObjectKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Build the canonical string representation of a request that must be signed.
 *
 * Format:
 *   METHOD\nPATH\nCANONICAL_BODY\nTIMESTAMP\nNONCE
 *
 * where CANONICAL_BODY is `JSON.stringify(sortedKeys(body))` for object bodies,
 * or the raw string for string bodies, or the empty string for bodyless methods.
 */
export function buildCanonicalString(
  method: string,
  path: string,
  body: string | Record<string, unknown> | null | undefined,
  timestamp: string,
  nonce: string,
): string {
  const METHOD = method.toUpperCase();
  const bodyStr =
    body === null || body === undefined
      ? ''
      : typeof body === 'string'
        ? body
        : JSON.stringify(sortObjectKeysDeep(body));

  return `${METHOD}\n${path}\n${bodyStr}\n${timestamp}\n${nonce}`;
}

// ── Signing ───────────────────────────────────────────────────────────────────

/**
 * Sign a canonical string with HMAC-SHA256.
 * Returns the hex-encoded signature plus the timestamp and a fresh nonce.
 */
export function signPartnerRequest(
  method: string,
  path: string,
  body: string | Record<string, unknown> | null | undefined,
  secret: string,
): { signature: string; timestamp: string; nonce: string } {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomBytes(16).toString('hex'); // 128 bits

  const canonical = buildCanonicalString(method, path, body, timestamp, nonce);
  const signature = crypto.createHmac('sha256', secret).update(canonical).digest('hex');

  return { signature, timestamp, nonce };
}

// ── Verification helpers ──────────────────────────────────────────────────────

/**
 * Verify a signature against a secret using constant-time comparison.
 * Returns false (never throws) on any crypto failure.
 */
function timingSafeVerify(canonical: string, signature: string, secret: string): boolean {
  try {
    const expected = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
    return (
      expected.length === signature.length &&
      crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))
    );
  } catch {
    return false;
  }
}

/**
 * Retrieve the active signing secrets for a partner from the database.
 * Returns an array of `{ secret, windowSeconds }` for the current key plus
 * any overlap key still in its rotation window.
 *
 * Secrets are retrieved via their hash stored in `partner_signing_keys`; the
 * raw secret is passed in by the caller (from environment or secrets manager)
 * and matched by hash to identify which key is active.
 */
export interface PartnerKeyRecord {
  id: string;
  partnerId: string;
  keyVersion: number;
  secretHash: string;
  isActive: boolean;
  isOverlap: boolean;
  timestampWindowSeconds: number;
}

export async function getActivePartnerKeys(partnerId: string): Promise<PartnerKeyRecord[]> {
  const result = await query(
    `SELECT id, partner_id, key_version, secret_hash, is_active, is_overlap,
            timestamp_window_seconds
       FROM partner_signing_keys
      WHERE partner_id = $1
        AND (is_active = true OR is_overlap = true)
        AND revoked_at IS NULL
      ORDER BY key_version DESC`,
    [partnerId],
  );

  return (result.rows as Array<{
    id: string;
    partner_id: string;
    key_version: number;
    secret_hash: string;
    is_active: boolean;
    is_overlap: boolean;
    timestamp_window_seconds: number;
  }>).map((r) => ({
    id: r.id,
    partnerId: r.partner_id,
    keyVersion: r.key_version,
    secretHash: r.secret_hash,
    isActive: r.is_active,
    isOverlap: r.is_overlap,
    timestampWindowSeconds: r.timestamp_window_seconds,
  }));
}

/**
 * Hash a secret for storage. Only the hash is persisted; raw secret never
 * enters the database.
 */
export function hashPartnerSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

// ── Nonce management ──────────────────────────────────────────────────────────

/**
 * Atomically record a nonce. Throws `PartnerReplayError` if the (partner_id,
 * nonce) pair already exists.
 */
export async function recordNonce(
  partnerId: string,
  nonce: string,
  requestTimestamp: Date,
  method: string,
  path: string,
): Promise<void> {
  try {
    await query(
      `INSERT INTO partner_request_nonces
         (partner_id, nonce, request_timestamp, request_method, request_path)
       VALUES ($1, $2, $3, $4, $5)`,
      [partnerId, nonce, requestTimestamp.toISOString(), method.toUpperCase(), path],
    );
  } catch (err: unknown) {
    // PostgreSQL unique-violation code is '23505'
    const pgCode = (err as { code?: string }).code;
    if (pgCode === '23505') {
      throw new PartnerReplayError(
        `Replay detected: nonce "${nonce}" already used for partner "${partnerId}"`,
      );
    }
    throw err;
  }
}

/**
 * Prune nonces older than `olderThanSeconds`. Should be called by a
 * maintenance cron job. Returns the number of rows deleted.
 */
export async function pruneExpiredNonces(olderThanSeconds: number): Promise<number> {
  const result = await query(
    `DELETE FROM partner_request_nonces
      WHERE request_timestamp < NOW() - ($1 || ' seconds')::interval
      RETURNING id`,
    [olderThanSeconds],
  );
  return result.rows.length;
}

// ── Full verification pipeline ────────────────────────────────────────────────

export interface VerifyPartnerRequestParams {
  partnerId: string;
  method: string;
  path: string;
  body: string | Record<string, unknown> | null | undefined;
  signature: string;
  timestamp: string;
  nonce: string;
  /**
   * Secrets indexed by their hash (SHA-256 hex). The caller must supply the
   * raw secret values keyed by hash so this service can verify without
   * accessing the raw secret from the DB (the DB only stores hashes).
   *
   * In production the secrets are loaded from an environment variable or a
   * secrets manager and passed here by the middleware; they are never logged
   * or persisted.
   */
  secretsByHash: Record<string, string>;
}

/**
 * Full partner-request verification pipeline:
 *
 * 1. Validate nonce format (min 128-bit entropy hex).
 * 2. Validate timestamp format.
 * 3. Load active key records from DB and cross-reference with provided secrets.
 * 4. Check timestamp freshness against per-key window.
 * 5. Verify HMAC-SHA256 signature against all active secrets (fail closed).
 * 6. Record nonce (atomic, replay-safe).
 * 7. Audit log the successful verification.
 *
 * Throws specific typed errors for each failure mode so the middleware can
 * return accurate HTTP status codes without leaking internals.
 */
export async function verifyPartnerRequest(params: VerifyPartnerRequestParams): Promise<void> {
  const { partnerId, method, path, body, signature, timestamp, nonce, secretsByHash } = params;

  // 1. Validate nonce format
  if (!nonce || nonce.length < MIN_NONCE_HEX_LENGTH || !/^[0-9a-f]+$/i.test(nonce)) {
    throw new PartnerSignatureError(
      `Invalid nonce format: must be at least ${MIN_NONCE_HEX_LENGTH} hex characters`,
    );
  }

  // 2. Validate timestamp
  const ts = parseInt(timestamp, 10);
  if (isNaN(ts) || timestamp !== ts.toString()) {
    throw new PartnerTimestampError('Invalid timestamp: must be a Unix epoch integer (seconds)');
  }

  // 3. Load active keys from DB
  const keyRecords = await getActivePartnerKeys(partnerId);
  if (keyRecords.length === 0) {
    throw new PartnerKeyNotFoundError(partnerId);
  }

  // 4. Find matching secrets (cross-reference DB hash with caller-supplied secrets)
  const matchingSecrets: Array<{ secret: string; windowSeconds: number }> = [];
  for (const rec of keyRecords) {
    const secret = secretsByHash[rec.secretHash];
    if (secret !== undefined) {
      matchingSecrets.push({ secret, windowSeconds: rec.timestampWindowSeconds });
    }
  }

  if (matchingSecrets.length === 0) {
    // No supplied secret matched any active DB record — misconfiguration or
    // the partner key was revoked since this request was signed.
    throw new PartnerKeyNotFoundError(`${partnerId} (no matching secret in secrets store)`);
  }

  // 5. Timestamp freshness — use the smallest window among matching keys (most restrictive)
  const windowSeconds = Math.min(...matchingSecrets.map((s) => s.windowSeconds));
  const now = Math.floor(Date.now() / 1000);
  const age = now - ts;
  if (age < 0 || age > windowSeconds) {
    throw new PartnerTimestampError(
      `Request timestamp outside acceptable window: age=${age}s, max=${windowSeconds}s`,
    );
  }

  // 6. Verify HMAC — accept if any active secret matches (supports overlap)
  const canonical = buildCanonicalString(method, path, body, timestamp, nonce);
  let verified = false;
  for (const { secret } of matchingSecrets) {
    if (timingSafeVerify(canonical, signature, secret)) {
      verified = true;
      break;
    }
  }

  if (!verified) {
    logger.warn('partner_request_signature_invalid', {
      partnerId,
      path,
      method,
      timestamp: ts,
    });
    throw new PartnerSignatureError('Partner request signature verification failed');
  }

  // 7. Record nonce (replay rejection — throws PartnerReplayError on duplicate)
  const requestTime = new Date(ts * 1000);
  await recordNonce(partnerId, nonce, requestTime, method, path);

  logger.info('partner_request_verified', {
    partnerId,
    path,
    method,
    timestamp: ts,
  });
}

// ── Key lifecycle management ──────────────────────────────────────────────────

export interface CreatePartnerKeyParams {
  partnerId: string;
  secret: string;
  actor: string;
  timestampWindowSeconds?: number;
}

/**
 * Register a new partner signing key. Returns the key record ID.
 * The raw secret is never stored; only its SHA-256 hash is persisted.
 */
export async function createPartnerKey(params: CreatePartnerKeyParams): Promise<string> {
  const { partnerId, secret, actor, timestampWindowSeconds = 300 } = params;
  const secretHash = hashPartnerSecret(secret);
  const keyId = crypto.randomUUID();

  // Determine next version number
  const versionRes = await query(
    `SELECT MAX(key_version) AS max_version FROM partner_signing_keys WHERE partner_id = $1`,
    [partnerId],
  );
  const nextVersion = ((versionRes.rows[0] as { max_version: number | null } | undefined)?.max_version ?? 0) + 1;

  await query(
    `INSERT INTO partner_signing_keys
       (id, partner_id, key_version, secret_hash, is_active, is_overlap,
        timestamp_window_seconds, created_by)
     VALUES ($1, $2, $3, $4, true, false, $5, $6)`,
    [keyId, partnerId, nextVersion, secretHash, timestampWindowSeconds, actor],
  );

  await query(
    `INSERT INTO partner_key_audit_log (partner_id, key_id, event, actor, metadata)
     VALUES ($1, $2, 'CREATED', $3, $4)`,
    [
      partnerId,
      keyId,
      actor,
      JSON.stringify({
        keyVersion: nextVersion,
        secretHashPrefix: secretHash.slice(0, 8),
        timestampWindowSeconds,
      }),
    ],
  );

  logger.info('partner_signing_key_created', {
    partnerId,
    keyId,
    keyVersion: nextVersion,
    actor,
  });

  return keyId;
}

export interface StartKeyRotationParams {
  partnerId: string;
  newSecret: string;
  oldKeyId: string;
  actor: string;
  timestampWindowSeconds?: number;
}

/**
 * Begin a zero-downtime key rotation for a partner.
 *
 * 1. Create the new key (is_active=true, is_overlap=false).
 * 2. Mark the old key as is_active=false, is_overlap=true so it is still
 *    accepted for verification during the overlap window.
 * 3. Emit audit log entries for both events.
 *
 * Returns the new key record ID.
 */
export async function startPartnerKeyRotation(params: StartKeyRotationParams): Promise<string> {
  const { partnerId, newSecret, oldKeyId, actor, timestampWindowSeconds = 300 } = params;

  const newKeyId = await createPartnerKey({ partnerId, secret: newSecret, actor, timestampWindowSeconds });

  // Move old key into overlap
  await query(
    `UPDATE partner_signing_keys
        SET is_active = false, is_overlap = true, rotated_at = now()
      WHERE id = $1 AND partner_id = $2`,
    [oldKeyId, partnerId],
  );

  await query(
    `INSERT INTO partner_key_audit_log (partner_id, key_id, event, actor, metadata)
     VALUES ($1, $2, 'ROTATION_STARTED', $3, $4)`,
    [partnerId, oldKeyId, actor, JSON.stringify({ newKeyId })],
  );

  logger.info('partner_signing_key_rotation_started', {
    partnerId,
    oldKeyId,
    newKeyId,
    actor,
  });

  return newKeyId;
}

/**
 * End the overlap window by revoking the old overlap key.
 * After this call only the current active key is accepted.
 */
export async function clearPartnerKeyOverlap(
  partnerId: string,
  oldKeyId: string,
  actor: string,
): Promise<void> {
  await query(
    `UPDATE partner_signing_keys
        SET is_overlap = false, revoked_at = now()
      WHERE id = $1 AND partner_id = $2 AND is_overlap = true`,
    [oldKeyId, partnerId],
  );

  await query(
    `INSERT INTO partner_key_audit_log (partner_id, key_id, event, actor, metadata)
     VALUES ($1, $2, 'OVERLAP_CLEARED', $3, '{}')`,
    [partnerId, oldKeyId, actor],
  );

  logger.info('partner_signing_key_overlap_cleared', { partnerId, oldKeyId, actor });
}
