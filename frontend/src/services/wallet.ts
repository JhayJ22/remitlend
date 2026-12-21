/**
 * Wallet transaction coordination across same-origin browser tabs.
 *
 * The browser lock below is intentionally short-lived and non-authoritative:
 * it only prevents duplicate intent creation from racing tabs. Backend/chain
 * idempotency remains the actual safety boundary. No transaction payloads or
 * sensitive wallet data are ever written to shared browser storage.
 */

export type WalletOperation = 'deposit' | 'repayment' | 'withdrawal';

export interface TransactionIntent {
  id: string;
  actor: string;
  resource: string;
  operation: WalletOperation;
  status: 'pending' | 'confirmed' | 'failed';
  createdAt: number;
}

export interface PendingIntentStatus {
  intentId: string;
  actor: string;
  resource: string;
  operation: WalletOperation;
  status: TransactionIntent['status'];
  expiresAt: number;
  ownerTabId: string;
}

interface LockRecord {
  intentId: string;
  actor: string;
  resource: string;
  operation: WalletOperation;
  status: TransactionIntent['status'];
  ownerTabId: string;
  expiresAt: number;
}

const LOCK_PREFIX = 'wallet:tx-lock:';
const LOCK_TTL_MS = 30_000;
const TAB_ID_KEY = 'wallet:tab-id';

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function getTabId(): string {
  const storage = getStorage();
  if (storage) {
    try {
      const existing = storage.getItem(TAB_ID_KEY);
      if (existing) return existing;
      const created = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      storage.setItem(TAB_ID_KEY, created);
      return created;
    } catch {
      // Storage unavailable; fall through to ephemeral id.
    }
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function lockKey(actor: string, resource: string, operation: WalletOperation): string {
  return `${LOCK_PREFIX}${actor}:${resource}:${operation}`;
}

function readLock(key: string): LockRecord | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LockRecord;
    if (!parsed || typeof parsed.expiresAt !== 'number') return null;
    if (parsed.expiresAt <= Date.now()) {
      storage.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeLock(key: string, record: LockRecord): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

function clearLock(key: string, ownerTabId: string): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const current = readLock(key);
    if (current && current.ownerTabId === ownerTabId) {
      storage.removeItem(key);
    }
  } catch {
    // Best-effort cleanup only.
  }
}

/**
 * Returns an in-progress intent for the same actor/resource/operation if one
 * exists in another tab, otherwise acquires a short-lived lock for this tab.
 *
 * If storage is unavailable, returns null and lets the caller proceed; the
 * backend idempotency boundary is authoritative in that case.
 */
export function acquireTransactionLock(
  actor: string,
  resource: string,
  operation: WalletOperation,
  intentId: string,
): PendingIntentStatus | null {
  const key = lockKey(actor, resource, operation);
  const tabId = getTabId();
  const existing = readLock(key);

  if (existing) {
    if (existing.ownerTabId !== tabId) {
      return {
        intentId: existing.intentId,
        actor: existing.actor,
        resource: existing.resource,
        operation: existing.operation,
        status: existing.status,
        expiresAt: existing.expiresAt,
        ownerTabId: existing.ownerTabId,
      };
    }
    // Same tab re-acquiring: refresh expiry deterministically.
    const refreshed: LockRecord = {
      ...existing,
      intentId,
      expiresAt: Date.now() + LOCK_TTL_MS,
    };
    writeLock(key, refreshed);
    return null;
  }

  const record: LockRecord = {
    intentId,
    actor,
    resource,
    operation,
    status: 'pending',
    ownerTabId: tabId,
    expiresAt: Date.now() + LOCK_TTL_MS,
  };

  if (!writeLock(key, record)) {
    // Storage unavailable: do not block; backend idempotency is authoritative.
    return null;
  }

  // Re-read to detect a race where another tab wrote first.
  const winner = readLock(key);
  if (winner && winner.ownerTabId !== tabId) {
    return {
      intentId: winner.intentId,
      actor: winner.actor,
      resource: winner.resource,
      operation: winner.operation,
      status: winner.status,
      expiresAt: winner.expiresAt,
      ownerTabId: winner.ownerTabId,
    };
  }

  return null;
}

/**
 * Updates the status of an owned lock (e.g. after chain confirmation) and
 * releases it once terminal. Only the owning tab may update or release.
 */
export function updateTransactionLock(
  actor: string,
  resource: string,
  operation: WalletOperation,
  status: TransactionIntent['status'],
): void {
  const key = lockKey(actor, resource, operation);
  const tabId = getTabId();
  const existing = readLock(key);
  if (!existing || existing.ownerTabId !== tabId) return;

  if (status === 'confirmed' || status === 'failed') {
    clearLock(key, tabId);
    return;
  }

  writeLock(key, {
    ...existing,
    status,
    expiresAt: Date.now() + LOCK_TTL_MS,
  });
}

/**
 * Releases a lock owned by this tab. Safe to call on unmount or error.
 */
export function releaseTransactionLock(
  actor: string,
  resource: string,
  operation: WalletOperation,
): void {
  clearLock(lockKey(actor, resource, operation), getTabId());
}

/**
 * Reads the current pending intent status for display in a tab that did not
 * acquire the lock. Returns null if none or expired.
 */
export function getPendingTransactionStatus(
  actor: string,
  resource: string,
  operation: WalletOperation,
): PendingIntentStatus | null {
  const existing = readLock(lockKey(actor, resource, operation));
  if (!existing) return null;
  return {
    intentId: existing.intentId,
    actor: existing.actor,
    resource: existing.resource,
    operation: existing.operation,
    status: existing.status,
    expiresAt: existing.expiresAt,
    ownerTabId: existing.ownerTabId,
  };
}
