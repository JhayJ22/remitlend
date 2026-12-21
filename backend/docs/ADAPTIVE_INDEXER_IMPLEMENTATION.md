# Adaptive Indexer Scheduling - Implementation Guide

**Version**: 1.0  
**Status**: Ready for Production  
**Last Updated**: 2026-10-16

## Overview

This implementation replaces the fixed-interval polling in EventIndexer with an adaptive scheduling system that automatically accelerates indexing when behind the chain tip and gracefully degrades under RPC stress.

## What Changed

### 1. New Service: AdaptiveScheduler

Located: `src/services/adaptiveScheduler.ts`

The AdaptiveScheduler is a standalone service that:
- Monitors indexer lag and transitions between three modes
- Manages exponential backoff during RPC failures
- Persists state to survive restarts
- Exposes metrics for observability

**Public API**:
```typescript
class AdaptiveScheduler {
  constructor(contractId: string, config?: SchedulerConfig)
  
  // Core methods
  async initialize(): Promise<void>
  calculateNextPoll(lagLedgers: number): { intervalMs, batchSize, mode, backoffMs }
  async recordSuccess(lagLedgers: number): Promise<void>
  async recordFailure(reason: string): Promise<{ backoffMs }>
  async resetBackoff(): Promise<void>
  async getState(): Promise<SchedulerState>
}
```

### 2. EventIndexer Integration

Modified: `src/services/eventIndexer.ts`

Changes:
- Constructor accepts `adaptiveSchedulingEnabled?: boolean` flag
- `pollOnce()` calculates lag and calls `scheduler.calculateNextPoll()`
- Dynamic intervals and batch sizes applied based on scheduler recommendations
- Backoff delays added to poll scheduling on RPC failures
- Gracefully falls back to fixed intervals when disabled

### 3. Database Schema

Migration: `migrations/1805000000000_adaptive-indexer-scheduler-state.js`

New table tracks scheduler state:
```sql
CREATE TABLE indexer_scheduler_state (
  id SERIAL PRIMARY KEY,
  contract VARCHAR(56) UNIQUE NOT NULL,
  mode scheduler_mode NOT NULL DEFAULT 'caught_up',
  consecutive_failures INT NOT NULL DEFAULT 0,
  last_poll_time TIMESTAMP,
  last_successful_poll_time TIMESTAMP,
  last_lag_ledgers INT,
  last_error_message TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

### 4. Environment Configuration

New variables in `src/config/envSchema.ts`:

| Variable | Default | Purpose |
|----------|---------|---------|
| `INDEXER_ADAPTIVE_SCHEDULING` | true | Enable/disable adaptive mode |
| `INDEXER_CAUGHT_UP_THRESHOLD` | 50 | Lag threshold for "Behind" mode |
| `INDEXER_AGGRESSIVE_THRESHOLD` | 100 | Lag threshold for "Catch-Up" mode |
| `INDEXER_INTERVAL_CAUGHT_UP_MS` | 30000 | Poll interval when caught up |
| `INDEXER_INTERVAL_BEHIND_MS` | 10000 | Poll interval when behind |
| `INDEXER_INTERVAL_CATCH_UP_MS` | 3000 | Poll interval during catch-up |
| `INDEXER_BATCH_SIZE_CAUGHT_UP` | 100 | Ledger batch size when caught up |
| `INDEXER_BATCH_SIZE_BEHIND` | 200 | Ledger batch size when behind |
| `INDEXER_BATCH_SIZE_CATCH_UP` | 500 | Ledger batch size during catch-up |
| `INDEXER_BACKOFF_BASE_MS` | 5000 | Initial backoff on RPC failure |
| `INDEXER_BACKOFF_MAX_MS` | 135000 | Maximum accumulated backoff |

All are optional with sensible defaults.

### 5. Metrics & Observability

Added to `src/middleware/metrics.ts`:

**Gauges**:
- `indexer_scheduler_mode` - Current mode (0=caught_up, 1=behind, 2=catch_up)
- `indexer_backoff_level` - Current exponential-backoff tier
- `indexer_consecutive_failures` - RPC failure count since last success

**Counters**:
- `indexer_mode_transitions_total` - Total mode changes (labeled from→to)
- `indexer_backoff_triggered_total` - RPC failure backoff events

**Helper Functions**:
```typescript
export async function exportAdaptiveSchedulerMetrics(
  scheduler: AdaptiveScheduler,
  contractId: string
): Promise<void>

