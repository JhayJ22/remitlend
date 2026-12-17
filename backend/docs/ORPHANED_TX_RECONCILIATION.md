# Orphaned Transaction Reconciliation

> **Issue #858** — Durable reconciliation for orphaned transaction submissions.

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

---

## Payment returns and disputes (compensating entries)

> **Issue #961** — A settled payment can later be returned, rejected, or disputed. The original payment status and its journal postings are **never overwritten or deleted**; instead, exceptions are recorded as append-only compensating financial entries linked to the original payment. This preserves the evidence needed to explain balances and to safely retry recovery.

### Exception states

```
payment (settled)
      │
      ▼ (provider notice or operator action)
  exception_recorded ──► review_required   (conflicting evidence; balances untouched)
      │                        │
      ▼ (operator decision)    ▼ (operator decision)
  reversed (full)          reversed (full)
  partially_reversed       partially_reversed
      │
      ▼
  resolved
```

- `exception_recorded` — a return/rejection/dispute notice was accepted and a compensating entry was posted (or queued).
- `review_required` — a notice conflicts with previously recorded evidence (e.g. different amount, different reason code, or a dispute after a full reversal). **No balance mutation occurs in this state.**
- `partially_reversed` / `reversed` — compensating postings have been applied up to the remaining reversible amount.
- `resolved` — an operator has closed the exception (terminal).

### Evidence model

Each exception record stores, distinctly:

| Field | Meaning |
|---|---|
| `source` | Where the notice came from (`provider`, `chain`, `operator`) |
| `evidence_ref` | Provider notice id / chain tx hash / operator ticket reference |
| `reason_code` | Normalized reason code (e.g. `RETURN_INSUFFICIENT_FUNDS`, `DISPUTE_UNAUTHORIZED`) |
| `actor` | Who recorded it (provider id, system, or operator identity) |
| `recorded_at` / `updated_at` | Timestamps |

Provider evidence, chain evidence, and operator decisions are kept as separate records — an operator decision never rewrites provider evidence.

### Compensating postings

- Every compensating posting references the **original journal batch** (`original_journal_batch_id`).
- The sum of compensating postings for a batch **cannot exceed its remaining reversible amount**; attempts beyond that are rejected.
- Postings are append-only: the original batch and its lines are immutable.
- If the journal write fails, the exception record and its posting are rolled back together (single transaction) so no partial compensation is left behind.

### Idempotency and conflicts

- Duplicate provider notices (same `source` + `evidence_ref`) are **idempotent** — the existing record is returned and no new posting is created.
- Conflicting notices (same payment, different amount/reason, or out-of-order notices) move the exception to `review_required` and **do not mutate balances**.
- Out-of-order notices are accepted as evidence but never applied until the conflict is resolved by an operator.

### Views

Borrower and lender views report three distinct amounts per payment:

- **original** — the settled amount of the original payment
- **reversed** — the sum of applied compensating postings
- **unresolved** — amounts tied to exceptions in `exception_recorded` / `review_required` that have not yet been applied

### Operator actions

| Action | Effect |
|---|---|
| `POST /api/v1/admin/payments/:id/exceptions/:exceptionId/resolve` | Records an operator decision (requires a note); applies or rejects the compensating posting |
| `POST /api/v1/admin/payments/:id/exceptions/:exceptionId/reverse` | Applies a partial or full compensating posting up to the remaining reversible amount |
| `GET /api/v1/admin/payments/:id/exceptions` | Lists exception records with evidence and posting status |

Unauthorized resolution attempts (missing `admin:payments` scope or actor mismatch) are rejected with 403 and leave state unchanged.
