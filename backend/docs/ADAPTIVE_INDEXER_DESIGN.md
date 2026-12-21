# Adaptive Catch-Up Scheduling Design

**Status**: Design Phase  
**Version**: 1.1  
**Date**: 2026-10-16

## Executive Summary

Replace the fixed 30-second poll interval in EventIndexer with an adaptive scheduling system that detects when the indexer falls behind the chain tip and automatically accelerates catch-up. The system maintains backward compatibility while improving responsiveness during peak event periods and RPC degradation.

## Objectives

1. **Reduce catch-up latency** when the indexer falls behind by 100+ ledgers
2. **Gracefully degrade** when RPC is slow or unstable
3. **Maintain backward compatibility** with all existing API consumers and deployed contracts
4. **Add observability** for indexer scheduling decisions and health
5. **Enable operators** to tune behavior via environment variables
6. **Isolate replay checkpoints** per consumer/projection and decoder/schema version so projections can advance independently

## Algorithm Overview

### Catch-Up Modes

The scheduler operates in three modes:

#### 1. **Caught-Up Mode** (lag ≤ CAUGHT_UP_THRESHOLD)
- Poll interval: 30 seconds (normal)
- Batch size: 100 (normal)
- Rationale: Chain is current; periodic polling is sufficient

#### 2. **Behind Mode** (CAUGHT_UP_THRESHOLD < lag ≤ AGGRESSIVE_THRESHOLD)
- Poll interval: 10 seconds (aggressive)
- Batch size: 200 (increased)
- Rationale: Fell behind but not severely; moderate acceleration

#### 3. **Catch-Up Mode** (lag > AGGRESSIVE_THRESHOLD)
- Poll interval: 3 seconds (very aggressive)
- Batch size: 500 (max)
- Rationale: Significantly behind; maximum acceleration until caught up

### Transition Rules

1. **Caught-Up → Behind**: When `lag > CAUGHT_UP_THRESHOLD`
2. **Behind → Catch-Up**: When `lag > AGGRESSIVE_THRESHOLD`
3. **Catch-Up → Behind**: When `lag ≤ AGGRESSIVE_THRESHOLD && lag > CAUGHT_UP_THRESHOLD`
4. **Behind/Catch-Up → Caught-Up**: When `lag ≤ CAUGHT_UP_THRESHOLD`

### Backoff Strategy

When RPC fails or returns 0 ledger:

1. **First failure**: Log warning, keep current mode
2. **Consecutive failures**: Apply exponential backoff
   - Failure 1: wait 5 seconds extra
   - Failure 2: wait 15 seconds extra (3x)
   - Failure 3: wait 45 seconds extra (3x)
   - Failure 4+: wait 135 seconds extra (capped)
3. **Recovery**: After 1 successful poll, reset failure counter

**Backoff Formula**:
```
delay_ms = base_interval + (backoff_base_ms * (3 ^ consecutive_failures))
capped at: base_interval + backoff_max_ms
```

### State Machine

```
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│  ┌──────────────┐         ┌──────────────┐               │
│  │  Caught-Up   │<───────>│   Behind     │                │
│  │(30s, 100)    │         │ (10s, 200)   │                │
│  └──────────────┘         └──────────────┘                │
│        ^                         │                         │
│        │ lag ≤ threshold         │ lag > aggressive       │
│        │                         ▼                         │
│        │                   ┌──────────────┐               │
│        └──────────────────│  Catch-Up    │               │
│                           │ (3s, 500)    │               │
│                           └──────────────┘               │
│                                                             │
└─────────────────────────────────────────────────────────────┘

Backoff applied to all modes on RPC failures
```

## Per-Consumer Replay Checkpoints

Multiple projections (e.g. balances, activity feed, notifications) may consume the same canonical events at different speeds and with different decoders. A single shared progress marker would let a fast consumer skip work still required by a slower one, so replay progress is keyed by the full consumer identity.

### Checkpoint Key

```
(network, contract, consumer, decoder_version)
```

- `network`: chain/network identifier (e.g. `testnet`, `mainnet`)
- `contract`: contract address being indexed
- `consumer`: projection/consumer name (e.g. `balances`, `activity_feed`)
- `decoder_version`: schema/decoder version string (e.g. `v1`, `v2`)