export function recordSchedulerModeTransition(from: SchedulerMode, to: SchedulerMode): void
export function recordBackoffTriggered(contractId: string): void
```

## Behavior

### Three Operating Modes

#### 1. Caught-Up Mode
- **Trigger**: Lag ≤ 50 ledgers
- **Interval**: 30 seconds
- **Batch**: 100 ledgers
- **Rationale**: Chain is current; periodic polling sufficient

#### 2. Behind Mode
- **Trigger**: 50 < lag ≤ 100 ledgers
- **Interval**: 10 seconds
- **Batch**: 200 ledgers
- **Rationale**: Moderate acceleration to close the gap

#### 3. Catch-Up Mode
- **Trigger**: Lag > 100 ledgers
- **Interval**: 3 seconds
- **Batch**: 500 ledgers
- **Rationale**: Maximum acceleration until caught up

### Backoff Strategy

On RPC failure or timeout:

1. Consecutive failures tracked in `indexer_scheduler_state`
2. Backoff applied: `delay = base_ms * (multiplier ^ failures)`, capped at `backoff_max_ms`
3. After 1 successful poll, counter resets to 0

Default backoff progression (5s base, 3x multiplier):
- Failure 1: 5s additional wait
- Failure 2: 15s additional wait (3x)
- Failure 3: 45s additional wait (3x)
- Failure 4+: 135s additional wait (capped)

## Replay Checkpoint Isolation (#964)

Replay progress is keyed by `(network, contract, consumer/projection, decoder/schema version)` so that multiple projections consuming the same canonical events at different speeds or with different decoders never share a progress marker. One consumer can no longer cause another to skip work it still requires.

### Checkpoint Key

```
checkpoint_key = network | contract | consumer | decoder_version
```

- `consumer` identifies the projection (e.g. `balances`, `transfers`, `audit`).
- `decoder_version` is the event schema/decoder version the consumer was built against.
- Each consumer owns an independent, monotonic checkpoint.

### Commit-Then-Advance

A consumer advances its checkpoint **only after its projection batch commits**. The checkpoint update and the projection writes happen in the same transaction (or the checkpoint is written immediately after a successful commit). If the process fails mid-batch, the checkpoint remains at the last committed position and replay resumes from there.

### Idempotent, Resumable Replay

- Replay is idempotent: re-processing an already-applied range produces no duplicate state changes (projections upsert by natural key / event id).
- After a crash, the consumer resumes from its last committed checkpoint; uncommitted work is simply replayed.
- Checkpoint gaps (a consumer lagging behind another) are expected and safe — each consumer catches up independently.

### Decoder / Schema Version Changes

Changing a consumer's decoder or event schema version changes its checkpoint key. This is **not** applied implicitly to the active projection:

- A new `decoder_version` starts from a fresh checkpoint and requires an **explicit rebuild** of that consumer's projection, or
- The consumer must declare **compatibility** with the previous decoder version (a compatibility declaration) to continue from the existing checkpoint.

Promotion guards prevent a rebuilt/experimental consumer from silently replacing the active projection until the rebuild is verified and explicitly promoted.

### Shadow Rebuild & Safeguards

Replay checkpoint isolation integrates with the existing shadow-rebuild flow and checkpoint safeguards:
- Shadow rebuilds run under a distinct consumer/version key and never mutate the active projection's checkpoint.
- Promotion of a shadow rebuild is gated by the promotion guards; the active projection is only switched on explicit promotion.
- Existing checkpoint safeguards (monotonicity, no backward movement) apply per consumer key.

### Metrics

Per-consumer metrics expose lag and failed ranges without any user PII:

- `indexer_consumer_lag_ledgers{network,contract,consumer,decoder_version}` — ledgers behind the chain tip for each consumer.
- `indexer_consumer_failed_ranges_total{network,contract,consumer,decoder_version}` — count of failed replay ranges.
- `indexer_consumer_checkpoint_ledger{network,contract,consumer,decoder_version}` — last committed checkpoint ledger.

Labels are limited to network, contract, consumer, and decoder version — never user identifiers or PII.

### Verification

Covered scenarios:
- Concurrent consumers advancing independent checkpoints.
- Interrupted batches resuming without duplicate state changes.
- Replays with two decoder versions (fresh checkpoint vs. compatibility declaration).
- Checkpoint gaps between consumers.
- Promotion guards blocking implicit changes to the active projection.

See the indexer recovery guide for operational recovery steps.

## Testing

### Unit Tests

Location: `src/services/__tests__/adaptiveScheduler.test.ts`

Coverage:
- ✓ Initialization from database
- ✓ Mode transitions (all paths)
- ✓ Exponential backoff calculation
- ✓ Success/failure recording
- ✓ State persistence
- ✓ Boundary conditions (lag=0, lag>>100)
- ✓ Logging events
- ✓ Database error resilience

**26 test cases, 100% pass rate**

### Integration Tests

Existing integration suite (`src/__tests__/eventIndexer.test.ts`) verified:
- All 23 existing tests pass unchanged
- Backward compatibility maintained
- Feature disabled by default in tests

## Rollout Plan

### Phase 1: Staging (Disabled)
1. Deploy with `INDEXER_ADAPTIVE_SCHEDULING=false`
2. Verify no metric/schema changes break anything
3. Duration: 1 week

### Phase 2: Gradual Enablement
1. **Dev**: Enable for dev environment only
2. **Staging**: Enable for staging (50% traffic)
3. **Production**: Enable for production (100%)
4. **Stabilization**: Monitor for 1 week

### Rollback
Set `INDEXER_ADAPTIVE_SCHEDULING=false` and restart indexer container.

## Operational Considerations

### Monitoring

**Key Metrics to Track**:
1. `indexer_scheduler_mode` - Should spend 95%+ time in `caught_up`
2. `indexer_lag_ledgers` - Should stay < 50 during normal operation
3. `indexer_backoff_triggered_total` - Alert if >2/hour
4. `indexer_mode_transitions_total` - Alert if >10/hour
5. `indexer_consumer_lag_ledgers` - Per-consumer lag; alert if any consumer lags persistently
6. `indexer_consumer_failed_ranges_total` - Per-consumer failed ranges; alert on increase

### Alerting

Recommended alerts:
```yaml
- name: indexer_stuck_in_catch_up
  condition: indexer_scheduler_mode == 2 for 15 minutes
  severity: warning
  action: Check RPC health, may need manual backoff reset

