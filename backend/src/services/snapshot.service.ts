import { Pool, PoolClient } from 'pg';

export type SnapshotSource = 'database' | 'chain' | 'indexer';

export interface SourceFreshness {
  source: SnapshotSource;
  checkpoint: string | null;
  observedAt: string;
  maxAgeMs: number;
  stale: boolean;
}

export interface SnapshotToken {
  id: string;
  capturedAt: string;
  sources: Record<SnapshotSource, SourceFreshness>;
}

export type SnapshotStatus = 'ok' | 'partial' | 'unavailable';

export interface SnapshotEnvelope<T> {
  apiVersion: 'v2';
  status: SnapshotStatus;
  snapshot: SnapshotToken;
  data: T | null;
  unavailableSources: SnapshotSource[];
  reason?: string;
}

export interface SnapshotPolicy {
  maxChainAgeMs: number;
  maxIndexerAgeMs: number;
  requireCompatibleCheckpoints: boolean;
}

export const DEFAULT_SNAPSHOT_POLICY: SnapshotPolicy = {
  maxChainAgeMs: 30_000,
  maxIndexerAgeMs: 60_000,
  requireCompatibleCheckpoints: true,
};

export interface ChainCheckpoint {
  checkpoint: string | null;
  observedAt: Date;
}

export interface IndexerCheckpoint {
  checkpoint: string | null;
  observedAt: Date;
}

export interface CompositeReadOptions {
  policy?: Partial<SnapshotPolicy>;
  /** Remote RPC fetch executed OUTSIDE the DB transaction. */
  fetchChainCheckpoint: () => Promise<ChainCheckpoint>;
  /** Indexer checkpoint fetch executed OUTSIDE the DB transaction. */
  fetchIndexerCheckpoint: () => Promise<IndexerCheckpoint>;
}

function isStale(observedAt: Date, maxAgeMs: number, now: Date): boolean {
  return now.getTime() - observedAt.getTime() > maxAgeMs;
}

function buildFreshness(
  source: SnapshotSource,
  checkpoint: string | null,
  observedAt: Date,
  maxAgeMs: number,
  now: Date,
): SourceFreshness {
  return {
    source,
    checkpoint,
    observedAt: observedAt.toISOString(),
    maxAgeMs,
    stale: isStale(observedAt, maxAgeMs, now),
  };
}

/**
 * Executes a composite financial read with atomic snapshot semantics.
 *
 * - Remote RPC/indexer checkpoints are fetched BEFORE opening the DB transaction,
 *   so no database transaction is held open while awaiting remote calls.
 * - All DB-backed fields are read inside a single REPEATABLE READ transaction,
 *   guaranteeing a consistent database snapshot.
 * - If source checkpoints are stale beyond policy or incompatible, a typed
 *   partial/unavailable envelope is returned instead of a success-shaped mixed result.
 */
export async function readCompositeSnapshot<T>(
  pool: Pool,
  readDb: (client: PoolClient) => Promise<T>,
  options: CompositeReadOptions,
): Promise<SnapshotEnvelope<T>> {
  const policy: SnapshotPolicy = { ...DEFAULT_SNAPSHOT_POLICY, ...options.policy };

  // 1. Fetch remote checkpoints OUTSIDE any DB transaction.
  let chain: ChainCheckpoint | null = null;
  let indexer: IndexerCheckpoint | null = null;
  let remoteError: string | undefined;

  try {
    chain = await options.fetchChainCheckpoint();
  } catch (err) {
    remoteError = `chain checkpoint unavailable: ${(err as Error).message}`;
  }
  try {
    indexer = await options.fetchIndexerCheckpoint();
  } catch (err) {
    remoteError = remoteError
      ? `${remoteError}; indexer checkpoint unavailable: ${(err as Error).message}`
      : `indexer checkpoint unavailable: ${(err as Error).message}`;
  }

  const now = new Date();
  const dbObservedAt = now;

  const sources: Record<SnapshotSource, SourceFreshness> = {
    database: buildFreshness('database', null, dbObservedAt, 0, now),
    chain: buildFreshness(
      'chain',
      chain?.checkpoint ?? null,
      chain?.observedAt ?? now,
      policy.maxChainAgeMs,
      now,
    ),
    indexer: buildFreshness(
      'indexer',
      indexer?.checkpoint ?? null,
      indexer?.observedAt ?? now,
      policy.maxIndexerAgeMs,
      now,
    ),
  };

  const unavailableSources: SnapshotSource[] = [];
  if (!chain) unavailableSources.push('chain');
  if (!indexer) unavailableSources.push('indexer');
  if (chain && sources.chain.stale) unavailableSources.push('chain');
  if (indexer && sources.indexer.stale) unavailableSources.push('indexer');

  const incompatible =
    policy.requireCompatibleCheckpoints &&
    chain?.checkpoint != null &&
    indexer?.checkpoint != null &&
    chain.checkpoint !== indexer.checkpoint;

  const snapshot: SnapshotToken = {
    id: `${dbObservedAt.getTime()}-${chain?.checkpoint ?? 'none'}-${indexer?.checkpoint ?? 'none'}`,
    capturedAt: dbObservedAt.toISOString(),
    sources,
  };

  // 2. If sources are unavailable/stale/incompatible, do not return a success-shaped mixed result.
  if (unavailableSources.length > 0 || incompatible) {
    const reason = incompatible
      ? 'chain and indexer checkpoints are incompatible'
      : remoteError ?? 'one or more sources are stale or unavailable';
    return {
      apiVersion: 'v2',
      status: unavailableSources.length === 3 ? 'unavailable' : 'partial',
      snapshot,
      data: null,
      unavailableSources,
      reason,
    };
  }

  // 3. Read all DB-backed fields from one consistent transaction snapshot.
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const data = await readDb(client);
    await client.query('COMMIT');
    return {
      apiVersion: 'v2',
      status: 'ok',
      snapshot,
      data,
      unavailableSources: [],
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    return {
      apiVersion: 'v2',
      status: 'unavailable',
      snapshot,
      data: null,
      unavailableSources: ['database'],
      reason: `database read failed: ${(err as Error).message}`,
    };
  } finally {
    client.release();
  }
}
