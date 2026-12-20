import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { query, withTransaction } from '../db/connection.js';
import { AppError } from '../errors/AppError.js';
import { ROLE_SCOPES } from '../auth/rbac.js';

export const API_KEY_PREFIX = 'rlk_';
export const MAX_API_KEY_TTL_MS = 365 * 24 * 60 * 60 * 1000;
export const MAX_ROTATION_OVERLAP_MS = 60 * 60 * 1000;
export const DEFAULT_ROTATION_OVERLAP_MS = 5 * 60 * 1000;

export const CREDENTIAL_AUDIENCES = ['api', 'worker', 'webhook', 'legacy'] as const;
export type CredentialAudience = (typeof CREDENTIAL_AUDIENCES)[number];

export const CREDENTIAL_STATUSES = [
  'requested',
  'approved',
  'suspended',
  'rotated',
  'revoked',
] as const;
export type CredentialStatus = (typeof CREDENTIAL_STATUSES)[number];

export interface ApiKeyRecord {
  id: number;
  owner: string;
  scopes: string[];
  expiresAt: Date;
  revokedAt: Date | null;
  audience: CredentialAudience;
  status: CredentialStatus;
  overlapUntil: Date | null;
}

export type ApiKeyAuthResult =
  | { status: 'valid'; key: ApiKeyRecord }
  | { status: 'expired' | 'revoked' | 'suspended' | 'rotated' | 'audience_mismatch' | 'unknown' };

export interface CredentialRequestRecord {
  id: number;
  owner: string;
  audience: CredentialAudience;
  scopes: string[];
  expiresAt: Date;
  status: 'requested' | 'approved' | 'rejected';
  requestedBy: string;
  justification: string | null;
  credentialId: number | null;
}

export const hashApiKey = (raw: string): string =>
  crypto.createHash('sha256').update(raw).digest('hex');

export const isApiKeyToken = (token: string): boolean => token.startsWith(API_KEY_PREFIX);

const ALL_SCOPES = [...new Set(Object.values(ROLE_SCOPES).flat())];

const SCOPES_BY_AUDIENCE: Record<CredentialAudience, readonly string[]> = {
  api: ALL_SCOPES,
  legacy: ALL_SCOPES,
  worker: ['admin:indexer', 'admin:reconciliation', 'admin:recovery'],
  webhook: ['read:webhooks', 'write:webhooks'],
};

export function parseAudience(raw: unknown): CredentialAudience {
  if (raw === undefined || raw === null || raw === '') return 'api';
  if (typeof raw !== 'string' || !CREDENTIAL_AUDIENCES.includes(raw as CredentialAudience)) {
    throw AppError.validation('Invalid credential audience', 'audience');
  }
  return raw as CredentialAudience;
}

export function validateScopesForAudience(scopes: string[], audience: CredentialAudience): string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw AppError.validation('At least one scope is required', 'scopes');
  }
  if (new Set(scopes).size !== scopes.length) {
    throw AppError.validation('Duplicate scopes are not allowed', 'scopes');
  }
  const allowed = new Set(SCOPES_BY_AUDIENCE[audience]);
  const invalid = scopes.find((scope) => typeof scope !== 'string' || !allowed.has(scope));
  if (invalid) {
    throw AppError.validation(`Scope is not allowed for audience ${audience}: ${invalid}`, 'scopes');
  }
  return scopes;
}

export function parseExpiry(expiresAt: string, now = Date.now()): Date {
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) throw AppError.badRequest('expiresAt must be ISO 8601');
  if (date.getTime() <= now) throw AppError.badRequest('expiresAt must be in the future');
  if (date.getTime() > now + MAX_API_KEY_TTL_MS) {
    throw AppError.badRequest('expiresAt must be within 1 year');
  }
  return date;
}

function parseOverlapMinutes(raw: unknown): number {
  if (raw === undefined) return DEFAULT_ROTATION_OVERLAP_MS / 60000;
  const value = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 60) {
    throw AppError.validation('overlapMinutes must be between 0 and 60', 'overlapMinutes');
  }
  return value;
}

