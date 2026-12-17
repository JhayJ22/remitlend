/**
 * Shared API response types.
 *
 * Snapshot semantics (issue #966):
 * Composite financial read endpoints (dashboard totals that combine loan,
 * repayment and pool data) return a `snapshot` envelope so clients can tell
 * which database/ledger moment a response was assembled from. All DB-backed
 * fields in one response are read from a single consistent transaction
 * snapshot; on-chain-derived fields carry the chain/indexer checkpoint that
 * was authoritative when they were fetched. Remote RPC calls are never made
 * while a database transaction is held open.
 *
 * Response compatibility is versioned via `snapshot.schemaVersion`.
 */

export const SNAPSHOT_SCHEMA_VERSION = 1 as const;

/** Freshness boundary for a single data source contributing to a response. */
export interface SourceFreshness {
  /** Source identifier, e.g. "database", "indexer", "chain". */
  source: string;
  /** Authoritative checkpoint for this source (block height, ledger seq, tx id). */
  checkpoint: string | null;
  /** ISO-8601 timestamp of the data as of the checkpoint. */
  asOf: string | null;
  /** Age of the source data in milliseconds at response time, if known. */
  ageMs: number | null;
  /** Whether this source satisfied the freshness policy for the request. */
  fresh: boolean;
}

/** Typed state of a composite read response. */
export type SnapshotState = "complete" | "partial" | "unavailable";

/** Reason a composite read could not be served as a complete snapshot. */
export type SnapshotDegradedReason =
  | "stale_indexer"
  | "incompatible_checkpoints"
  | "rpc_timeout"
  | "source_unavailable";

/** Snapshot/checkpoint envelope attached to composite financial reads. */
export interface SnapshotEnvelope {
  /** Version of the snapshot envelope contract for backward-compatible parsing. */
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  /** Opaque token identifying this snapshot (DB tx snapshot + checkpoints). */
  token: string;
  /** ISO-8601 time the snapshot was assembled. */
  capturedAt: string;
  /** Overall state of the response. */
  state: SnapshotState;
  /** Per-source freshness boundaries. */
  sources: SourceFreshness[];
  /** Present when state is not "complete". */
  degradedReason?: SnapshotDegradedReason;
  /** Human-readable detail for degraded states. */
  degradedMessage?: string;
}

/**
 * Wrapper for composite financial read responses.
 *
 * When `snapshot.state` is "complete", `data` is fully populated from one
 * consistent snapshot. When "partial" or "unavailable", `data` may be null or
 * contain only the fields whose sources were fresh; clients must check
 * `snapshot.state` before treating totals as authoritative.
 */
export interface SnapshotResponse<T> {
  snapshot: SnapshotEnvelope;
  data: T | null;
}

/** Freshness policy applied when deciding whether a source is usable. */
export interface SnapshotFreshnessPolicy {
  /** Maximum acceptable age (ms) for indexer-derived data. */
  maxIndexerAgeMs: number;
  /** Maximum acceptable age (ms) for chain-derived data. */
  maxChainAgeMs: number;
  /** Timeout (ms) for remote RPC calls made outside the DB transaction. */
  rpcTimeoutMs: number;
}