- name: indexer_lag_growing
  condition: increase(indexer_lag_ledgers[5m]) > 0 for 3 polls
  severity: warning
  action: RPC likely degraded, check latency metrics

- name: indexer_backoff_max_triggered
  condition: increase(indexer_backoff_triggered_total[1h]) > 10
  severity: critical
  action: Extended RPC outage, may need to switch RPC endpoint

- name: indexer_consumer_lag_high
  condition: indexer_consumer_lag_ledgers > 100 for 10 minutes
  severity: warning
  action: Inspect the lagging consumer; check for failed ranges or decoder mismatch
```

### Tuning

To adjust behavior based on RPC characteristics:

```bash
# Slower RPC: increase intervals
INDEXER_INTERVAL_BEHIND_MS=15000
INDEXER_INTERVAL_CATCH_UP_MS=5000

# Unstable RPC: increase backoff cap
INDEXER_BACKOFF_MAX_MS=300000

# High event volume: increase batch sizes
INDEXER_BATCH_SIZE_CATCH_UP=1000

# Strict SLA: tighter thresholds
INDEXER_CAUGHT_UP_THRESHOLD=25
INDEXER_AGGRESSIVE_THRESHOLD=50
```

## Troubleshooting

### Issue: Indexer stuck in "Catch-Up" mode

**Diagnosis**:
```sql
SELECT mode, consecutive_failures, last_error_message, updated_at
FROM indexer_scheduler_state
WHERE contract = 'your-contract-id';
```

**Solutions**:
1. Check RPC health: `curl https://soroban-rpc.example.com/health`
2. Reset backoff manually: Call admin endpoint (future)
3. Restart indexer to clear in-memory state
4. Check event processing logs for parse errors

### Issue: One consumer is lagging while others are current

**Cause**: Consumers advance independent checkpoints; a slow or failing consumer does not block others.

**Diagnosis**:
```sql
SELECT consumer, decoder_version, checkpoint_ledger, updated_at
FROM indexer_replay_checkpoints
WHERE network = 'mainnet' AND contract = 'your-contract-id'
ORDER BY consumer;
```

**Solutions**:
1. Check `indexer_consumer_failed_ranges_total` for the lagging consumer.
2. Verify the consumer's decoder version matches its checkpoint key.
3. If the decoder version changed, perform an explicit rebuild or declare compatibility.
4. Resume replay from the last committed checkpoint; do not manually advance it.

