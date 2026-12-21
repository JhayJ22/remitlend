# Architecture

## Transactional Outbox for Domain-Event Delivery

Domain mutations that must emit events persist an outbox record in the **same database transaction** as the mutation. The mutation and the outbox insert therefore commit or roll back together; no event is announced for state that later rolls back, and no committed state is left without a durable event record.

### Record shape

Each outbox record carries:

- `event_id` — a stable, unique identifier generated at insert time. It is reused across every delivery attempt so consumers can deduplicate safely.
- `event_type` — the domain event name.
- `payload` — the serialized event body, with sensitive fields excluded or redacted before persistence.
- `payload_version` — the schema version of the payload, recorded alongside the event so consumers can evolve independently.
- `status` — `pending`, `delivered`, or `dead_letter`.
- `attempts` — delivery attempt count.
- `created_at`, `delivered_at`, `last_error` — operational metadata.

### Dispatch

A background dispatcher polls pending records and delivers them asynchronously through the existing event/webhook paths. It reuses the existing retry policy, webhook signature scheme, and dead-letter conventions rather than introducing a parallel delivery system.

Delivery is **at-least-once**: a crash after commit but before publish, or a duplicate dispatch, results in a redelivery with the same `event_id`. Consumers must treat `event_id` as an idempotency key.

### Failure handling

- Transient provider failures are retried with the existing backoff policy up to the configured retry limit.
- Once the retry limit is reached, the record transitions to the terminal `dead_letter` state and is surfaced to operators.
- Delivered and dead-lettered records are retained according to the configured retention window, then pruned.

### Operator visibility and recovery

Operators can inspect pending, dead-lettered, and recently delivered outbox records, including attempt counts and last errors. Recovery steps:

1. **Crash after commit / before publish** — the record remains `pending`; the dispatcher picks it up on restart and delivers it with the original `event_id`.
2. **Duplicate delivery** — consumers deduplicate on `event_id`.
3. **Transient provider failure** — retried automatically until the retry limit.
4. **Permanent provider failure** — record moves to `dead_letter`; operators inspect `last_error`, fix the downstream issue, and requeue the record for redelivery with the same `event_id`.
5. **Database rollback** — the outbox insert rolls back with the mutation, so no event is dispatched.

### Metrics

Operational metrics to monitor:

- Outbox backlog size (pending records) and age of oldest pending record.
- Delivery attempt rate, success rate, and retry rate.
- Dead-letter count and rate.
- Dispatcher lag and last successful dispatch timestamp.
## Borrowers: Hardship Request Workflow (#675)

### Purpose
Allow a borrower to request hardship assistance, attach a reason and supporting information, track review states, and communicate clearly that a request does **not** modify contractual obligations until it is approved.

### Supported states
Hardship requests move through an explicit, auditable state machine:

## Consistency boundaries for financial read projections

Financial data flows through several layers: on-chain contract state, backend
records, indexer projections, caches, and analytical models. Each critical
entity has exactly one system of record; every other representation is a
derived projection with an explicit owner, consistency model, freshness
contract, rebuild path, and mutation boundary. New features must read from the
authoritative source or from a projection whose freshness contract is surfaced
to the caller.

### Entity ownership map

