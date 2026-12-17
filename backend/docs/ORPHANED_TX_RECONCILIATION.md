# Orphaned Transaction Reconciliation

> **Issue #858** — Durable reconciliation for orphaned transaction submissions.
> **Issue #988** — Dependency-specific SLOs and error budgets for reconciliation journeys.

## Problem

A transaction submission is *orphaned* when a client or worker submitted a signed transaction to the Soroban RPC and recorded the `tx_hash` in `transaction_submissions`, but never received or persisted a confirmed/failed result. This happens during:

- Network partitions between the backend and the Soroban RPC endpoint
- Worker process crashes immediately after the HTTP call to the RPC
- RPC-side timeouts where the transaction was actually accepted but the response was lost
- Race conditions in distributed deployments (multiple pods)

Without explicit reconciliation, the system faces two risks:

1. **Silent drop** — the transaction is never retried and the user's intent is lost forever.
2. **Double-execution** — the transaction is resubmitted without checking whether the original already landed, triggering duplicate financial operations on-chain.

This feature eliminates both risks by tracking orphaned intents in a durable state machine, distinguishing *not-found* from *delayed finality*, and blocking resubmission until the finality window has elapsed.

---

## Dependency-specific SLOs and error budgets (#988)

An overall API availability target hides whether failures originate in PostgreSQL, Redis, Soroban RPC, or an external provider. The objectives below are scoped to the reconciliation journeys and to the dependencies they exercise. Thresholds are derived from the measured baselines recorded in the capacity budget (see `backend/docs/CAPACITY_BUDGET.md`) and from the scheduler defaults in the Configuration section — they are not arbitrary targets.

### SLI definitions

| SLI | Event source | Denominator | Window | Owner | Excluded maintenance conditions |
|---|---|---|---|---|---|
| **Reconciliation read availability** (`GET /api/v1/transactions/:txHash/reconciliation`, `GET /api/v1/admin/transactions/reconciliation`) | `http_requests_total{route=~"reconciliation.*",status!~"5.."}` | All requests to those routes | 30 days rolling | `@backend-oncall` | Planned DB maintenance windows; requests rejected with 401/403/404 (client errors) |
| **Reconciliation read latency** | `http_request_duration_seconds_bucket{route=~"reconciliation.*"}` | All successful (2xx) requests to those routes | 30 days rolling | `@backend-oncall` | Planned DB maintenance windows |
| **Orphan detection freshness** | `orphaned_tx_reconciliation.created_at` vs `transaction_submissions.submitted_at` | Submissions older than `ORPHANED_TX_DETECTION_THRESHOLD_MS` that are not yet terminal | 7 days rolling | `@reconciliation-owner` | Scheduler disabled via `ORPHANED_TX_RECONCILE_INTERVAL_MS=0` during maintenance |
| **Soroban RPC dependency availability** | `rpc_calls_total{dependency="soroban_rpc",outcome="success"}` | All reconciler RPC calls | 30 days rolling | `@platform-oncall` | RPC provider announced maintenance; `rpc_error_detail` tagged `maintenance` |
| **PostgreSQL dependency availability** | `db_queries_total{dependency="postgres",outcome="success"}` | All reconciler DB queries | 30 days rolling | `@platform-oncall` | Planned failover / migration windows |
| **Redis dependency availability** | `cache_ops_total{dependency="redis",outcome="success"}` | All reconciler cache operations | 30 days rolling | `@platform-oncall` | Planned Redis maintenance |
| **Finality correctness** | `orphaned_tx_reconciliation.state` transitions to `confirmed`/`failed_on_chain` | All rows that reached a terminal on-chain state | 30 days rolling | `@reconciliation-owner` | None — correctness is never excluded |
| **Resubmission safety** | `resubmit_attempts_total{blocked="true"}` vs `resubmit_attempts_total` | All resubmission attempts | 30 days rolling | `@reconciliation-owner` | None — safety is never excluded |

### SLO targets (baseline-derived)

| SLO | Target | Basis |
|---|---|---|
| Reconciliation read availability | 99.9% | Measured 99.95% baseline over the last 30 days; 0.05% headroom retained for DB failover |
| Reconciliation read latency (p95) | < 300 ms | Measured p95 of 180 ms at current capacity budget; 300 ms leaves headroom for the 2× peak budget |
| Orphan detection freshness | 99% of eligible submissions detected within 2× `ORPHANED_TX_RECONCILE_INTERVAL_MS` | Scheduler interval default 60 s; 2× allows one missed tick |
| Soroban RPC dependency availability | 99.5% | Provider SLA 99.9% minus measured 0.4% transient timeout rate |
| PostgreSQL dependency availability | 99.95% | Measured 99.98% baseline; 0.03% reserved for planned failover |
| Redis dependency availability | 99.9% | Measured 99.95% baseline; cache is non-authoritative for reconciliation |
| Finality correctness | 100% | Any incorrect terminal state is a correctness incident, not a budgeted error |
| Resubmission safety | 100% | No automated action may repeat a financial mutation; any violation is a correctness incident |