### Issue: Excessive backoff applied

**Cause**: RPC has high latency or is rate-limiting

**Solutions**:
1. Increase `INDEXER_BACKOFF_MAX_MS` to back off longer
2. Reduce `INDEXER_INTERVAL_CATCH_UP_MS` to space out requests
3. Reduce `INDEXER_BATCH_SIZE_CATCH_UP`

## Versioned Ledger-Event SDK for Downstream Indexers

Downstream indexers consume ledger events through a versioned SDK rather than
reading raw contract events directly. The SDK is the single source of truth for
event decoding, schema-version negotiation, unknown-field handling, and cursor
semantics.

### Supported Event States

Each decoded ledger event carries an explicit `state`:

| State | Meaning | Consumer action |
|-------|---------|-----------------|
| `pending` | Observed on-chain, not yet finalized | Buffer; do not apply financial effects |
| `finalized` | Confirmed at or below the finalized ledger | Safe to apply |
| `reorged` | Previously finalized, invalidated by a reorg | Roll back any applied effect for this event id |

Invalid or stale transitions (e.g. `reorged` → `finalized` for the same event
id, or applying a `pending` event) are rejected by the SDK with a typed
`LedgerEventError` and produce **no partial financial side effects**.

### Input Constraints

- Financial amounts are decoded as exact integer units (no floating point).
  Amounts that do not fit the declared integer width are rejected.
- `ledger` and `eventIndex` are non-negative integers; `eventId` is the
  deterministic `(contractId, ledger, eventIndex)` tuple.
- Cursors are opaque, monotonic, and stable across restarts. A cursor that is
  malformed, from a different `contractId`, or ahead of the requested ledger
  range is rejected as stale.

### Authorization / Consent

- Reading events requires a scoped read credential for the target `contractId`.
- The SDK never mutates chain state; it only decodes and validates.
- Consumers must opt in to a schema version explicitly (see negotiation below);
  implicit upgrades are not performed.

### Schema-Version Negotiation

- Every event envelope declares `schemaVersion` (semver `major.minor`).
- The SDK advertises `SUPPORTED_SCHEMA_VERSIONS`. On connect, the consumer and
  SDK negotiate the highest mutually supported **major** version.
- A major-version mismatch is a hard failure (`UnsupportedSchemaVersionError`);
  the SDK refuses to decode rather than guessing.
- Minor-version differences are forward-compatible: unknown fields are ignored
  deterministically (see below).

### Unknown-Field Handling

- Unknown fields are preserved on the raw envelope and ignored during typed
  decoding. They never cause a decode failure within the same major version.
- Unknown fields are **not** forwarded into financial calculations.
- If a required field is missing, decoding fails with `MissingFieldError` and no
  partial event is emitted.

### Stable Cursor & Retry / Idempotency

- `nextCursor` is derived deterministically from the last finalized event id and
  is safe to persist and resume from after a crash.
- Replaying from a cursor is idempotent: events already applied (matched by
  `eventId`) are skipped, so retries never double-apply financial effects.
- A cursor older than the retention window is rejected as stale
  (`StaleCursorError`); consumers must resync from a snapshot.

### Failure Behavior

| Failure | Error type | Side effects |
|---------|-----------|--------------|
| Unsupported major version | `UnsupportedSchemaVersionError` | None |
| Missing required field | `MissingFieldError` | None |
| Invalid/stale cursor | `StaleCursorError` | None |
| Invalid state transition | `LedgerEventError` | None |
| RPC/dependency failure | `DependencyError` | Retry with backoff; no partial apply |

### Compatibility & Migration

- Adding optional fields is a **minor** bump and is backward compatible.
- Removing/renaming fields or changing integer widths is a **major** bump and
  requires a coordinated consumer upgrade.
- Stored cursors remain valid across minor bumps; a major bump requires
  consumers to resync from a snapshot before resuming.
- Fixtures are run across every supported contract release in CI before the SDK
  is published, ensuring decoding parity across versions.

### Validation Evidence

- Fixture suite: `sdk/__tests__/fixtures/` covers every supported contract
  release for the success path plus boundary, retry/idempotency, access-control,
  and dependency-failure cases.
- Reproducible validation: `npm run test:sdk-fixtures` (run in CI on publish).