| Entity / field | System of record | Derived projections (owner) | Consistency model | Freshness contract | Rebuild path | Mutation boundary |
| --- | --- | --- | --- | --- | --- | --- |
| Loan state (`status`, `principal`, `outstanding`, `dueDate`) | On-chain loan contract | Backend loan record (backend API); indexer `loans` table (indexer); analytical loan model (analytics) | Eventually consistent | API exposes `finality` (`pending`/`finalized`) and `asOf` block/timestamp; UI shows stale/finality badge when not finalized | Replay contract events from genesis/last checkpoint into indexer table, then reconcile against contract reads | Only contract entry points mutate loan state; backend/indexer/analytics are read-only mirrors |
| Balances (`available`, `pending`, `currency`) | On-chain ledger / backend ledger record (authoritative per account type) | Indexer `balances` table (indexer); cached balance snapshot (frontend cache); analytical balance model (analytics) | Eventually consistent | API exposes `asOf` and `finality`; cached values carry explicit stale warning in UI | Recompute from ledger entries / replay indexer events; reconcile against authoritative ledger read | Mutations only via ledger/transfer endpoints with idempotency keys; projections never write back |
| Remittance evidence (`reference`, `amount`, `status`, `evidenceRef`) | Backend remittance record (backend API) | Indexer `remittances` table (indexer); analytical remittance model (analytics) | Read-your-writes for the submitting client; eventually consistent for other readers | API exposes `status` and `updatedAt`; UI surfaces pending/final status and stale warning for cached evidence | Rebuild indexer projection from backend remittance events; reconcile counts/amounts against backend records | Only remittance submission/confirmation endpoints mutate evidence; projections are append-only mirrors |
| Lender positions (`supplied`, `borrowed`, `accruedInterest`) | On-chain position contract | Indexer `lender_positions` table (indexer); analytical position model (analytics) | Eventually consistent | API exposes `asOf` block and `finality`; UI shows finality boundary for non-finalized positions | Replay position events into indexer table; reconcile against contract position reads | Only contract entry points mutate positions; projections never mutate source-of-truth records |

### Rules

- **Single authority per field.** Every listed field identifies one system of
  record and any derived projections. No projection may be treated as
authoritative for a field it mirrors.
- **Freshness and finality exposure.** APIs and UI expose the required
  freshness or finality boundary (`asOf`, `finality`, `updatedAt`) for
  eventually consistent values. Consumers must not present eventually
  consistent values as final without that boundary.
- **Rebuild isolation and reconciliation.** Projection rebuilds are read-only
  with respect to source-of-truth records: they may replace projection rows but
  must never mutate authoritative records. Every rebuild has a reconciliation
  path that compares projection output against the system of record and reports
  divergence.
- **Ownership and divergence tests for new read models.** Any new read model
  must declare an owner and include a test that exercises source/projection
  divergence (e.g. projection lagging or disagreeing with the authority) to
  ensure the freshness boundary is surfaced.
- **Keeping this map current.** This map is reviewed against current API
  routes, indexer tables, and contract entry points, and is updated whenever
  ownership or projection boundaries change.

## Compatibility and migration
| State | Meaning | Allowed transitions |
| --- | --- | --- |
| `draft` | Borrower is composing the request; not yet submitted. | `submitted`, `cancelled` |
| `submitted` | Borrower has submitted the request for review. | `under_review`, `cancelled` |
| `under_review` | Reviewer is evaluating the request. | `approved`, `rejected`, `cancelled` |
| `approved` | Request approved; linked loan state may be updated. | `closed` |
| `rejected` | Request denied; no loan state change. | `closed` |
| `cancelled` | Borrower withdrew the request before a decision. | `closed` |
| `closed` | Terminal state; no further transitions. | — |

Invalid or stale transitions (e.g. acting on a request already in a terminal state, or a reviewer acting on a request that is not `under_review`) are rejected with a conflict error and produce **no** partial financial or loan-state side effects.

### Input constraints
- `reason`: required, non-empty, bounded length (e.g. 1–2000 chars).
- `supporting_information`: optional attachments/metadata; validated for type and size before persistence.
- Financial amounts (if any) are represented in **exact integer minor units**; no floating point.
- Requests are scoped to a single loan and borrower; mismatched loan/borrower references are rejected.

### Authorization and consent
- Only the owning borrower may create, submit, or cancel their own hardship request.
- Only authorized reviewers may move a request to `under_review`, `approved`, or `rejected`.
- Submitting a request records explicit borrower consent/acknowledgement that the request does not alter contractual obligations until approved.
- Access-control failures return authorization errors without mutating state.

