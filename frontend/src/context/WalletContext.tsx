import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

export type WalletOperation = "deposit" | "repayment" | "withdrawal";

export interface PendingIntent {
  id: string;
  actor: string;
  resource: string;
  operation: WalletOperation;
  status: "pending" | "confirmed" | "failed";
  createdAt: number;
  updatedAt: number;
}

interface LockRecord {
  owner: string;
  intentId: string;
  actor: string;
  resource: string;
  operation: WalletOperation;
  expiresAt: number;
}

interface WalletContextValue {
  pendingIntent: PendingIntent | null;
  beginIntent: (
    actor: string,
    resource: string,
    operation: WalletOperation,
    createIntent: () => Promise<PendingIntent>
  ) => Promise<PendingIntent | null>;
  updateIntentStatus: (
    intentId: string,
    status: PendingIntent["status"]
  ) => void;
  clearIntent: () => void;
}

const LOCK_TTL_MS = 30_000;
const LOCK_STORAGE_KEY = "wallet:tx-lock";
const INTENT_STORAGE_KEY = "wallet:tx-intent";
const TAB_ID_KEY = "wallet:tab-id";

const WalletContext = createContext<WalletContextValue | null>(null);

function getTabId(): string {
  if (typeof window === "undefined") {
    return "server";
  }
  try {
    const existing = window.sessionStorage.getItem(TAB_ID_KEY);
    if (existing) {
      return existing;
    }
    const id =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    window.sessionStorage.setItem(TAB_ID_KEY, id);
    return id;
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

function readJson<T>(key: string): T | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function removeKey(key: string): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Storage unavailable; backend idempotency remains authoritative.
  }
}

function isLockActive(lock: LockRecord | null, now: number): lock is LockRecord {
  return Boolean(lock && lock.expiresAt > now);
}

function matchesIntent(
  intent: PendingIntent | null,
  actor: string,
  resource: string,
  operation: WalletOperation
): intent is PendingIntent {
  return Boolean(
    intent &&
      intent.actor === actor &&
      intent.resource === resource &&
      intent.operation === operation &&
      intent.status === "pending"
  );
}

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const tabIdRef = useRef<string>(getTabId());
  const [pendingIntent, setPendingIntent] = useState<PendingIntent | null>(() =>
    readJson<PendingIntent>(INTENT_STORAGE_KEY)
  );

  const syncFromStorage = useCallback(() => {
    const intent = readJson<PendingIntent>(INTENT_STORAGE_KEY);
    setPendingIntent(intent);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === INTENT_STORAGE_KEY ||
        event.key === LOCK_STORAGE_KEY
      ) {
        syncFromStorage();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [syncFromStorage]);

  const beginIntent = useCallback(
    async (
      actor: string,
      resource: string,
      operation: WalletOperation,
      createIntent: () => Promise<PendingIntent>
    ): Promise<PendingIntent | null> => {
      const now = Date.now();
      const existingIntent = readJson<PendingIntent>(INTENT_STORAGE_KEY);
      if (matchesIntent(existingIntent, actor, resource, operation)) {
        setPendingIntent(existingIntent);
        return existingIntent;
      }

      const existingLock = readJson<LockRecord>(LOCK_STORAGE_KEY);
      if (
        isLockActive(existingLock, now) &&
        existingLock.actor === actor &&
        existingLock.resource === resource &&
        existingLock.operation === operation &&
        existingLock.owner !== tabIdRef.current
      ) {
        const lockedIntent = readJson<PendingIntent>(INTENT_STORAGE_KEY);
        if (lockedIntent) {
          setPendingIntent(lockedIntent);
          return lockedIntent;
        }
        return null;
      }

      const lock: LockRecord = {
        owner: tabIdRef.current,
        intentId: "",
        actor,
        resource,
        operation,
        expiresAt: now + LOCK_TTL_MS,
      };
      writeJson(LOCK_STORAGE_KEY, lock);

      try {
        const created = await createIntent();
        const intent: PendingIntent = {
          ...created,
          actor,
          resource,
          operation,
          status: created.status ?? "pending",
          createdAt: created.createdAt ?? Date.now(),
          updatedAt: Date.now(),
        };
        writeJson(INTENT_STORAGE_KEY, intent);
        writeJson(LOCK_STORAGE_KEY, {
          ...lock,
          intentId: intent.id,
          expiresAt: Date.now() + LOCK_TTL_MS,
        });
        setPendingIntent(intent);
        return intent;
      } catch (error) {
        const currentLock = readJson<LockRecord>(LOCK_STORAGE_KEY);
        if (currentLock?.owner === tabIdRef.current) {
          removeKey(LOCK_STORAGE_KEY);
        }
        throw error;
      }
    },
    []
  );

  const updateIntentStatus = useCallback(
    (intentId: string, status: PendingIntent["status"]) => {
      const current = readJson<PendingIntent>(INTENT_STORAGE_KEY);
      if (!current || current.id !== intentId) {
        return;
      }
      const updated: PendingIntent = {
        ...current,
        status,
        updatedAt: Date.now(),
      };
      writeJson(INTENT_STORAGE_KEY, updated);
      setPendingIntent(updated);
      if (status !== "pending") {
        const lock = readJson<LockRecord>(LOCK_STORAGE_KEY);
        if (lock?.intentId === intentId) {
          removeKey(LOCK_STORAGE_KEY);
        }
      }
    },
    []
  );

  const clearIntent = useCallback(() => {
    removeKey(INTENT_STORAGE_KEY);
    const lock = readJson<LockRecord>(LOCK_STORAGE_KEY);
    if (lock?.owner === tabIdRef.current) {
      removeKey(LOCK_STORAGE_KEY);
    }
    setPendingIntent(null);
  }, []);

  const value = useMemo<WalletContextValue>(
    () => ({ pendingIntent, beginIntent, updateIntentStatus, clearIntent }),
    [pendingIntent, beginIntent, updateIntentStatus, clearIntent]
  );

  return (
    <WalletContext.Provider value={value}>{children}</WalletContext.Provider>
  );
}

export function useWallet(): WalletContextValue {
  const context = useContext(WalletContext);
  if (!context) {
    throw new Error("useWallet must be used within a WalletProvider");
  }
  return context;
}
