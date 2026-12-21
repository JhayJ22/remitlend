import { createHash } from 'crypto';

export interface IdempotencyScope {
  actorId: string;
  operation: string;
  resource?: string;
}

export interface IdempotencyRecord<T = unknown> {
  key: string;
  scopeKey: string;
  fingerprint: string;
  status: 'in_progress' | 'completed' | 'failed';
  result?: T;
  error?: string;
  createdAt: number;
  expiresAt: number;
}

export type IdempotencyOutcome<T = unknown> =
  | { status: 'replay'; result: T }
  | { status: 'conflict'; reason: 'fingerprint_mismatch' }
  | { status: 'in_progress' }
  | { status: 'executed'; result: T };

export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';
  readonly reason = 'fingerprint_mismatch';
  constructor(message = 'Idempotency key reused with a different request') {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

export interface IdempotencyStore {
  get(scopeKey: string): Promise<IdempotencyRecord | undefined> | IdempotencyRecord | undefined;
  set(scopeKey: string, record: IdempotencyRecord): Promise<void> | void;
  delete(scopeKey: string): Promise<void> | void;
}

export interface IdempotencyAuditEvent {
  type: 'idempotency_conflict';
  actorId: string;
  operation: string;
  resource?: string;
  key: string;
  timestamp: number;
}

export type IdempotencyAuditLogger = (event: IdempotencyAuditEvent) => void;

export interface IdempotencyOptions {
  /** Retention window in ms. Must outlast the supported retry/recovery period. */
  ttlMs?: number;
  store?: IdempotencyStore;
  audit?: IdempotencyAuditLogger;
  now?: () => number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => [k, canonicalize((value as Record<string, unknown>)[k])]);
    return Object.fromEntries(entries);
  }
  return value;
}

export function computeRequestFingerprint(payload: unknown): string {
  const canonical = JSON.stringify(canonicalize(payload ?? null));
  return createHash('sha256').update(canonical).digest('hex');
}

export function buildScopeKey(scope: IdempotencyScope, key: string): string {
  const parts = [scope.actorId, scope.operation, scope.resource ?? '', key];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly map = new Map<string, IdempotencyRecord>();
  get(scopeKey: string) {
    return this.map.get(scopeKey);
  }
  set(scopeKey: string, record: IdempotencyRecord) {
    this.map.set(scopeKey, record);
  }
  delete(scopeKey: string) {
    this.map.delete(scopeKey);
  }
}

const defaultStore = new InMemoryIdempotencyStore();

export class IdempotencyService {
  private readonly ttlMs: number;
  private readonly store: IdempotencyStore;
  private readonly audit?: IdempotencyAuditLogger;
  private readonly now: () => number;

  constructor(options: IdempotencyOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.store = options.store ?? defaultStore;
    this.audit = options.audit;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Execute `handler` at most once for a given (actor, operation, resource, key, fingerprint).
   * Same-key/same-request retries replay the stored result without re-running side effects.
   * Same-key/different-request reuse throws IdempotencyConflictError and is audited.
   */
  async execute<T>(
    scope: IdempotencyScope,
    key: string,
    payload: unknown,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    const scopeKey = buildScopeKey(scope, key);
    const fingerprint = computeRequestFingerprint(payload);
    const existing = await this.store.get(scopeKey);
    const now = this.now();

    if (existing && existing.expiresAt > now) {
      if (existing.fingerprint !== fingerprint) {
        this.audit?.({
          type: 'idempotency_conflict',
          actorId: scope.actorId,
          operation: scope.operation,
          resource: scope.resource,
          key,
          timestamp: now,
        });
        throw new IdempotencyConflictError();
      }
      if (existing.status === 'completed') {
        return existing.result as T;
      }
      if (existing.status === 'in_progress') {
        throw new IdempotencyConflictError('Request with this idempotency key is already in progress');
      }
      // failed: allow retry by falling through to re-execute
    }

    const record: IdempotencyRecord<T> = {
      key,
      scopeKey,
      fingerprint,
      status: 'in_progress',
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    await this.store.set(scopeKey, record);

    try {
      const result = await handler();
      await this.store.set(scopeKey, {
        ...record,
        status: 'completed',
        result,
        expiresAt: this.now() + this.ttlMs,
      });
      return result;
    } catch (err) {
      await this.store.set(scopeKey, {
        ...record,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        expiresAt: this.now() + this.ttlMs,
      });
      throw err;
    }
  }

  /** Remove expired records. Completed records are retained until expiry to prevent delayed retries. */
  async cleanup(): Promise<number> {
    const now = this.now();
    let removed = 0;
    if (this.store instanceof InMemoryIdempotencyStore) {
      for (const [scopeKey, record] of (this.store as any).map as Map<string, IdempotencyRecord>) {
        if (record.expiresAt <= now) {
          await this.store.delete(scopeKey);
          removed += 1;
        }
      }
    }
    return removed;
  }
}

export const idempotencyService = new IdempotencyService();
