import { Router, Request, Response } from 'express';
import { Pool, PoolClient } from 'pg';

/**
 * Composite financial read endpoints with atomic snapshot semantics (#966).
 *
 * - All DB-backed fields in a single response are read inside one REPEATABLE READ
 *   transaction so they observe a single consistent database snapshot.
 * - Remote RPC / indexer calls are performed OUTSIDE the transaction so we never
 *   hold a DB transaction open while waiting on the network.
 * - Each response carries a snapshot/checkpoint token and per-source freshness
 *   boundaries. If source checkpoints are incompatible or stale beyond policy,
 *   the response is a typed partial/unavailable state instead of a success-shaped
 *   mixed result.
 * - Response shape is versioned (`schemaVersion`) for backward-compatible clients.
 */

export const DASHBOARD_SCHEMA_VERSION = '2';

/** Maximum allowed age (ms) of an on-chain/indexer checkpoint before it is stale. */
const MAX_CHECKPOINT_AGE_MS = Number(process.env.DASHBOARD_MAX_CHECKPOINT_AGE_MS ?? 60_000);
/** Maximum allowed skew (ms) between DB snapshot time and chain checkpoint time. */
const MAX_CHECKPOINT_SKEW_MS = Number(process.env.DASHBOARD_MAX_CHECKPOINT_SKEW_MS ?? 30_000);
/** Timeout (ms) for remote RPC/indexer calls. */
const RPC_TIMEOUT_MS = Number(process.env.DASHBOARD_RPC_TIMEOUT_MS ?? 5_000);

export type SnapshotStatus = 'ok' | 'partial' | 'unavailable';

export interface SourceFreshness {
  source: 'database' | 'indexer' | 'rpc';
  checkpoint: string | null;
  asOf: string | null;
  ageMs: number | null;
  stale: boolean;
}

export interface SnapshotMeta {
  schemaVersion: string;
  snapshotToken: string;
  status: SnapshotStatus;
  /** Reasons the response is partial/unavailable (empty when status === 'ok'). */
  reasons: string[];
  sources: SourceFreshness[];
}

export interface CompositeFinancialResponse {
  meta: SnapshotMeta;
  data: {
    loans: unknown[];
    repayments: unknown[];
    pools: unknown[];
    onChainTotals: unknown | null;
  };
}

interface ChainCheckpoint {
  checkpoint: string;
  asOf: string;
}

/**
 * Fetch the authoritative chain/indexer checkpoint. Runs OUTSIDE any DB
 * transaction. Returns null on timeout/error so the caller can degrade to a
 * typed partial/unavailable state.
 */