### Checkpoint Table

```sql
CREATE TABLE indexer_replay_checkpoints (
  id SERIAL PRIMARY KEY,
  network VARCHAR(32) NOT NULL,
  contract VARCHAR(56) NOT NULL,
  consumer VARCHAR(64) NOT NULL,
  decoder_version VARCHAR(32) NOT NULL,

  -- Highest ledger fully committed by this consumer
  last_committed_ledger BIGINT NOT NULL DEFAULT 0,
  -- Monotonic guard: never regress below this value
  high_water_ledger BIGINT NOT NULL DEFAULT 0,

  -- Failed range tracking for diagnostics/metrics
  last_failed_from_ledger BIGINT,
  last_failed_to_ledger BIGINT,
  last_error_message TEXT,

  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  UNIQUE (network, contract, consumer, decoder_version)
);
```

### Commit Semantics

1. A consumer reads events from `last_committed_ledger + 1` up to the batch end.
2. The projection batch is applied inside a single DB transaction.
3. The checkpoint is advanced **only after** the projection batch commits, in the same transaction where possible, and only monotonically (`new_ledger > high_water_ledger`).
4. On process failure mid-batch, the transaction rolls back and the checkpoint remains at the last committed ledger; replay resumes from there.
5. Replay is idempotent: projections must upsert by event identity so re-processing a ledger after a crash produces no duplicate state changes.

### Decoder / Schema Version Changes

A checkpoint is bound to its `decoder_version`. When a consumer's decoder version changes:

- The new version starts from a fresh checkpoint key (no implicit reuse of the old version's progress).
- Operators must either trigger an **explicit rebuild** for the new version, or record a **compatibility declaration** stating the new decoder can safely resume from the previous version's checkpoint (in which case the checkpoint is seeded from the prior version's `high_water_ledger`).
- No decoder-version change may silently alter the active projection; rebuilds run against the new key and promotion is gated (see Promotion Guards).

### Promotion Guards

- Shadow rebuilds write to the new `(consumer, decoder_version)` checkpoint only.
- Promotion of a rebuilt projection requires the new checkpoint to have caught up to the active checkpoint's `high_water_ledger` and to have no unresolved failed ranges.
- Promotion never mutates the active checkpoint key implicitly; it is an explicit operator action.

### Metrics (Per Consumer)

- `indexer_consumer_lag_ledgers{network,contract,consumer,decoder_version}` (gauge) - chain tip minus `last_committed_ledger`
- `indexer_consumer_failed_ranges{network,contract,consumer,decoder_version}` (gauge) - count of unresolved failed ranges
- `indexer_consumer_checkpoint_ledger{network,contract,consumer,decoder_version}` (gauge) - current committed ledger

Labels are limited to operational identifiers (network, contract, consumer, decoder version). No user PII is included in metrics or logs.

## State Persistence

### New Table: `indexer_scheduler_state`

```sql
CREATE TABLE indexer_scheduler_state (
  id SERIAL PRIMARY KEY,
  contract VARCHAR(56) NOT NULL UNIQUE,
  
  -- Current mode: 'caught_up', 'behind', or 'catch_up'
  mode VARCHAR(20) NOT NULL DEFAULT 'caught_up',
  
  -- Backoff tracking
  consecutive_failures INT NOT NULL DEFAULT 0,
  last_poll_time TIMESTAMP,
  last_successful_poll_time TIMESTAMP,
  
  -- Diagnostic metadata
  last_lag_ledgers INT,
  last_error_message TEXT,
  
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

**Why**: Survive restarts without losing catch-up context. Allows operational diagnostics.

## Configuration

### Environment Variables

```env
# Adaptive scheduler thresholds (ledgers)
INDEXER_CAUGHT_UP_THRESHOLD=50        # Switch from catch-up to behind
INDEXER_AGGRESSIVE_THRESHOLD=100      # Switch from behind to catch-up

# Mode-specific intervals (milliseconds)
INDEXER_INTERVAL_CAUGHT_UP_MS=30000   # Normal polling
INDEXER_INTERVAL_BEHIND_MS=10000      # Moderate acceleration
INDEXER_INTERVAL_CATCH_UP_MS=3000     # Aggressive catch-up

