# Orphaned Transaction Reconciliation

> **Issue #858** — Durable reconciliation for orphaned transaction submissions.
> **Issue #962** — Traceable reconciliation report across journal and chain events.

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