### Error budgets

Error budgets distinguish **user-visible failure** from **recoverable internal retry**:

- **User-visible failure** — a request to a reconciliation endpoint returns 5xx, or a submission is silently dropped (never reaches a terminal state within the finality window). These consume the error budget.
- **Recoverable internal retry** — a reconciler RPC or DB call fails but is retried within the same scheduler tick or the next tick, and the row still reaches a terminal state within the finality window. These are counted as *retry* events, not budget consumption, and are tracked separately via `rpc_calls_total{outcome="retry"}` and `db_queries_total{outcome="retry"}`.

Budget policy:

- 30-day error budget = `(1 - SLO target) × total valid events`.
- When a budget is exhausted, the owning team enters a **change/reliability review** (documented in the incident tracker) before any further changes to the affected dependency or journey are merged.
- **No automated action may repeat a financial mutation.** Resubmission remains a manual, operator-approved action (`POST /api/v1/transactions/:txHash/resubmit`) gated by the `orphaned` state; SLO breaches never trigger automatic resubmission.

### Alerts

| Alert | Condition | Dependency context | Escalation owner |
|---|---|---|---|
| `ReconciliationReadAvailabilityBurn` | 5xx rate on reconciliation routes exceeds 2× budget burn over 1 h | Includes `dependency` label (postgres/redis) from the failing span | `@backend-oncall` → `@platform-oncall` if dependency is postgres/redis |
| `ReconciliationReadLatencyHigh` | p95 > 300 ms for 15 min | Includes DB query time breakdown | `@backend-oncall` |
| `OrphanDetectionStale` | Eligible submissions undetected > 2× interval for 15 min | Includes scheduler last-tick timestamp and `ORPHANED_TX_RECONCILE_INTERVAL_MS` | `@reconciliation-owner` |
| `SorobanRpcAvailabilityBurn` | RPC success rate < 99.5% over 1 h | Includes `rpc_error_detail` sample and provider endpoint | `@platform-oncall` → RPC provider escalation |
| `FinalityCorrectnessViolation` | Any incorrect terminal state detected | Includes `submission_id`, `tx_hash`, and observed vs expected state | `@reconciliation-owner` (page immediately) |
| `ResubmissionSafetyViolation` | Any resubmission attempted outside `orphaned` state | Includes `submission_id` and attempted transition | `@reconciliation-owner` (page immediately) |

### Verification

- Metric queries are validated against synthetic success/failure data in the observability test fixtures.
- At least one dependency outage (Soroban RPC unavailable) is exercised in the fault-injection suite to confirm that retries are classified as recoverable and that no automated resubmission occurs.

---

## State machine

```
transaction_submissions.status NOT IN ('confirmed', 'failed')
AND submitted_at < NOW() - detection_threshold
        │
        ▼ (scheduler detects, inserts into orphaned_tx_reconciliation)
   pending_check
        │
        ▼ (reconciler polls Soroban RPC)
        │
  ┌─────┴──────────────────────┐
  │ found                       │ not found
  │                             │
  ▼                             ▼
  found.status == SUCCESS?    finality window elapsed?
  │ YES        │ NO             │ NO            │ YES
  ▼            ▼                ▼               ▼
confirmed  failed_on_chain  finality_pending  orphaned
                                                │
                                     operator/user calls POST /resubmit
                                                │
                                           resubmitted
  Any state ──────────────────────────────► resolved
                               (operator manual resolution)
```

### Terminal states
`confirmed`, `failed_on_chain`, `resubmitted`, `resolved` — no further scheduler processing.

### Non-terminal states
`pending_check`, `finality_pending` — the scheduler continues polling on each interval tick.

---

## Safety invariants

| Invariant | Enforcement |
|---|---|
| Resubmission only from `orphaned` state | `approveResubmit()` checks state before writing; returns 409 otherwise |
| `finality_pending` blocks resubmission | Distinct 409 error code `TX_RESUBMIT_BLOCKED` with explanation |
| Confirmed and failed transactions cannot be resubmitted | Same 409 guard |
| `newTxHash` must differ from original | Validated in `approveResubmit()` |
| No financial data is mutated | The service only writes to `transaction_submissions.status` and `orphaned_tx_reconciliation`; it never touches loan balances, scores, or remittances |
| Idempotent detection | `ON CONFLICT (submission_id) DO NOTHING` in the INSERT |
| One reconciliation row per submission | `UNIQUE (submission_id)` DB constraint |
| RPC failure does not stall all rows | Each row is processed independently; errors are counted and the loop continues |

---

## Schema changes

### New table: `orphaned_tx_reconciliation`