### Failure behavior and idempotency
- All state transitions are validated against the current persisted state; stale actions are rejected.
- Transitions are idempotent on retry where a client supplies an idempotency key; duplicate submissions do not create duplicate requests or side effects.
- Dependency failures (e.g. persistence or downstream loan-state update) roll back atomically so no partial financial side effects occur.

### Consistency and compatibility
- API, event, persistence, and UI representations share the same state enum and field names.
- The loan state is only updated on the `approved` transition; until then the UI and API explicitly state that contractual obligations are unchanged.
- Any stored schema additions (new hardship request records/fields) are additive and backward compatible; existing loan records are unaffected until approval. Migration implications are documented alongside the schema change.

### Testing
Focused automated coverage includes:
- Successful end-to-end path (`draft` → `submitted` → `under_review` → `approved`).
- Boundary cases (empty/oversized reason, invalid attachments, mismatched loan/borrower).
- Retry/idempotency (duplicate submit with same idempotency key).
- Access-control (non-owner borrower, unauthorized reviewer).
- Dependency-failure (persistence/downstream failure rolls back with no partial side effects).

---

## Interest Rate Snapshot Semantics (#741)

### Problem

Before this change, `loan_manager` read the pool's current interest rate at **repayment time**, not at origination. A governance rate change could therefore retroactively increase what a borrower owed on a loan that had already been approved and disbursed — a protocol-integrity violation that created unpredictable costs for borrowers.

### Design: rate frozen at approval

The `Loan` struct (storage schema v3) carries a `fixed_rate_bps: u32` field that is set exactly once: inside `approve_loan`, immediately before the loan's status is changed to `Approved`.

```
request_loan  →  Loan { fixed_rate_bps: 0,  interest_rate_bps: <computed> }
approve_loan  →  Loan { fixed_rate_bps: <computed>, interest_rate_bps: <same> }
```

`accrue_interest` uses `fixed_rate_bps` when it is non-zero (all loans approved after the upgrade), and falls back to `interest_rate_bps` for legacy loans whose `fixed_rate_bps` was set to `0` by the lazy migration.

### Non-retroactivity guarantee

A subsequent `propose_risk_change` / `execute_risk_change` on `InterestRateBps` (or a rate-oracle update) changes the **global configuration** only. Any loan with `fixed_rate_bps > 0` continues to accrue at its frozen rate for its entire lifetime. Only loans **requested after** the new rate takes effect see the updated value.

```
t=0  rate = 12%,  loan A approved  → fixed_rate_bps = 1200
t=1  governance changes rate to 20%
t=2  loan B approved               → fixed_rate_bps = 2000
     loan A still accrues at 1200  (non-retroactive)
     loan B accrues at 2000
```

### Storage migration

The lazy migration helper (`migration.rs`) handles three storage layouts:

| Schema | Struct | Key fields added | Migration path |
|--------|--------|-----------------|----------------|
| v1 | `LoanV1` | — (baseline) | v1 → v2 → v3 |
| v2 | `LoanV2` | `extension_count`, `term_ledgers` | v2 → v3 |
| v3 | `Loan`   | `fixed_rate_bps` | current |

v2 loans migrate to v3 with `fixed_rate_bps = 0`. Their `accrue_interest` falls back to `interest_rate_bps` (the same value already on the struct), so accrual semantics are **unchanged** for pre-upgrade loans. No re-approval or manual intervention is required.

### Backend amortization previews

`loanAmortizationService.ts` exposes `resolveEffectiveRateBps(loan)` which returns `fixedRateBps` when non-zero, otherwise `interestRateBps`. All amortization schedule previews must call this helper rather than querying the live pool configuration, so the preview matches the on-chain accrual.

### Timelock unchanged

The existing `propose_risk_change` / `execute_risk_change` timelock (≈ 1 day) on `loan_manager` still governs when a rate change takes effect for **new** originations. The snapshot mechanism enforces non-retroactivity for existing loans independently of the timelock.

### Testing

