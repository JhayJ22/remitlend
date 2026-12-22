# RemitLend Domain and State-Machine Reference

Canonical reference for every stateful domain object in RemitLend: the states it
can be in, how it moves between them, who is allowed to move it, what happens
when a transition fails, and which layer is authoritative for the status a user
sees.

This document is the single place to look when a status looks wrong. Each
section names the code that owns the truth so it can be re-verified, and
`backend/src/__tests__/domainStateMachineDocs.test.ts` fails the build if the
states documented here drift from the contract enum, the database check
constraints, or the referenced files.

- [Layer model](#layer-model)
- [Loan lifecycle](#loan-lifecycle)
- [Transaction submission and chain confirmation](#transaction-submission-and-chain-confirmation)
- [Borrower payment timeline](#borrower-payment-timeline)
- [Remittance records](#remittance-records)
- [Notifications](#notifications)
- [Webhook delivery](#webhook-delivery)
- [Indexer and checkpoints](#indexer-and-checkpoints)
- [Emergency pause](#emergency-pause)
- [Cross-layer invariants](#cross-layer-invariants)
- [Failure, retry, and rollback matrix](#failure-retry-and-rollback-matrix)
- [Verification](#verification)

---

## Layer model

```
Soroban contracts        backend (indexer + API)              clients
─────────────────        ────────────────────────             ───────
LoanStatus (canonical) ─► indexed events ─► loan_history  ─►  LoanStatusBadge
                                            loan_events       (active/pending/
                                                               repaid/defaulted/
                                                               liquidated)
```

| Layer | Authority | Where |
| --- | --- | --- |
| On-chain loan state | **Canonical** for loan existence and lifecycle | `contracts/loan_manager/src/lib.rs` (`LoanStatus`) |
| Chain transaction outcome | **Canonical** for "did this transaction happen" | `backend/src/services/sorobanService.ts` (`submitSignedTx` → `pollTransaction`) |
| Indexed/derived state | Projection of chain state, never a substitute | `backend/src/services/eventIndexer.ts`, `loan_events`, `loan_history` |
| User-visible status | Derived from the projection; contract state always wins on conflict | `backend/src/controllers/*`, `frontend/src/app/components/ui/LoanStatusBadge.tsx` |

Rules that follow from the layer model:

1. **Chain state is authoritative.** Reconciliation
   (`scoreReconciliationService`, `crossContractReconciler`, `defaultChecker`)
   exists to pull projections back towards the chain — never the other way
   around.
2. **Derived state is never invented.** A status only reaches a client if an
   indexed event, a contract read, or a confirmed transaction produced it.
3. **Money is stored in stroops as integers** (`backend/src/money/decimal.ts`,
   `contracts/money/src/policy.rs`); no state above carries a floating-point
   amount.


---

## Loan lifecycle

**Source of truth:** `contracts/loan_manager/src/lib.rs` (`pub enum LoanStatus`).

| State | Terminal | Meaning |
| --- | --- | --- |
| `Pending` | no | Borrower requested funds; awaiting admin decision. |
| `Approved` | no | Funds disbursed from the lending pool; repayment outstanding. |
| `Repaid` | yes | Repayment(s) settled the loan in full. |
| `Defaulted` | yes | `check_defaults` fired after the due date. |
| `Liquidated` | yes | Collateral was seized to cover an unrecovered default. |
| `Cancelled` | yes | Withdrawn by the borrower before approval. |
| `Rejected` | yes | Declined by an admin with a reason. |

```mermaid
stateDiagram-v2
    [*] --> Pending: request_loan()
    Pending --> Approved: approve_loan()
    Pending --> Rejected: reject_loan()
    Pending --> Cancelled: cancel_loan()
    Approved --> Approved: repay() (partial)
    Approved --> Approved: deposit_collateral()
    Approved --> Approved: extend_loan()
    Approved --> Approved: refinance_loan()
    Approved --> Repaid: repay() (full amount)
    Approved --> Defaulted: check_default() after due date
    Approved --> Defaulted: check_defaults() after due date
    Approved --> Liquidated: liquidate()
    Repaid --> Repaid: release_collateral()
    Defaulted --> Defaulted: check_default() (idempotent)
    Repaid --> [*]
    Rejected --> [*]
    Cancelled --> [*]
    Liquidated --> [*]
```

The machine-readable form of these transitions lives in
`contracts/loan_manager/src/formal_verification.rs` (`LOAN_TRANSITIONS`).
`cargo test -p loan_manager formal_verification` fails if the table and this
diagram ever disagree, and the transition matrix test executes every
`(state, entry_point)` pair against the deployed contract logic.

### Transition contract

| Transition | Trigger | Authorization | On success | On failure |
| --- | --- | --- | --- | --- |
| `→ Pending` | `request_loan` | `borrower.require_auth()` | Loan persisted, `LoanRequested` emitted | Reverts: no partially created loan (single Soroban transaction) |
| `Pending → Approved` | `approve_loan` | `admin.require_auth()` | Tokens transferred pool → borrower, `LoanApproved` emitted | Reverts: stays `Pending`, no transfer |
| `Pending → Rejected` | `reject_loan` | `admin.require_auth()` | Reason stored, `LoanRejected` emitted | Reverts: stays `Pending` |
| `Pending → Cancelled` | `cancel_loan` | `borrower.require_auth()` | `LoanCancelled` emitted | Reverts: stays `Pending` |
| `Approved → Approved` | `repay` (partial) | `borrower.require_auth()` | Debt reduced, principal paid advances, `LoanRepaid` emitted | Reverts: no balance changes, stays `Approved` |
| `Approved → Approved` | `deposit_collateral` | `borrower` token auth via transfer | Collateral recorded on the loan and held by the manager | Reverts: stays `Approved`, no transfer |
| `Approved → Approved` | `extend_loan` | `borrower.require_auth()` | Due date extended, extension fee charged, `LoanExtended` emitted | Reverts: stays `Approved` |
| `Approved → Approved` | `refinance_loan` | borrower + `admin.require_auth()` | Principal/rate/term reset, outstanding adjusted, `LoanRefinanced` emitted | Reverts: stays `Approved` |
| `Approved → Repaid` | `repay` (full) | `borrower.require_auth()` | Cross-contract score update, collateral released, `LoanRepaid` emitted | Reverts: prior repayments preserved, stays `Approved` |
| `Approved → Defaulted` | `check_default` | `admin.require_auth()` after due date + default window | `LoanDefaulted` emitted, score penalty applied, collateral seized | Reverts: stays `Approved` until a successful call |
| `Approved → Defaulted` | `check_defaults` (batch) | `admin.require_auth()` after due date + default window | Defaults every eligible loan in the batch, `LoanDefaulted` emitted per loan | Skips ineligible loans (`Ok(0)`); stays `Approved` |
| `Approved → Liquidated` | `liquidate` | `liquidator.require_auth()` | Collateral seized, debt recovered, `LoanLiquidated` emitted | Reverts: stays `Approved` when collateral ratio is healthy |
| `Defaulted → Defaulted` | `check_default` (idempotent) | `admin.require_auth()` | No-op `Ok`, no side effects (keeper retries) | Returns `Ok` without changing state |
| `Repaid → Repaid` | `release_collateral` | permissionless | Residual collateral released to the borrower | `Ok` no-op when no collateral remains |

> Partial repayments leave the loan in `Approved`. Only a repayment that clears
> the outstanding balance — principal plus accrued interest — moves a loan to
> `Repaid`. The backend therefore never infers "repaid" from "a repayment
> happened"; it reads the resulting status.

### Projection into the backend and UI

| On-chain state | `loan_history.status` | `loan_events` / webhook event | UI badge |
| --- | --- | --- | --- |
| `Pending` | `PENDING` | `LoanRequested` | `pending` |
| `Approved` | `OPEN` | `LoanApproved` | `active` |
| `Repaid` | `REPAID` | `LoanRepaid` | `repaid` |
| `Defaulted` | `DEFAULTED` | `LoanDefaulted` | `defaulted` |
| `Liquidated` | `LIQUIDATED` | `CollateralLiquidated` | `liquidated` |
| `Cancelled` | `CANCELLED` | `LoanCancelled` | rendered raw |
| `Rejected` | `REJECTED` | `LoanRejected` | rendered raw |

Rule of thumb: if the UI shows `active`, the chain says `Approved`; if the chain
says `Repaid`, no client may keep showing `active`. The staleness window is
bounded by the indexer poll interval (`INDEXER_POLL_INTERVAL_MS`, default 30s),
which is why the submitting request additionally reports the transaction's own
confirmed status (next section) instead of waiting for the indexer.


---

## Transaction submission and chain confirmation

**Source of truth:** `backend/src/services/sorobanService.ts` (`submitSignedTx`),
Stellar RPC `sendTransaction` / `pollTransaction` result values.

| State | Terminal | Meaning | User-visible |
| --- | --- | --- | --- |
| `submitted` | no | `sendTransaction` accepted the envelope and returned a hash. | "Waiting for confirmation…" |
| `SUCCESS` | yes | Ledger included the transaction and it succeeded. | Success + tx hash |
| `FAILED` | yes | Ledger included the transaction and it failed on-chain. | Failure with tx hash |
| `NOT_FOUND` | yes (for this poll window) | No result within the polling window. | "Still pending" — re-query, never "failed" |
| `ERROR` / `TRY_AGAIN_LATER` | yes | Rejected at submission (bad sequence, fee, or congestion). | Error with the RPC status |

- **Authorization:** the transaction is signed by the wallet (or an admin keypair
  for admin flows) before it reaches the API; the API never signs for a user.
- **Retry:** `pollTransaction` polls up to 30 attempts at 1s intervals.
  `TRY_AGAIN_LATER` is returned to the caller as retryable; the client decides
  whether to resubmit with a fresh attempt.
- **Dependency failure (RPC down/timeout):** the original error is re-thrown to
  the caller after being counted as `status="error"` in
  `chain_confirmation_total` / `chain_confirmation_duration_seconds` with the
  trace id attached,

---

## Borrower payment timeline

**Source of truth:** the states above (loan lifecycle + transaction submission)
projected into the borrower-facing timeline. The timeline is a *read-only
reconciliation view*: it never originates a financial mutation.

A payment moves through four distinct, ordered stages. Each stage is kept
separate so a delay or failure is attributable to one layer:

| Timeline state | Meaning | Authoritative source | Event time |
## Issued credentials

**Source of truth:** `backend/src/services/apiKeyService.ts`,
`backend/migrations/1814000000000_credential-lifecycle.js`, and
`backend/migrations/1809000000000_api-keys.js`.

```
requested ──► approved ──► suspended ──► approved
                 │             │
                 ├──► rotated  └──► revoked
                 └──► revoked
```

| State | Meaning | Behaviour |
| --- | --- | --- |
| `requested` | Approval request with no secret material. | Cannot authenticate; expires if not approved before `expires_at`. |
| `approved` | Active least-privilege credential. | Accepted only for its configured audience; every authentication reads authoritative database state. |
| `suspended` | Temporarily disabled by the owner. | Rejected immediately; `approved` restores access after review. |
| `rotated` | Superseded during a bounded overlap window. | Accepted only until `overlap_until`, so replicas/workers converge before hard revocation. |
| `revoked` | Terminal revocation. | Rejected consistently by every replica; repeated revoke is idempotent. |

Each transition writes `credential_state_events` and an audit-log entry in the
same transaction as the `api_keys` update. Audience mismatches, expired
credentials, suspended credentials, and stale rotated credentials are rejected
with `401` before any route handler can produce a financial side effect.

---

## Indexer and checkpoints

**Source of truth:** `backend/src/services/eventIndexer.ts`,
`backend/src/services/ledgerCheckpoints.ts`, the `indexer_state` and
`ledger_checkpoints` tables.

| Object | States | Notes |
| --- | --- | --- |
| Indexer cursor (`indexer_state.last_ledger`) | monotonically increasing ledger number | Advances only after a chunk is stored; `GREATEST()` guards make rewinds impossible. |
| Indexed event | `stored` or `quarantined` | Events that fail validation/decoding are quarantined (`1778000000008_quarantine-events.js`) rather than dropped, and can be replayed. |
| Ledger checkpoint | `verified` or `suspect` (`1802000000000_create-ledger-checkpoints.js`) | `suspect` forces reconciliation against chain state before the cursor is trusted. |

Failure behaviour: a failed chunk leaves the cursor untouched, so the same range
is retried on the next pass (at-least-once); inserts are idempotent on event id,
so replays do not duplicate events.

---

## Emergency pause

**Source of truth:** `backend/src/middleware/pauseGuard.ts`,
`backend/migrations/1801000000000_create-pause-state-table.js`, and the global
`Paused` flag in the contracts.

```
unpaused ──► paused ──► unpaused
```

- While **paused**, every state-mutating API request is rejected before it can
  reach the chain; read paths keep working so users can see why.
- Entering or leaving the paused state is an admin action and is written to the
  audit log (`audit_logs`) with actor and reason.
- The chain flag is authoritative: if the API and the chain disagree (for
  example after a partial migration), the chain wins and the API state is
  reconciled from indexer events.

### Lending pool pause matrix

**Source of truth:** `contracts/lending_pool/src/lib.rs` (`PauseFlags`, the
`pause*`/`unpause*` admin functions, and the `is_*_paused` views).

The lending pool has a global `Paused` flag plus three per-operation bits. An
operation is blocked when either its bit or the global flag is set.

| Entry point | Global `Paused` | Deposits bit (1) | Withdrawals bit (2) | Yield bit (4) |
|---|---|---|---|---|
| `deposit` | blocked | blocked | allowed | allowed |
| `withdraw` | blocked | allowed | blocked | allowed |
| `distribute_yield` | blocked | allowed | allowed | blocked |
| `emergency_withdraw` | **not checked** | **not checked** | **not checked** | **not checked** |

- `emergency_withdraw` skips the pause checks and the withdrawal cooldown by
  design, so providers can always exit. It also ignores the global `Paused`
  flag.
- Views (`get_*`, `preview_*`, `is_*`) are never blocked.

**Admin controls** (all require admin auth):

- Global: `pause`, `unpause`.
- Per-operation: `pause_deposits_only`, `pause_withdrawals_only`,
  `pause_yield_only`, `unpause_deposits`, `unpause_withdrawals`,
  `unpause_yield`, `unpause_all`. Each changes only its own bit.
- Bulk: `set_pause_flags(pause_deposits, pause_withdrawals, pause_yield)`
  sets all three bits at once.

**Queryable state:** `is_paused` (global), `is_deposits_paused`,
`is_withdrawals_paused`, `is_yield_paused`, `is_any_paused`, and
`get_pause_flags_raw` (bit field: 1 = deposits, 2 = withdrawals, 4 = yield).

**Events:** `PoolPaused` / `PoolUnpaused` for the global flag, and
`PauseFlagsUpdated` (data: raw `u32` bit field) for every per-operation change.
The backend indexer maps only `PoolPaused` / `PoolUnpaused` to the API-wide
pause state, so a per-operation pause does not block API requests. The chain
rejects the blocked operation instead.

**Not yet cascaded:** the loan manager's `require_not_paused` checks only the
pool's global `is_paused()`, not the per-operation bits.

---

## Remittance records, notifications, and disputes

**Sources of truth:** `backend/migrations/1779000000009_create-remittances-table.js`,
`backend/migrations/1783000000013_notifications-add-status.js`, and
`backend/src/services/disputeStateMachine.ts`.

| Object | States | Notes |
| --- | --- | --- |
| Remittance (`remittances.status`) | `pending`, `processing`, `completed`, `failed` | `completed` and `failed` are terminal; each transition is written with an audit event. |
| Notification (`notifications.status`) | `unread`, `read`, `archived` | `archived` is terminal; marking as read is idempotent. |
| Dispute | `open`, `under_review`, `resolved`, `dismissed` | `under_review` is entered from `open`; `resolved` and `dismissed` are terminal and write an audit record. |

## Observability trace context

Trace context propagation points: the wallet client
`frontend/src/app/lib/traceContext.ts` sends W3C `traceparent`/`tracestate` headers;
the API middleware `backend/src/middleware/traceContext.ts` extracts or generates
them and records `trace_context_requests_total{source="invalid"}` for invalid
headers. Chain confirmation latency and outcomes are recorded with
`chain_confirmation_total` and `chain_confirmation_duration_seconds`.

## Cross-layer invariants

These hold at every point in time:

1. **No floating point in money paths.** Amounts are integer stroops end to end
   (`money-policy.json` → generated policy files → contracts and backend).
2. **Chain state wins.** Any projection that disagrees with a contract read is
   corrected towards the chain by a reconciler, never the reverse.
3. **Derived status never moves backwards** for a loan lifetime (`Repaid` never
   becomes `Approved`); corrections add new records instead of rewriting them.
4. **Every state change is attributable** — each transition writes an audit
   event or an indexed event carrying the actor, the loan/remittance id, and
   the trace id.
5. **Every resource is bounded.** Pagination, rate limits, `pollTransaction`
   attempts, and webhook attempt caps are fixed numbers, never unbounded loops.

---

## Failure, retry, and rollback matrix

| Failure | Detected by | Retry | Rollback / recovery |
| --- | --- | --- | --- |
| `wallet_submitted` | Wallet signed and handed the envelope to the API. | Client submission record | Submission timestamp |
| `pending_confirmation` | `sendTransaction` accepted the envelope; awaiting ledger inclusion. | `sorobanService.submitSignedTx` (`submitted`) | RPC acceptance time |
| `finalized` | Ledger included the transaction (`SUCCESS`/`FAILED`). | `pollTransaction` result + tx hash | Ledger close time |
| `posted` | Backend projection (`loan_history` / `loan_events`) reflects the finalized outcome. | `eventIndexer` / `loan_events` | Indexed event time |

```mermaid
stateDiagram-v2
    [*] --> wallet_submitted: wallet signs
    wallet_submitted --> pending_confirmation: sendTransaction accepted
    wallet_submitted --> submission_failed: RPC ERROR / TRY_AGAIN_LATER
    pending_confirmation --> finalized: SUCCESS / FAILED
    pending_confirmation --> pending_confirmation: NOT_FOUND (re-query)
    finalized --> posted: indexer projects event
    finalized --> awaiting_posting: indexer lag / backend outage
    awaiting_posting --> posted: indexer catches up
    pending_confirmation --> needs_reconciliation: conflicting evidence
    finalized --> needs_reconciliation: conflicting evidence
    posted --> needs_reconciliation: conflicting evidence
    submission_failed --> [*]
    posted --> [*]
```

### Allowed transitions

| From | To | Trigger |
| --- | --- | --- |
| `wallet_submitted` | `pending_confirmation` | `sendTransaction` accepted the envelope |
| `wallet_submitted` | `submission_failed` | RPC returned `ERROR` / `TRY_AGAIN_LATER` |
| `pending_confirmation` | `finalized` | `pollTransaction` returned `SUCCESS` or `FAILED` |
| `pending_confirmation` | `pending_confirmation` | `NOT_FOUND` within the poll window (re-query only) |
| `finalized` | `posted` | Indexed event observed for the tx hash |
| `finalized` | `awaiting_posting` | Indexer lag or backend outage after finality |
| `awaiting_posting` | `posted` | Indexer catches up |
| any non-terminal | `needs_reconciliation` | Conflicting or missing evidence |
| `needs_reconciliation` | prior state | Evidence re-read and reconciled (read-only) |

### Display rules

- Every transition renders an **event time** and a **source** (e.g. `wallet`,
  `stellar-rpc`, `indexer`, `backend-api`). A transition without a source is
  never shown as authoritative.
- `pending_confirmation` is **distinct** from `finalized` and `posted`. A
  transaction that is merely accepted by RPC is never displayed as finalized or
  posted.
- `finalized` is shown only with a tx hash from `pollTransaction`; `posted` is
  shown only when an indexed event references that same tx hash.
- Duplicate events for the same tx hash collapse to a single transition; the
  earliest authoritative event time wins.

### Conflicting or missing evidence

When the timeline cannot reconcile — e.g. a `posted` event with no matching
`finalized` tx, a `FAILED` tx that the projection shows as `posted`, or a
missing event time/source — the timeline enters `needs_reconciliation`:

- It is an **explicit, recoverable** state, not a silent success or failure.
- It surfaces a **support reference** (the loan id + tx hash, or the trace id
  from the failing dependency) so the borrower can quote it to support.
- Recovery is **read-only**: refreshing re-reads chain state, the transaction
  result, and indexed events. It never resubmits the payment.

### Refresh and retry

- Refresh/retry on the timeline is **read-only**. It re-queries the
  transaction result and indexed events and re-renders; it never calls
  `submitSignedTx` or any other financial mutation implicitly.
- Resubmitting a payment is always an explicit, separately-authorized user
  action with a fresh wallet signature.
- When a dependency (RPC, indexer, backend) is unavailable, the timeline keeps
  the last authoritative state and shows the dependency as unavailable rather
  than inventing a later state.

### Verification

The timeline must be covered for: delayed indexing (`finalized` →
`awaiting_posting` → `posted`), failed submission (`submission_failed`),
finality (`pending_confirmation` → `finalized`), backend outage
(`awaiting_posting`), duplicate events (collapsed), and regression against the
transitions documented above.
| Doc ↔ contract enum + DB constraints | `cd backend && npm test -- domainStateMachineDocs` | Every state in this document still exists in code (and the contract enum has no undocumented state) |
| Contract lifecycle | `cd contracts && cargo test -p loan_manager` | Transition rules, termination, and on-chain invariants |
| Transaction outcomes | `cd backend && npm test -- sorobanService` | Submission, confirmation, and dependency-failure paths |
| Indexer cursor safety | `cd backend && npm test -- eventIndexer` | Chunk retry, idempotency, quarantine |
| Trace context propagation | `cd backend && npm test -- traceContext` | Header parsing/echo, soft-fail on invalid input, span derivation |

Any change to a state above requires updating this document **and** the owning
code in the same pull request; the documentation test enforces it.

delivery never mutates `status`.

---

## Remittance Corridor, Canonical Proof, Freshness & Conflict Review States (#660, #661, #662, #664)

- **Corridor catalog (`corridor_catalog_entries.status`)**: `active` | `deprecated` | `retired`
  - **Provider availability (`provider_status`)**: `available` | `degraded` | `unavailable`
- **FX quotes (`fx_quotes.status`, #663)**:
  - `active` -> `authorized` | `expired` | `cancelled`
  - `authorized` -> `settled` (records `realized_rate_scaled`, `realized_payout_minor`, `rate_variance_bps`)
  - `settled`, `expired`, `cancelled` are terminal.
- **Corridor tariffs (`corridor_tariffs.status`, #667)**: `active` | `deprecated` | `retired`
- **Payout provider health (`corridor_payout_providers.health_status`, #665)**: `healthy` | `degraded` | `outage`
- **Payout attempts (`payout_attempts.state`, #665)**:
  - `pre_submission` -> `submitted` | `ambiguous_in_flight` | `failed_retryable` | `failed_terminal`
  - `submitted` -> `settled` | `ambiguous_in_flight` | `failed_terminal`
  - `ambiguous_in_flight` -> `settled` | `failed_retryable` | `failed_terminal`
  - `settled`, `failed_retryable`, `failed_terminal` are terminal per attempt (`failed_retryable` permits safe failover to a new attempt; `ambiguous_in_flight` and `settled` block failover).
- **Canonical proof verification (`canonical_proof_records.verification_status`)**: `verified` | `provisional` | `unverified` | `rejected` | `conflicted`
- **Evidence freshness (`freshness_status` / `freshness_outcome`)**:
  - `fresh` -> `accept`
  - `stale` -> `reject` | `downgrade_to_provisional` | `require_review` (per `source_type` policy)
  - `invalid_future_timestamp` -> `reject`
- **Proof conflict review queue (`proof_conflict_cases.status`)**:
  - `open` -> `in_review` | `escalated` | `resolved_accepted` | `resolved_rejected`
  - `in_review` -> `escalated` | `resolved_accepted` | `resolved_rejected`
  - `escalated` -> `in_review` | `resolved_accepted` | `resolved_rejected`
  - `resolved_accepted`, `resolved_rejected` are terminal (no further transitions permitted).