# Mode-specific batch sizes (ledgers)
INDEXER_BATCH_SIZE_CAUGHT_UP=100      # Normal batch
INDEXER_BATCH_SIZE_BEHIND=200         # Increased during behind
INDEXER_BATCH_SIZE_CATCH_UP=500       # Max batch during catch-up

# Backoff configuration
INDEXER_BACKOFF_BASE_MS=5000          # Initial backoff
INDEXER_BACKOFF_MAX_MS=135000         # Max total backoff
INDEXER_BACKOFF_MULTIPLIER=3          # Exponential multiplier

# Feature flag for adaptive mode (safe to disable for rollback)
INDEXER_ADAPTIVE_SCHEDULING=true
```

**Backward Compatibility**: If `INDEXER_ADAPTIVE_SCHEDULING=false`, fall back to fixed interval/batch (current behavior).

## Metrics

### New Gauges

- `indexer_scheduler_mode` (gauge) - Current mode: 0=caught_up, 1=behind, 2=catch_up
- `indexer_backoff_level` (gauge) - Current backoff multiplier (0-N)
- `indexer_consecutive_failures` (counter) - Consecutive RPC failures since last success

### New Counters

- `indexer_mode_transitions` (counter) - Transitions between modes (label: from→to)
- `indexer_backoff_triggered` (counter) - Times backoff was activated

### Existing Metrics (Enhanced)

- `indexer_lag_ledgers` (gauge) - Already tracked; will drive mode transitions
- `indexer_poll_duration_ms` (histogram) - Already tracked; used to tune intervals

## Logging

### Structured Log Events

1. **Mode Transition**
   ```json
   {
     "event": "indexer_mode_transition",
     "from": "caught_up",
     "to": "behind",
     "lag": 120,
     "threshold": 100,
     "interval_ms": 10000,
     "batch_size": 200
   }
   ```

2. **Backoff Triggered**
   ```json
   {
     "event": "indexer_backoff_triggered",
     "consecutive_failures": 2,
     "backoff_ms": 45000,
     "total_wait": 55000,
     "reason": "RPC getLatestLedger failed"
   }
   ```

3. **Catch-Up Completed**
   ```json
   {
     "event": "indexer_catch_up_complete",
     "lag_before": 500,
     "lag_after": 0,
     "duration_ms": 15000,
     "events_processed": 1250
   }
   ```

## Authorization & Security

### API Access

- `/indexer/status` returns `scheduler_mode` and `backoff_level` in response (no auth change)
- `/admin/indexer/reset-backoff` to reset consecutive_failures (admin:indexer scope, new)
- No sensitive data exposed in metrics or logs

### Threat Model

| Threat | Mitigation |
|--------|-----------|
| DoS by rapid config changes | Environment variables only; no runtime API |
| Unbounded memory in failure tracking | Consecutive_failures capped; backoff capped |
| Information disclosure | All metrics are operational health; no PII/secrets |
| Unintended catch-up spam | Thresholds tuned conservatively; metrics monitored |

## Failure Scenarios

### Scenario 1: RPC Becomes Slow
- **Initial**: Caught-Up mode, 30s interval
- **Minute 1**: RPC latency 5s → poll takes 8s, still 30s interval (lag grows)
- **Minute 2**: Lag > 50 → Enter Behind mode, 10s interval
- **Minute 3**: Lag > 100 → Enter Catch-Up mode, 3s interval (plus backoff)
- **Minute 5**: RPC recovers → Lag shrinks, exit Catch-Up, shrink batch, restore 30s

### Scenario 2: RPC Outage During Restart
- **Restart**: `indexer_scheduler_state` loaded from DB
- **State**: Previous mode (e.g., "catch_up") restored
- **Backoff**: consecutive_failures = 0, backoff_level reset
- **Polling**: Resumes with adaptive intervals despite RPC down
- **Recovery**: After RPC recovers, scheduler adjusts based on lag

### Scenario 3: Ledger Gap + Slow Recovery
- **Gap detected**: 200-ledger gap between last committed ledger and chain tip
- **Recovery**: Scheduler enters Catch-Up mode, processes in 500-ledger batches
- **Per-consumer**: Each consumer resumes from its own `last_committed_ledger`; a consumer that failed mid-batch replays from its last committed ledger without affecting others
- **Gap detected**: 200-ledger gap
- **Mode**: Catch-Up (3s interval, 500 batch)
- **RPC slow**: Poll takes 10s, backoff applied
- **Recovery**: Gap closes, mode transitions to Caught-Up

## Versioned Ledger-Event SDK for Downstream Indexers

Downstream indexers consume ledger events through a published, versioned SDK. The SDK is the single contract between the backend event producer and external consumers; it must be deterministic, auditable, and safe to retry.

### Supported Event States

Every decoded ledger event carries an explicit `state`:

| State | Meaning | Consumer action |
|-------|---------|-----------------|
| `pending` | Observed on-chain, not yet finalized | Buffer only; do not apply financial effects |
| `finalized` | Confirmed at required ledger depth | Safe to apply; idempotent by `eventId` |
| `reorged` | Previously observed event invalidated by a reorg | Roll back any applied effect for `eventId` |
| `failed` | Event could not be decoded or validated | Reject; surface error; no partial side effects |

Invalid or stale actions (e.g., applying a `pending` event, or re-applying a `reorged` event) MUST be rejected by the SDK without partial financial side effects.

### Input Constraints

- `eventId`: non-empty, stable, globally unique string; used as the idempotency key.
- `ledger`: non-negative integer; strictly monotonic per cursor.
- `schemaVersion`: semver string (`MAJOR.MINOR.PATCH`); unknown majors are rejected.
- `amount`: exact integer in the asset's smallest unit (no floats, no rounding).
- `contract`: valid contract identifier matching the configured allow-list.

### Schema-Version Negotiation

1. Consumer declares `supportedSchemaVersions` (e.g., `["1.x"]`) at client construction.
2. SDK negotiates against the event's `schemaVersion`:
   - **Same major, lower/equal minor**: decode normally.
   - **Same major, higher minor**: decode known fields; unknown fields handled per rules below.
   - **Unknown major**: reject with `UnsupportedSchemaVersionError`; no partial decode.
3. Negotiation is deterministic and side-effect free; it never mutates persisted cursor state on failure.

### Unknown-Field Handling

- Unknown fields are preserved verbatim in `raw` and ignored for typed decoding.
- Unknown fields MUST NOT cause decode failure within a supported major version.
- Unknown fields are never interpreted as financial data; amounts come only from typed, validated fields.
- A strict mode (`rejectUnknownFields: true`) is available for consumers that require exact schema match.

### Stable Cursor Semantics

- A cursor is an opaque, stable token encoding `(ledger, eventId)` position.
- Cursors are monotonic: advancing never moves backward for the same consumer.
- Replaying from a cursor is idempotent: events already applied (by `eventId`) are skipped.
- Stale cursors (older than the retention window) are rejected with `StaleCursorError`; consumers must resync from a snapshot rather than silently skipping events.
- Cursor persistence is the consumer's responsibility; the SDK never advances a cursor until the event is durably applied.

### Retry & Idempotency

- All SDK reads are safe to retry; retries use the same cursor and `eventId` set.
- Applying an event is idempotent by `eventId`; duplicate delivery produces no additional financial effect.
- Transient transport failures retry with bounded exponential backoff; permanent decode/validation failures do not retry.
- On any failure, no partial financial side effects are committed.

### Authorization & Consent

- Reading ledger events requires a scoped API credential (`indexer:read`).
- The SDK never stores or logs credentials; tokens are supplied by the host application.
- Consumers must acknowledge the schema version they negotiate; mismatches are surfaced explicitly.

### Compatibility & Migration

- **Minor versions** are additive: new optional fields only; existing consumers continue to decode.
- **Major versions** may change semantics; consumers must opt in via `supportedSchemaVersions`.
- Deprecations are announced at least one minor version ahead and documented in the SDK changelog.
- Stored cursors remain valid across minor upgrades; major upgrades require a documented resync path.

### Validation & Fixtures

- Fixtures are maintained for every supported contract release and run in CI before publishing.
- Coverage includes: successful decode, unknown-field tolerance, unknown-major rejection, stale-cursor rejection, duplicate-delivery idempotency, reorg rollback, and dependency-failure (RPC/transport) behavior.
- Publishing is gated on all fixtures passing across every supported contract release.