async function fetchChainCheckpoint(): Promise<ChainCheckpoint | null> {
  const endpoint = process.env.INDEXER_CHECKPOINT_URL;
  if (!endpoint) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, { signal: controller.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as { checkpoint?: string; asOf?: string };
    if (!body.checkpoint || !body.asOf) return null;
    return { checkpoint: body.checkpoint, asOf: body.asOf };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch on-chain-derived totals. Runs OUTSIDE any DB transaction.
 */
async function fetchOnChainTotals(): Promise<unknown | null> {
  const endpoint = process.env.INDEXER_TOTALS_URL;
  if (!endpoint) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function ageMsOf(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, now - t);
}

/**
 * Read all DB-backed fields from a single consistent transaction snapshot.
 * Uses REPEATABLE READ so every SELECT observes the same snapshot.
 */
async function readDbSnapshot(pool: Pool): Promise<{
  loans: unknown[];
  repayments: unknown[];
  pools: unknown[];
  dbAsOf: string;
}> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const asOfRes = await client.query('SELECT now() AS as_of');
    const dbAsOf = new Date(asOfRes.rows[0].as_of).toISOString();

    const [loans, repayments, pools] = await Promise.all([
      client.query('SELECT * FROM loans ORDER BY id'),
      client.query('SELECT * FROM repayments ORDER BY id'),
      client.query('SELECT * FROM pools ORDER BY id'),
    ]);

    await client.query('COMMIT');
    return {
      loans: loans.rows,
      repayments: repayments.rows,
      pools: pools.rows,
      dbAsOf,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export function createDashboardRouter(pool: Pool): Router {
  const router = Router();

  router.get('/financial-summary', async (_req: Request, res: Response) => {
    const now = Date.now();

    // Remote calls happen first, outside any DB transaction.
    const [chainCheckpoint, onChainTotals] = await Promise.all([
      fetchChainCheckpoint(),
      fetchOnChainTotals(),
    ]);

    // DB snapshot read in its own consistent transaction.
    let dbSnapshot: Awaited<ReturnType<typeof readDbSnapshot>> | null = null;
    let dbError: string | null = null;
    try {
      dbSnapshot = await readDbSnapshot(pool);
    } catch (err) {
      dbError = err instanceof Error ? err.message : 'database read failed';
    }

    const reasons: string[] = [];
    const sources: SourceFreshness[] = [];

    // Database source freshness.
    const dbAsOf = dbSnapshot?.dbAsOf ?? null;
    const dbAge = ageMsOf(dbAsOf, now);
    const dbStale = dbAge === null || dbAge > MAX_CHECKPOINT_AGE_MS;
    sources.push({
      source: 'database',
      checkpoint: dbAsOf,
      asOf: dbAsOf,
      ageMs: dbAge,
      stale: dbStale,
    });
    if (dbError) reasons.push(`database_unavailable:${dbError}`);
    else if (dbStale) reasons.push('database_stale');

    // Indexer / chain checkpoint freshness.
    const chainAsOf = chainCheckpoint?.asOf ?? null;
    const chainAge = ageMsOf(chainAsOf, now);
    const chainStale = chainAge === null || chainAge > MAX_CHECKPOINT_AGE_MS;
    sources.push({
      source: 'indexer',
      checkpoint: chainCheckpoint?.checkpoint ?? null,
      asOf: chainAsOf,
      ageMs: chainAge,
      stale: chainStale,
    });
    if (!chainCheckpoint) reasons.push('indexer_checkpoint_unavailable');
    else if (chainStale) reasons.push('indexer_checkpoint_stale');

    // RPC / on-chain totals freshness.
    const rpcAvailable = onChainTotals !== null;
    sources.push({
      source: 'rpc',
      checkpoint: chainCheckpoint?.checkpoint ?? null,
      asOf: chainAsOf,
      ageMs: chainAge,
      stale: !rpcAvailable || chainStale,
    });
    if (!rpcAvailable) reasons.push('rpc_unavailable');

    // Checkpoint compatibility: DB snapshot and chain checkpoint must be close.
    if (dbAsOf && chainAsOf) {
      const skew = Math.abs(Date.parse(dbAsOf) - Date.parse(chainAsOf));
      if (skew > MAX_CHECKPOINT_SKEW_MS) {
        reasons.push('checkpoint_incompatible');
      }
    }

    // Determine typed status.
    let status: SnapshotStatus = 'ok';
    if (dbError || !dbSnapshot) {
      status = 'unavailable';
    } else if (reasons.length > 0) {
      status = 'partial';
    }

    const snapshotToken = [
      `db:${dbAsOf ?? 'none'}`,
      `chain:${chainCheckpoint?.checkpoint ?? 'none'}`,
    ].join('|');

    const payload: CompositeFinancialResponse = {
      meta: {
        schemaVersion: DASHBOARD_SCHEMA_VERSION,
        snapshotToken,
        status,
        reasons,
        sources,
      },
      data: {
        loans: dbSnapshot?.loans ?? [],
        repayments: dbSnapshot?.repayments ?? [],
        pools: dbSnapshot?.pools ?? [],
        onChainTotals: status === 'ok' ? onChainTotals : null,
      },
    };

    // 200 for ok/partial (client can inspect meta.status), 503 for unavailable.
    res.status(status === 'unavailable' ? 503 : 200).json(payload);
  });

  return router;
}

export default createDashboardRouter;
