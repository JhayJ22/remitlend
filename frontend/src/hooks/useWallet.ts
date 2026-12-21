import { useCallback, useEffect, useRef, useState } from 'react';

export type WalletOperation = 'deposit' | 'repay' | 'withdraw';

export interface PendingIntent {
  actor: string;
  resource: string;
  operation: WalletOperation;
  intentId: string;
  status: 'pending' | 'confirmed' | 'failed';
  createdAt: number;
  expiresAt: number;
  ownerTabId: string;
}

export interface WalletIntentRequest {
  actor: string;
  resource: string;
  operation: WalletOperation;
  /** Server/chain idempotency key; the authoritative safety boundary. */
  idempotencyKey: string;
}

export interface WalletIntentResult {
  intentId: string;
  status: 'pending' | 'confirmed' | 'failed';
}

export interface UseWalletOptions {
  /** Creates the intent on the backend. Must be idempotent on idempotencyKey. */
  createIntent: (request: WalletIntentRequest) => Promise<WalletIntentResult>;
  /** Polls the authoritative status of an existing intent. */
  getIntentStatus?: (intentId: string) => Promise<WalletIntentResult>;
  /** Lock lifetime in ms. Short-lived; never proof of settlement. */
  lockTtlMs?: number;
  /** How often to poll an in-progress intent owned by another tab. */
  pollIntervalMs?: number;
}

const STORAGE_PREFIX = 'wallet:intent-lock:';
const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;

function intentKey(actor: string, resource: string, operation: WalletOperation): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(actor)}:${encodeURIComponent(resource)}:${operation}`;
}

function createTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function readLock(key: string): PendingIntent | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingIntent;
    if (!parsed || typeof parsed.expiresAt !== 'number' || typeof parsed.ownerTabId !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    // Storage unavailable or corrupted: fall back to backend idempotency.
    return null;
  }
}

function writeLock(key: string, lock: PendingIntent): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify(lock));
    return true;
  } catch {
    return false;
  }
}

function removeLock(key: string, ownerTabId: string): void {
  try {
    const current = readLock(key);
    if (current && current.ownerTabId === ownerTabId) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage failures; expiry handles cleanup.
  }
}

function isExpired(lock: PendingIntent, now: number): boolean {
  return lock.expiresAt <= now;
}

/**
 * Coordinates wallet transaction attempts across same-origin browser tabs.
 *
 * The browser lock is short-lived and non-authoritative: it only prevents
 * duplicate intent creation in the common case. Backend/chain idempotency
 * (via idempotencyKey) remains the actual safety boundary when storage is
 * unavailable or tabs race. No transaction or sensitive wallet data is ever
 * written to shared browser storage.
 */
export function useWallet({ createIntent, getIntentStatus, lockTtlMs = DEFAULT_LOCK_TTL_MS, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS }: UseWalletOptions) {
  const tabIdRef = useRef<string>(createTabId());
  const [pendingIntent, setPendingIntent] = useState<PendingIntent | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const refreshStatus = useCallback(
    async (intentId: string) => {
      if (!getIntentStatus) return;
      try {
        const result = await getIntentStatus(intentId);
        setPendingIntent((prev) => (prev && prev.intentId === intentId ? { ...prev, status: result.status } : prev));
        if (result.status !== 'pending') {
          stopPolling();
        }
      } catch {
        // Transient polling failure; keep the last known status.
      }
    },
    [getIntentStatus, stopPolling],
  );

  const startPolling = useCallback(
    (intentId: string) => {
      stopPolling();
      if (!getIntentStatus) return;
      pollTimerRef.current = setInterval(() => {
        void refreshStatus(intentId);
      }, pollIntervalMs);
    },
    [getIntentStatus, pollIntervalMs, refreshStatus, stopPolling],
  );

  const submit = useCallback(
    async (request: WalletIntentRequest): Promise<WalletIntentResult | null> => {
      setError(null);
      const key = intentKey(request.actor, request.resource, request.operation);
      const now = Date.now();
      const existing = readLock(key);

      if (existing && !isExpired(existing, now) && existing.ownerTabId !== tabIdRef.current) {
        // Another tab is already handling this actor/resource/operation.
        setPendingIntent(existing);
        if (existing.status === 'pending') {
          startPolling(existing.intentId);
        }
        return { intentId: existing.intentId, status: existing.status };
      }

      const lock: PendingIntent = {
        actor: request.actor,
        resource: request.resource,
        operation: request.operation,
        intentId: existing?.intentId ?? '',
        status: 'pending',
        createdAt: now,
        expiresAt: now + lockTtlMs,
        ownerTabId: tabIdRef.current,
      };

      // Best-effort lock acquisition. If storage is unavailable, proceed and
      // rely on backend idempotency as the authoritative boundary.
      writeLock(key, lock);
      setPendingIntent(lock);
      setIsSubmitting(true);

      try {
        const result = await createIntent(request);
        const updated: PendingIntent = { ...lock, intentId: result.intentId, status: result.status };
        writeLock(key, updated);
        setPendingIntent(updated);
        if (result.status === 'pending') {
          startPolling(result.intentId);
        } else {
          removeLock(key, tabIdRef.current);
        }
        return result;
      } catch (err) {
        const failure = err instanceof Error ? err : new Error('Wallet transaction failed');
        setError(failure);
        removeLock(key, tabIdRef.current);
        setPendingIntent(null);
        return null;
      } finally {
        setIsSubmitting(false);
      }
    },
    [createIntent, lockTtlMs, startPolling],
  );

  const clearPendingIntent = useCallback(
    (actor: string, resource: string, operation: WalletOperation) => {
      stopPolling();
      removeLock(intentKey(actor, resource, operation), tabIdRef.current);
      setPendingIntent(null);
    },
    [stopPolling],
  );

  return {
    tabId: tabIdRef.current,
    pendingIntent,
    isSubmitting,
    error,
    submit,
    clearPendingIntent,
  };
}

export default useWallet;