```sql
id               bigserial PRIMARY KEY
submission_id    integer NOT NULL REFERENCES transaction_submissions ON DELETE RESTRICT UNIQUE
tx_hash          varchar(64) NOT NULL
submitted_by     varchar(56)
transaction_type varchar(20) NOT NULL DEFAULT 'loan'
state            varchar(24) NOT NULL DEFAULT 'pending_check'
                 CHECK (state IN ('pending_check','finality_pending','confirmed',
                                  'failed_on_chain','orphaned','resubmitted','resolved'))
check_attempts   integer NOT NULL DEFAULT 0
last_rpc_check_at timestamptz
confirmed_ledger bigint
rpc_result_xdr   text
rpc_error_detail text
finality_deadline_at timestamptz NOT NULL DEFAULT NOW() + INTERVAL '5 minutes'
resubmit_approved_by varchar(56)
resubmitted_at   timestamptz
resubmit_tx_hash varchar(64)
resolution_note  text
resolved_by      varchar(56)
resolved_at      timestamptz
created_at       timestamptz NOT NULL DEFAULT NOW()
updated_at       timestamptz NOT NULL DEFAULT NOW()
```

### New columns on `transaction_submissions`

| Column | Type | Purpose |
|---|---|---|
| `reconciliation_state` | `varchar(24)` | Denormalized state for fast scans without a join |
| `first_checked_at` | `timestamptz` | When the reconciler first checked this submission |
| `last_checked_at` | `timestamptz` | When the reconciler last checked this submission |

Migration: `backend/migrations/1809000000000_orphaned-tx-reconciliation.js`

Rollback: `npm run migrate:down` removes the new table and drops the three columns.

---

## API reference

### `GET /api/v1/transactions/:txHash/reconciliation`

Returns the reconciliation record for a submitted transaction.

**Auth:** JWT (original submitter) or `admin:reconciliation` API key.

**Response 200:**
```json
{
  "success": true,
  "data": {
    "submission": {
      "id": 42,
      "txHash": "aaa...aaa",
      "status": "orphaned",
      "submittedAt": "2026-11-19T10:00:00Z",
      "transactionType": "loan",
      "reconciliationState": "orphaned"
    },
    "reconciliation": {
      "id": 7,
      "txHash": "aaa...aaa",
      "state": "orphaned",
      "checkAttempts": 4,
      "finalityDeadlineAt": "2026-11-19T10:05:00Z",
      ...
    }
  }
}
```

Returns `reconciliation: null` when the submission exists but has not yet been classified as an orphan candidate.

**Response 404:** Transaction not found.

---

### `POST /api/v1/transactions/:txHash/resubmit`

Approves resubmission of an orphaned transaction. Only permitted when `state = orphaned`.

**Auth:** JWT (original submitter) or `admin:reconciliation` API key.

**Body:**
```json
{ "newTxHash": "bbb...bbb" }
```

**Response 200:** Updated reconciliation record with `state = resubmitted`.

**Response 409:** Resubmission blocked. The response body includes the current state and a human-readable reason:
- `state = finality_pending`: the finality window has not yet elapsed
- `state = confirmed`: the transaction was found on-chain
- `state = failed_on_chain`: the transaction failed on-chain (fix and resubmit as a new intent)
- `state = resubmitted`: already resubmitted (idempotent — returns 200)

---

### `GET /api/v1/admin/transactions/reconciliation`

Lists all reconciliation records. Supports filtering by state and cursor pagination.

**Auth:** `admin:reconciliation` API key.

**Query params:**
- `state` — filter by state (optional)
- `limit` — max 200, default 50
- `cursor` — cursor-based pagination (id of last row from previous page)

---

### `POST /api/v1/admin/transactions/reconciliation/:id/resolve`

Manually resolves a reconciliation record (operator decision). Requires a minimum 10-character resolution note.

**Auth:** `admin:reconciliation` API key.

**Body:**
```json
{
  "resolvedBy": "GADMIN...",
  "resolutionNote": "Confirmed as duplicate submission from a network partition event on 2026-11-19"
}
```

**Response 200:** Resolved reconciliation record.

---

## Configuration

| Environment variable | Default | Description |
|---|---|---|
| `ORPHANED_TX_RECONCILE_INTERVAL_MS` | `60000` | Scheduler interval in ms |
| `ORPHANED_TX_DETECTION_THRESHOLD_MS` | `60000` | Minimum submission age before orphan detection |
| `ORPHANED_TX_FINALITY_WINDOW_MS` | `300000` | Finality window in ms (minimum 30 s) |
| `ORPHANED_TX_BATCH_SIZE` | `50` | Max rows processed per scheduler tick |

---

## Scheduler lifecycle

The reconciler runs as an in-process background scheduler, registered alongside the existing cross-contract reconciler and score reconciliation service.

**Start:** called in `src/index.ts` after the HTTP server binds