async function writeStateEvent(
  client: Pick<PoolClient, 'query'>,
  input: {
    credentialId?: number | null;
    requestId?: number | null;
    owner: string;
    actor: string;
    action: string;
    fromStatus?: string | null;
    toStatus: string;
    audience: CredentialAudience;
    scopes: string[];
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const metadata = {
    ...(input.metadata ?? {}),
    audience: input.audience,
    scopes: input.scopes,
  };
  await client.query(
    `INSERT INTO credential_state_events
       (api_key_id, credential_request_id, owner, actor, action, from_status,
        to_status, audience, scopes, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [
      input.credentialId ?? null,
      input.requestId ?? null,
      input.owner,
      input.actor,
      input.action,
      input.fromStatus ?? null,
      input.toStatus,
      input.audience,
      input.scopes,
      JSON.stringify(metadata),
    ],
  );
  await client.query(
    `INSERT INTO audit_logs (actor, action, target, payload, status)
     VALUES ($1, $2, $3, $4::jsonb, 'success')`,
    [
      input.actor,
      input.action,
      `Credential:${input.audience}:${input.credentialId ?? input.requestId ?? input.owner}`,
      JSON.stringify(metadata),
    ],
  );
}

async function insertKey(
  client: Pick<PoolClient, 'query'>,
  owner: string,
  scopes: string[],
  expiresAt: Date,
  rotatedFrom: number | null,
  audience: CredentialAudience = 'api',
  status: CredentialStatus = 'approved',
  overlapUntil: Date | null = null,
  approvedBy: string | null = null,
  requestedBy: string | null = null,
) {
  const raw = `${API_KEY_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
  const res = await client.query(
    `INSERT INTO api_keys
       (owner, key_hash, key_prefix, scopes, expires_at, rotated_from,
        audience, status, overlap_until, approved_by, requested_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [
      owner,
      hashApiKey(raw),
      raw.slice(0, 8),
      scopes,
      expiresAt,
      rotatedFrom,
      audience,
      status,
      overlapUntil,
      approvedBy,
      requestedBy,
    ],
  );
  return { id: Number(res.rows[0].id), key: raw, scopes, expiresAt: expiresAt.toISOString() };
}

export async function createApiKey(
  owner: string,
  scopes: string[],
  expiresAt: string,
  audience: CredentialAudience = 'api',
  approvedBy: string | null = null,
) {
  const validScopes = validateScopesForAudience(scopes, audience);
  const key = await insertKey(
    { query },
    owner,
    validScopes,
    parseExpiry(expiresAt),
    null,
    audience,
    'approved',
    null,
    approvedBy ?? owner,
    approvedBy ?? owner,
  );
  await writeStateEvent({ query }, {
    credentialId: key.id,
    owner,
    actor: approvedBy ?? owner,
    action: 'CREDENTIAL_APPROVED',
    toStatus: 'approved',
    audience,
    scopes: validScopes,
  });
  return key;
}

export async function requestCredential(input: {
  owner: string;
  actor?: string;
  audience: CredentialAudience;
  scopes: string[];
  expiresAt: string;
  justification?: string | null;
}) {
  const audience = parseAudience(input.audience);
  const scopes = validateScopesForAudience(input.scopes, audience);
  const expiresAt = parseExpiry(input.expiresAt);
  const actor = input.actor ?? input.owner;
  return withTransaction(async (client) => {
    const res = await client.query(
      `INSERT INTO credential_requests
         (owner, audience, scopes, expires_at, status, requested_by, justification)
       VALUES ($1, $2, $3, $4, 'requested', $5, $6) RETURNING id`,
      [input.owner, audience, scopes, expiresAt, actor, input.justification ?? null],
    );
    const id = Number(res.rows[0].id);
    await writeStateEvent(client, {
      requestId: id,
      owner: input.owner,
      actor,
      action: 'CREDENTIAL_REQUESTED',
      toStatus: 'requested',
      audience,
      scopes,
      metadata: { justification: input.justification ?? null },
    });
    return { id, owner: input.owner, audience, scopes, expiresAt: expiresAt.toISOString() };
  });
}

export async function approveCredential(requestId: number, approver: string) {
  if (!Number.isInteger(requestId) || requestId <= 0) {
    throw AppError.validation('Invalid credential request id', 'requestId');
  }
  return withTransaction(async (client) => {
    const res = await client.query(
      `SELECT id, owner, audience, scopes, expires_at, status, requested_by
       FROM credential_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    );
    const row = res.rows[0];
    if (!row) throw AppError.notFound('Credential request not found');
    if (row.status !== 'requested') {
      throw AppError.conflict('Credential request is no longer pending');
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      throw AppError.badRequest('Credential request has expired');
    }

    const audience = row.audience as CredentialAudience;
    const scopes = validateScopesForAudience(row.scopes as string[], audience);
    const key = await insertKey(
      client,
      String(row.owner),
      scopes,
      new Date(row.expires_at),
      null,
      audience,
      'approved',
      null,
      approver,
      String(row.requested_by),
    );
    await client.query(
      `UPDATE credential_requests SET status = 'approved', credential_id = $1, approved_by = $2
       WHERE id = $3`,
      [key.id, approver, requestId],
    );
    await writeStateEvent(client, {
      credentialId: key.id,
      requestId,
      owner: String(row.owner),
      actor: approver,
      action: 'CREDENTIAL_APPROVED',
      fromStatus: 'requested',
      toStatus: 'approved',
      audience,
      scopes,
    });
    return key;
  });
}

async function changeCredentialStatus(
  owner: string,
  id: number,
  toStatus: CredentialStatus,
  actor: string,
  idempotent = false,
) {
  if (!Number.isInteger(id) || id <= 0) throw AppError.validation('Invalid credential id', 'id');
  return withTransaction(async (client) => {
    const res = await client.query(
      `SELECT id, owner, audience, scopes, status FROM api_keys WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const row = res.rows[0];
    if (!row || String(row.owner) !== owner) throw AppError.notFound('Credential not found');
    const fromStatus = row.status as CredentialStatus;
    if (fromStatus === toStatus && idempotent) {
      return { id, status: toStatus, alreadyChanged: true };
    }
    if (fromStatus === 'revoked' || fromStatus === 'rotated') {
      throw AppError.conflict('Credential is already retired');
    }
    await client.query(`UPDATE api_keys SET status = $1 WHERE id = $2`, [toStatus, id]);
    await writeStateEvent(client, {
      credentialId: id,
      owner,
      actor,
      action: `CREDENTIAL_${toStatus.toUpperCase()}`,
      fromStatus,
      toStatus,
      audience: row.audience as CredentialAudience,
      scopes: row.scopes as string[],
    });
    return { id, status: toStatus, alreadyChanged: false };
  });
}

export function revokeCredential(owner: string, id: number, actor = owner) {
  return changeCredentialStatus(owner, id, 'revoked', actor, true);
}

export function suspendCredential(owner: string, id: number, actor = owner) {
  return changeCredentialStatus(owner, id, 'suspended', actor);
}

export function resumeCredential(owner: string, id: number, actor = owner) {
  return changeCredentialStatus(owner, id, 'approved', actor);
}

export async function rotateCredential(
  owner: string,
  id: number,
  options: { overlapMinutes?: unknown; actor?: string } = {},
) {
  if (!Number.isInteger(id) || id <= 0) throw AppError.validation('Invalid credential id', 'id');
  const overlapMs = parseOverlapMinutes(options.overlapMinutes) * 60000;
  const actor = options.actor ?? owner;
  return withTransaction(async (client) => {
    const res = await client.query(
      `SELECT id, owner, scopes, expires_at, created_at, audience, status
       FROM api_keys WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const old = res.rows[0];
    if (!old || String(old.owner) !== owner) throw AppError.notFound('Credential not found');
    const fromStatus = old.status as CredentialStatus;
    if (fromStatus !== 'approved') {
      throw AppError.conflict('Only approved credentials can be rotated');
    }

    const lifetime = Math.min(
      Math.max(new Date(old.expires_at).getTime() - new Date(old.created_at).getTime(), 1),
      MAX_API_KEY_TTL_MS,
    );
    const overlapUntil = new Date(Date.now() + overlapMs);
    await client.query(
      `UPDATE api_keys SET status = 'rotated', overlap_until = $1 WHERE id = $2`,
      [overlapUntil, id],
    );
    const key = await insertKey(
      client,
      owner,
      old.scopes as string[],
      new Date(Date.now() + lifetime),
      id,
      old.audience as CredentialAudience,
      'approved',
      null,
      actor,
      owner,
    );
    await writeStateEvent(client, {
      credentialId: id,
      owner,
      actor,
      action: 'CREDENTIAL_ROTATED',
      fromStatus,
      toStatus: 'rotated',
      audience: old.audience as CredentialAudience,
      scopes: old.scopes as string[],
      metadata: { successorId: key.id, overlapUntil: overlapUntil.toISOString() },
    });
    await writeStateEvent(client, {
      credentialId: key.id,
      owner,
      actor,
      action: 'CREDENTIAL_APPROVED',
      fromStatus: 'requested',
      toStatus: 'approved',
      audience: old.audience as CredentialAudience,
      scopes: old.scopes as string[],
      metadata: { rotatedFrom: id },
    });
    return { ...key, rotatedFrom: id, overlapUntil: overlapUntil.toISOString() };
  });
}

function normalizeStatus(raw: unknown): CredentialStatus {
  return CREDENTIAL_STATUSES.includes(raw as CredentialStatus)
    ? (raw as CredentialStatus)
    : 'approved';
}

function normalizeAudience(raw: unknown): CredentialAudience {
  return CREDENTIAL_AUDIENCES.includes(raw as CredentialAudience)
    ? (raw as CredentialAudience)
    : 'legacy';
}

export async function authenticateApiKey(
  raw: string,
  expectedAudience: CredentialAudience = 'api',
  now = Date.now(),
): Promise<ApiKeyAuthResult> {
  const res = await query(
    `SELECT id, owner, scopes, expires_at, revoked_at, audience, status, overlap_until
     FROM api_keys WHERE key_hash = $1`,
    [hashApiKey(raw)],
  );
  const row = res.rows[0];
  if (!row) return { status: 'unknown' };

  const audience = normalizeAudience(row.audience);
  if (audience !== 'legacy' && audience !== expectedAudience) {
    return { status: 'audience_mismatch' };
  }

  const status = normalizeStatus(row.status);
  if (status === 'revoked') return { status: 'revoked' };
  if (status === 'suspended') return { status: 'suspended' };
  if (status === 'requested') return { status: 'unknown' };
  if (status === 'rotated') {
    const overlapUntil = row.overlap_until ? new Date(row.overlap_until).getTime() : 0;
    if (overlapUntil <= now) return { status: 'rotated' };
  }

  const expiresAt = new Date(row.expires_at);
  if (expiresAt.getTime() <= now) return { status: 'expired' };
  return {
    status: 'valid',
    key: {
      id: Number(row.id),
      owner: String(row.owner),
      scopes: row.scopes as string[],
      expiresAt,
      revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
      audience,
      status,
      overlapUntil: row.overlap_until ? new Date(row.overlap_until) : null,
    },
  };
}

export async function listCredentials(owner: string) {
  const res = await query(
    `SELECT id, owner, scopes, expires_at, revoked_at, audience, status, overlap_until, created_at
     FROM api_keys WHERE owner = $1 ORDER BY id DESC`,
    [owner],
  );
  return res.rows.map((row) => ({
    id: Number(row.id),
    owner: String(row.owner),
    scopes: row.scopes as string[],
    expiresAt: new Date(row.expires_at).toISOString(),
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    audience: normalizeAudience(row.audience),
    status: normalizeStatus(row.status),
    overlapUntil: row.overlap_until ? new Date(row.overlap_until).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  }));
}

export async function getCredentialHistory(owner: string, id: number) {
  if (!Number.isInteger(id) || id <= 0) throw AppError.validation('Invalid credential id', 'id');
  const owned = await query('SELECT id FROM api_keys WHERE id = $1 AND owner = $2', [id, owner]);
  if (owned.rows.length === 0) throw AppError.notFound('Credential not found');
  const res = await query(
    `SELECT id, actor, action, from_status, to_status, audience, scopes, metadata, created_at
     FROM credential_state_events WHERE api_key_id = $1 ORDER BY id ASC`,
    [id],
  );
  return res.rows.map((row) => ({
    id: Number(row.id),
    actor: String(row.actor),
    action: String(row.action),
    fromStatus: row.from_status ?? null,
    toStatus: String(row.to_status),
    audience: normalizeAudience(row.audience),
    scopes: row.scopes as string[],
    metadata: row.metadata ?? {},
    createdAt: new Date(row.created_at).toISOString(),
  }));
}
