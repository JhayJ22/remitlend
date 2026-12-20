import type { Request, Response } from 'express';
import { AppError } from '../errors/AppError.js';
import {
  approveCredential,
  createApiKey,
  getCredentialHistory,
  listCredentials,
  parseAudience,
  requestCredential,
  resumeCredential,
  revokeCredential,
  rotateCredential,
  suspendCredential,
  validateScopesForAudience,
} from '../services/apiKeyService.js';

interface KeyBody {
  scopes: string[];
  expiresAt: string;
  audience?: unknown;
  overlapMinutes?: unknown;
  justification?: string;
}

function parseId(raw: unknown): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw AppError.badRequest('Invalid credential id');
  return id;
}

function assertCanGrant(req: Request, scopes: string[]): void {
  const granted = new Set(req.user!.scopes ?? []);
  if (granted.has('admin:all')) return;
  const missing = scopes.find((scope) => !granted.has(scope));
  if (missing) throw AppError.forbidden(`Cannot grant scope you do not hold: ${missing}`);
}

function body(req: Request): KeyBody {
  return req.body as KeyBody;
}

export async function createKey(req: Request, res: Response): Promise<void> {
  const input = body(req);
  const audience = parseAudience(input.audience);
  const scopes = validateScopesForAudience(input.scopes, audience);
  assertCanGrant(req, scopes);
  const key = await createApiKey(req.user!.publicKey, scopes, input.expiresAt, audience, req.user!.publicKey);
  res.status(201).json({ success: true, data: key });
}

export async function requestKey(req: Request, res: Response): Promise<void> {
  const input = body(req);
  const audience = parseAudience(input.audience);
  const scopes = validateScopesForAudience(input.scopes, audience);
  assertCanGrant(req, scopes);
  const request = await requestCredential({
    owner: req.user!.publicKey,
    actor: req.user!.publicKey,
    audience,
    scopes,
    expiresAt: input.expiresAt,
    justification: input.justification,
  });
  res.status(201).json({ success: true, data: request });
}

export async function approveKey(req: Request, res: Response): Promise<void> {
  const key = await approveCredential(parseId(req.params.id), req.user!.publicKey);
  res.status(201).json({ success: true, data: key });
}

export async function rotateKey(req: Request, res: Response): Promise<void> {
  const key = await rotateCredential(req.user!.publicKey, parseId(req.params.id), {
    overlapMinutes: body(req).overlapMinutes,
    actor: req.user!.publicKey,
  });
  res.status(201).json({ success: true, data: key });
}

export async function revokeKey(req: Request, res: Response): Promise<void> {
  const result = await revokeCredential(req.user!.publicKey, parseId(req.params.id), req.user!.publicKey);
  res.json({ success: true, data: result });
}

export async function suspendKey(req: Request, res: Response): Promise<void> {
  const result = await suspendCredential(req.user!.publicKey, parseId(req.params.id), req.user!.publicKey);
  res.json({ success: true, data: result });
}

export async function resumeKey(req: Request, res: Response): Promise<void> {
  const result = await resumeCredential(req.user!.publicKey, parseId(req.params.id), req.user!.publicKey);
  res.json({ success: true, data: result });
}

export async function listKeys(req: Request, res: Response): Promise<void> {
  const keys = await listCredentials(req.user!.publicKey);
  res.json({ success: true, data: keys });
}

export async function keyHistory(req: Request, res: Response): Promise<void> {
  const events = await getCredentialHistory(req.user!.publicKey, parseId(req.params.id));
  res.json({ success: true, data: events });
}
