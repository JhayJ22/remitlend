# Orphaned Transaction Reconciliation

> **Issue #858** — Durable reconciliation for orphaned transaction submissions.
> **Issue #962** — Traceable reconciliation report across journal and chain events.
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

## Reconciliation report (Issue #962)

Operators also need a deterministic, read-only way to compare financial journal postings against finalized chain events without editing either source to force agreement. The reconciliation report is a **read-only run** over a bounded network, contract, and ledger range.

### What every run captures

Each run persists an evidence record containing:

| Field | Description |
|---|---|
| `network` | Network identifier the run was scoped to |
| `contractIds` | Contract IDs included in the comparison |
| `ledgerRange` | Bounded `[startLedger, endLedger]` range |
| `decoderVersion` | Version of the event decoder used to interpret chain events |
| `startedAt` / `finishedAt` | Run start and end timestamps |
| `inputDigest` | Deterministic digest of the compared input rows (journal + chain events) |

### Findings

Findings are classified and always link back to the source records:

- **missing** — journal posting has no matching finalized chain event (or vice versa)
- **duplicate** — more than one chain event matches a single journal operation
- **mismatched-amount** — matched pair differs in amount or asset
- **delayed-finality** — event exists but finality was not yet reached at run time

Every finding references the **journal operation ID** and the **chain event ID** (when present) so operators can trace it back to both sources.

### Determinism

Rerunning the same inputs (same network, contracts, ledger range, decoder version, and unchanged source rows) yields the **same findings and the same `inputDigest`**. Findings are ordered deterministically so reports can be diffed across runs.

### No auto-correction

The report **never mutates balances or journal entries**. Authorized resolution of a finding is a separate, audited workflow; the report only records evidence.

### Bounded, resumable batches

Large ledger ranges are processed in bounded batches. Each batch records a checkpoint so an interrupted run can be resumed from the last completed batch without reprocessing earlier ranges. Incomplete checkpoints are surfaced as findings rather than silently skipped.

### Safe operator interpretation

- Treat the report as **evidence**, not as an instruction to edit balances.
- A `missing` or `mismatched-amount` finding indicates a discrepancy to investigate; confirm against the chain before taking any corrective action.
- `delayed-finality` findings are expected during normal finality windows and should be re-checked on a later run before escalation.
- `duplicate` findings may indicate a retried submission; cross-reference the orphaned transaction reconciliation state above.
- Compare `inputDigest` values between runs to confirm the same inputs were evaluated before diffing findings.
- Never resolve a finding by editing either source directly; use the separate audited resolution workflow.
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
## Month-end close and reconciliation reports (Issue #735)

### Purpose

Operators need a **reproducible, auditable period report** that freezes the reconciliation inputs at a checkpoint, explains every adjustment applied since the previous close, surfaces unresolved discrepancies, and produces byte-identical balances when regenerated from the same checkpoint. This report is the authoritative artifact for month-end close; it is derived from `transaction_submissions` and `orphaned_tx_reconciliation` and never mutates them.

### Supported report states

| State | Meaning | Allowed transitions |
|---|---|---|
| `draft` | Report generated for a period but not yet signed/frozen. Rerunnable; inputs are re-read. | → `signed` |
| `signed` | Report frozen at a checkpoint. Immutable; reruns from the same checkpoint must reproduce identical balances. | → `superseded` |
| `superseded` | A newer signed report replaced this one for the same period (e.g. after a late adjustment). | terminal |

Invalid transitions (e.g. `signed` → `draft`, or any write to a `superseded` report) are rejected with `409 REPORT_STATE_INVALID` and produce **no partial financial side effects** — the report row and its adjustment ledger are written in a single transaction.

### Input cutoff constraints

- A report is bound to a `period_start` / `period_end` (UTC, half-open `[start, end)`) and a `checkpoint_at` timestamp.
- `checkpoint_at` must be `<= NOW()` and `>= period_end`; a future or pre-period checkpoint is rejected with `422 CHECKPOINT_INVALID`.
- Only rows with `updated_at < checkpoint_at` are included. Rows mutated after the checkpoint are excluded and listed under `unresolved_discrepancies` so the operator can see the drift explicitly.
- Regenerating a `signed` report from the same `(period_start, period_end, checkpoint_at)` must yield identical `balances` and `adjustments`; any divergence is a hard failure (`500 REPORT_REPRODUCIBILITY_VIOLATION`) rather than a silent overwrite.

### Authorization and consent

