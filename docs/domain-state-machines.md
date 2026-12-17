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
    Approved --> Repaid: repay() (full amount)
    Approved --> Defaulted: check_defaults() after due date
    Defaulted --> Liquidated: liquidate()
    Repaid --> [*]
    Rejected --> [*]
    Cancelled --> [*]
    Liquidated --> [*]
```

### Transition contract

| Transition | Trigger | Authorization | On success | On failure |
| --- | --- | --- | --- | --- |
| `→ Pending` | `request_loan` | `borrower.require_auth()` | Loan persisted, `LoanRequested` emitted | Reverts: no partially created loan (single Soroban transaction) |
| `Pending → Approved` | `approve_loan` | `admin.require_auth()` | Tokens transferred pool → borrower, `LoanApproved` emitted | Reverts: stays `Pending`, no transfer |
| `Pending → Rejected` | `reject_loan` | `admin.require_auth()` | Reason stored, `LoanRejected` emitted | Reverts: stays `Pending` |
| `Pending → Cancelled` | `cancel_loan` | `borrower.require_auth()` | `LoanCancelled` emitted | Reverts: stays `Pending` |
| `Approved → Repaid` | `repay` (full) | `borrower.require_auth()` | Cross-contract score update, `LoanRepaid` emitted | Reverts: prior repayments preserved, stays `Approved` |
| `Approved → Defaulted` | `check_defaults` | permissionless after due date | `LoanDefaulted` emitted, score penalty applied | Reverts: stays `Approved` until a successful call. Idempotent: `check_default` on an already-`Defaulted` loan returns `Ok` with no side effects (keeper retries) |
| `Defaulted → Liquidated` | `liquidate` | `admin.require_auth()` | Collateral seized, `CollateralLiquidated` emitted | Reverts: stays `Defaulted` |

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