- `test_rate_change_does_not_affect_existing_loans` (loan_manager/src/test.rs): integration test verifying that interest accrued after a governance rate change equals what the frozen rate predicts, not the new rate.
- `test_fixed_rate_bps_set_at_approval_and_persists_through_repayment`: verifies `fixed_rate_bps == 0` before approval and equals `interest_rate_bps` after.
- Existing migration test extended to assert `fixed_rate_bps == 0` for v1-originated loans.

---

## Pool Utilization Ceiling (#740)

### Problem

The lending pool had no on-chain enforcement of a maximum utilization ratio. A loan approval could deploy 100% of deposited liquidity, leaving lenders unable to withdraw until repayments arrived — with no prior warning.

### Design: configurable ceiling at 90% BPS default

`lending_pool` stores `DataKey::MaxUtilizationBps(token)` (default 9 000 = 90%). Before every loan disbursement, `loan_manager::approve_loan` calls `pool.is_utilization_ok(token, loan_amount)` — a cross-contract bool check that returns `false` when the new loan would push

```
(total_outstanding + loan_amount) * 10_000 / total_deposits > max_utilization_bps
```

If the check fails, `approve_loan` returns `LoanError::UtilizationExceeded` with no state change.

### Changing the ceiling

`set_max_utilization_bps` requires admin auth and accepts values in `1..=10_000`. Values above 10 000 (100%) are rejected. Changes intended for production should go through the `propose_risk_change` / `execute_risk_change` timelock in `loan_manager` before the setter is called.

### Observability

`get_utilization(token) -> u32` returns the current utilization in BPS. The backend `GET /api/v1/pool/stats` response includes `utilizationBps: number`. The lender dashboard renders a visual progress bar (`UtilizationBar`) with an accessible `aria-label` and turns red above 90%.

### Fuzz invariant

The fuzz target (`fuzz/fuzz_targets/lending_pool_fuzz.rs`) asserts `INV-RT-4`: after every operation, `get_utilization(token) <= 9_000` (the default ceiling). In fuzz scenarios there are no active loans, so utilization is always 0; the invariant is included as a structural safety net for future fuzz extensions.

---

## Per-Route Request Deadlines (#743)

See `backend/docs/DEPLOYMENT.md` for the full operator reference. The key design points:

- A single global timeout is replaced by an ordered table in `src/middleware/deadlineConfig.ts` mapping `(pathPrefix, method) → deadlineMs`.
- Fast reads (GET) get 5 s; heavy admin ops get up to 120 s; the global `REQUEST_DEADLINE_MS` env var is the fallback for unmatched routes.
- A test asserts that every route family in `app.ts` has an explicit entry, preventing silent gaps when new routes are added.
- A labeled Prometheus histogram `http_request_deadline_ms{route_family, method}` records the applied deadline for SLA alerting.

---

## Privacy-Preserving Financial Journey Funnel (#738)

`frontend/src/telemetry/financialJourneyTelemetry.ts` instruments the deposit, withdraw, borrow, and repay funnels without handling PII.

**Privacy guarantees:**

| Concern | Mechanism |
|---------|-----------|
| Consent | Nothing buffered or sent until `setConsent(true)`; buffer cleared on revocation |
| Wallet addresses | Session boundary uses `crypto.randomUUID()` nonce, never any user identifier |
| Exact amounts | `classifyAmountTier()` buckets into `<100 / 100–999 / 1k–9999 / 10k+` |
| Free-text | `sanitizeFunnelProperties()` allow-list drops all keys not in `{amountTier, errorCategory, stepIndex, isRetry}` |
| Cross-session linkage | Nonce discarded on `endSession()` and on consent revocation |

Events are delivered via the existing `UserJourneyTelemetry` transport, so no new backend surface is required. The backend receives only structured `JourneyEvent` objects with allow-listed property types.

**Retention:** funnel events carry no user identifier. The backend analytics export service (`analyticsExportService.ts`) already applies daily pseudonymization to any subject references, so any funnel events that propagate to the reporting layer are covered by the existing redaction policy.