- Generating, signing, and superseding reports requires the `admin:reconciliation` API key (same scope as the reconciliation admin endpoints).
- Reading a signed report requires either the `admin:reconciliation` key or a JWT belonging to the report's `generated_by` submitter.
- Signing records `signed_by` and a detached signature over the canonical report payload; the signature is verified on every read of a `signed` report.

### Failure behavior

- All report writes (report row, adjustment ledger, discrepancy snapshot) are atomic; a failure at any step rolls back the whole close.
- RPC or dependency failures during generation abort the close with `503 REPORT_DEPENDENCY_UNAVAILABLE`; no `draft` row is left behind.
- Retries are idempotent on `(period_start, period_end, checkpoint_at)`: re-issuing the same close returns the existing report instead of creating a duplicate.

### Exact integer amounts

All financial amounts in the report (`balances`, `adjustments`, `discrepancies`) are serialized as **exact integer minor units** (e.g. stroops/cents) with an explicit `currency` and `decimals` field. No floating-point values are permitted anywhere in the report payload or stored schema; the UI must render amounts from these integers and display the `decimals` assumption to the user.

### Report payload (canonical)

```json
{
  "reportId": "rpt_2026_11",
  "periodStart": "2026-11-01T00:00:00Z",
  "periodEnd": "2026-12-01T00:00:00Z",
  "checkpointAt": "2026-12-01T00:05:00Z",
  "state": "signed",
  "currency": "XLM",
  "decimals": 7,
  "balances": { "confirmed": 1234567890, "failedOnChain": 0, "orphaned": 4200 },
  "adjustments": [
    { "submissionId": 42, "from": "orphaned", "to": "confirmed", "amount": 4200, "reason": "late finality" }
  ],
  "unresolvedDiscrepancies": [
    { "submissionId": 57, "state": "finality_pending", "amount": 1000, "note": "finality window open at checkpoint" }
  ],
  "generatedBy": "GADMIN...",
  "signedBy": "GADMIN...",
  "signature": "base64..."
}
```

### API reference

#### `POST /api/v1/admin/reconciliation/reports`

Generates (or idempotently returns) a period report for `(periodStart, periodEnd, checkpointAt)`.

**Auth:** `admin:reconciliation` API key.

**Response 201:** New `draft` report. **Response 200:** Existing report for the same checkpoint (idempotent retry). **Response 422:** Invalid checkpoint or period. **Response 503:** Dependency unavailable (no partial write).

#### `POST /api/v1/admin/reconciliation/reports/:id/sign`

Freezes a `draft` report at its checkpoint and records the signature.

**Auth:** `admin:reconciliation` API key.

**Response 200:** Signed report. **Response 409:** `REPORT_STATE_INVALID` if not `draft`.

#### `GET /api/v1/admin/reconciliation/reports/:id`

Returns a report. For `signed` reports the signature is verified before returning; a verification failure returns `500 REPORT_SIGNATURE_INVALID`.

**Auth:** `admin:reconciliation` API key or the report's `generated_by` JWT.

#### `POST /api/v1/admin/reconciliation/reports/:id/supersede`

Marks a `signed` report as `superseded` when a newer close is signed for the same period.

**Auth:** `admin:reconciliation` API key.

**Response 200:** Superseded report. **Response 409:** `REPORT_STATE_INVALID` if not `signed`.

### Schema changes

New table `reconciliation_reports`:

```sql
id                bigserial PRIMARY KEY
report_key        varchar(64) NOT NULL UNIQUE   -- period_start|period_end|checkpoint_at
period_start      timestamptz NOT NULL
period_end        timestamptz NOT NULL
checkpoint_at     timestamptz NOT NULL
state             varchar(16) NOT NULL DEFAULT 'draft'
                  CHECK (state IN ('draft','signed','superseded'))
currency          varchar(16) NOT NULL
decimals          smallint NOT NULL
balances          jsonb NOT NULL               -- exact integer minor units
adjustments       jsonb NOT NULL DEFAULT '[]'
unresolved_discrepancies jsonb NOT NULL DEFAULT '[]'
generated_by      varchar(56) NOT NULL
signed_by         varchar(56)
signature         text
signed_at         timestamptz
superseded_by     bigint REFERENCES reconciliation_reports(id)
created_at        timestamptz NOT NULL DEFAULT NOW()
updated_at        timestamptz NOT NULL DEFAULT NOW()
```

**Compatibility / migration:** additive only — no existing table or column is altered. `report_key` uniqueness enforces idempotent retries. Rollback drops `reconciliation_reports`; signed reports are retained in backups for audit. Existing reconciliation endpoints and the `orphaned_tx_reconciliation` state machine are unchanged.

### UI assumptions

- The close screen shows the frozen `checkpointAt`, the `currency`/`decimals` used to render integer amounts, and a read-only badge for `signed`/`superseded` reports.
- Unresolved discrepancies are always visible above the balances so operators cannot sign a close without seeing open items.
- Rerun from the same checkpoint is offered as an explicit action; a mismatch surfaces the reproducibility violation instead of silently replacing the report.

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
| Reconciliation report is read-only | The report run never writes to journal or chain sources; resolution is a separate audited workflow |
| Reports never mutate source data | Report generation is read-only over `transaction_submissions` and `orphaned_tx_reconciliation`; writes are confined to `reconciliation_reports` |
| Signed reports are immutable | State guard rejects writes to `signed`/`superseded` reports with `409 REPORT_STATE_INVALID` |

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

---

## Ledger-checkpointed interest accrual (Issue #960)

Interest accrual is posted against **ledger checkpoints**, not wall-clock worker time, so restarts, delayed jobs, and retries cannot skip or double-accrue a period.

### Checkpoint table: `loan_accrual_checkpoints`

```sql
id                  bigserial PRIMARY KEY
loan_id             integer NOT NULL REFERENCES loans ON DELETE RESTRICT
policy_version      varchar(32) NOT NULL
last_ledger_sequence bigint NOT NULL
last_ledger_timestamp timestamptz NOT NULL
rate_bps            integer NOT NULL
schedule_version    integer NOT NULL
accrued_amount      numeric(38, 18) NOT NULL DEFAULT 0
created_at          timestamptz NOT NULL DEFAULT NOW()
updated_at          timestamptz NOT NULL DEFAULT NOW()
UNIQUE (loan_id, policy_version)
```

### Accrual postings: `loan_accrual_postings`

```sql
id                  bigserial PRIMARY KEY
loan_id             integer NOT NULL REFERENCES loans ON DELETE RESTRICT
policy_version      varchar(32) NOT NULL
from_ledger_sequence bigint NOT NULL
from_ledger_timestamp timestamptz NOT NULL
to_ledger_sequence  bigint NOT NULL
to_ledger_timestamp timestamptz NOT NULL
rate_bps            integer NOT NULL
schedule_version    integer NOT NULL
amount              numeric(38, 18) NOT NULL
rounding_policy     varchar(16) NOT NULL DEFAULT 'HALF_UP'
created_at          timestamptz NOT NULL DEFAULT NOW()
UNIQUE (loan_id, policy_version, from_ledger_sequence, to_ledger_sequence)
```

### Invariants

| Invariant | Enforcement |
|---|---|
| One checkpoint per loan + policy version | `UNIQUE (loan_id, policy_version)` |
| Retry creates no duplicate posting | `UNIQUE (loan_id, policy_version, from_ledger_sequence, to_ledger_sequence)` + `ON CONFLICT DO NOTHING` |
| Gaps are surfaced, never skipped | Accrual refuses to advance when `from_ledger_sequence != checkpoint.last_ledger_sequence`; gap is reported |
| Rate changes apply only at declared boundary | Rate is pinned per interval from the schedule version effective at `from_ledger_timestamp`; already-posted intervals are immutable |
| Exact money arithmetic | Integer/decimal-safe helpers with explicit `HALF_UP` rounding policy |
| Calculation separated from persistence | Pure accrual calculator produces intervals; a separate writer persists postings and advances the checkpoint atomically |

### Reconciliation query for detected gaps

```sql
SELECT c.loan_id,
       c.policy_version,
       c.last_ledger_sequence AS checkpoint_sequence,
       p.to_ledger_sequence   AS last_posted_sequence,
       p.to_ledger_sequence - c.last_ledger_sequence AS gap_ledgers
FROM loan_accrual_checkpoints c
LEFT JOIN LATERAL (
  SELECT to_ledger_sequence
  FROM loan_accrual_postings p
  WHERE p.loan_id = c.loan_id AND p.policy_version = c.policy_version
  ORDER BY to_ledger_sequence DESC
  LIMIT 1
) p ON TRUE
WHERE p.to_ledger_sequence IS DISTINCT FROM c.last_ledger_sequence;
```

Any row returned indicates a checkpoint that has not been advanced to the last posted interval (or a posting that exists beyond the checkpoint), which must be investigated before further accrual is allowed.

/* … truncated 2678 chars — edit only what you need near the top … */
