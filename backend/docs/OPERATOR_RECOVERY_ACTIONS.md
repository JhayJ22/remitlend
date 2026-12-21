# Operator Recovery Actions

This runbook covers persisted background jobs, including financial jobs, and how to
inspect and re-drive jobs that were quarantined because their payload schema
version is unsupported by the running worker.

## Job envelope contract

Every persisted job record must contain:

- `type` — stable job type identifier (for example `payout.settle`).
- `schemaVersion` — integer payload schema version written by the producer.
- `jobId` — stable, unique job identifier used for idempotency and replay.
- `payload` — the job-specific payload, validated by a decoder at the job boundary.

Producers write the highest schema version they support. Consumers accept every
schema version inside the documented overlap window and either process it,
safely migrate it to the current shape, or quarantine it. Consumers must never
silently discard or reinterpret a payload they do not understand.

## Compatibility and overlap window

- Schema changes are additive within a major version: new optional fields may be
  added, existing fields must not change meaning or type.
- Breaking changes require a new `schemaVersion` and a migration path.
- During rolling deploys and rollbacks, producers and consumers must overlap for
  at least one full deploy cycle: the new consumer must read the previous
  version, and the previous consumer must still read payloads written by the new
  producer (or those payloads must be quarantined, never misread).
- Unsupported versions are quarantined with an actionable diagnostic that names
  the job type, `jobId`, observed `schemaVersion`, and the supported range.

## Financial jobs

Financial jobs (payments, payouts, refunds, ledger writes) must remain
idempotent keyed by `jobId`. Their terminal state must be observable:

- `succeeded` — processed exactly once.
- `failed_terminal` — retries exhausted or non-retryable error; requires operator
  action.
- `quarantined` — unsupported schema version or undecodable payload.

Replay of a financial job must reuse the same `jobId` so downstream idempotency
keys prevent double posting.

## Inspecting quarantined jobs

1. List quarantined jobs and their diagnostics:
   - Filter by `state = quarantined` and inspect `type`, `jobId`,
     `schemaVersion`, and the decoder diagnostic.
2. Confirm the running worker version supports the job's `schemaVersion`.
   - If not, deploy a worker that supports it, or roll forward the producer.
3. For malformed payloads, capture the raw payload and diagnostic before any
   manual correction. Do not edit payloads in place without recording the
   original.

## Re-driving quarantined jobs

1. Fix the root cause (deploy compatible worker, correct producer, or apply the
   documented migration).
2. Re-drive the job using the same `jobId` so idempotency is preserved.
3. Verify the job transitions out of `quarantined` to `succeeded` or
   `failed_terminal`.
4. For financial jobs, reconcile against the ledger to confirm no duplicate
   posting occurred.

## Crash recovery

Jobs interrupted by a worker crash must be retried with the same `jobId`.
Idempotent consumers must treat a repeated `jobId` as a no-op if the effect was
already applied. Operators should verify that no job remains stuck in an
in-progress state after a crash before re-driving.
> Issue #866 — Signed operator actions for financial recovery tooling

## Overview

The operator recovery action system provides a narrow, auditable interface for
performing reconciliation and retry commands. It enforces:

- **Scoped operator identity** — the operator must hold a valid JWT (`admin`
  role) *and* a scoped API key with the `admin:recovery` scope.
- **Reason code** — a bounded enum prevents free-form abuse and allows
  dashboard/alerting filters without parsing prose.
- **Approval reference** — every action must carry an external reference (e.g.
  Jira ticket, incident ID, or a `privileged_action_requests.id`) linking it to
  an out-of-band authorisation.
- **Idempotency key** — the global `Idempotency-Key` header enforcement is
  preserved; the key is also stored in the immutable record so the HTTP request
  and the outcome row are unambiguously correlated.
- **Operator signature** — HMAC-SHA256 keyed with the operator's
  `admin:recovery` API key secret over
  `${operator_id}|${action_type}|${idempotency_key}|${canonical_payload}`.
  The service re-derives and verifies this before any database write.
- **Immutable outcome record** — `operator_recovery_actions` rows are
  append-only: a Postgres trigger blocks DELETE and blocks mutation of identity
  / payload / signature columns. Only the status-machine columns (`status`,
  `outcome_ref`, `outcome_error`, `executed_at`) may change.

Arbitrary balance edits are explicitly prohibited. The `rejectBalanceEdits`
guard is applied by every executor before touching any external system. Any
payload that contains a key matching `balance`, `amount`, `principal`,
`collateral`, `adjust_outstanding`, `set_balance`, or `override_amount` is
rejected with 400 before the action transitions to `executing`.

---

## Dependency-Specific Degraded Modes

> Issue #989 — Capability matrix for critical dependency outages

A generic "unhealthy" state does not tell operators which capabilities remain
safe. The matrix below defines, per critical dependency, what reads are
allowed, what writes are blocked, the retry policy, and the signal that
indicates recovery. Liveness and readiness are kept distinct: a process is
**live** as long as its event loop responds, even when an optional dependency
is unavailable. Readiness reflects whether the process can serve authoritative
state.

### Capability Matrix

| Dependency | Allowed reads | Blocked writes | Retry policy | Recovery signal |
|---|---|---|---|---|
| **RPC** (chain node) | Cached/checkpointed chain state, tagged with source checkpoint and age | All on-chain mutations (`loan_state_replay`, `loan_event_retry`, `cross_contract_reconcile`) fail closed | Exponential backoff with jitter, capped at 30s; circuit opens after 5 consecutive failures | RPC health probe succeeds and indexer backlog converges to zero |
| **Database** (Postgres) | None — authoritative state unavailable; any cached response is tagged stale | All recovery actions and financial mutations fail closed (503) | Immediate fail; no retry loop inside request path | Connection pool healthy and pending migration/backlog checks pass |
| **Redis** (cache/queue) | Authoritative DB reads only; cached reads tagged with checkpoint + age | Queue-backed writes fail closed; idempotency cache bypassed to DB unique constraint | Short retry (3 attempts, 250ms) then degrade to DB path | Redis ping succeeds and queue backlog drains below threshold |
| **Provider** (external oracle/price) | Last known good snapshot tagged with source checkpoint and age; never silently treated as fresh | Provider-dependent mutations fail closed | Exponential backoff capped at 60s; stale threshold triggers degraded state | Provider health check passes and fresh snapshot age within tolerance |

### Health and Readiness Semantics

- **Liveness** (`/health/live`): returns `200` while the process event loop is
  responsive. An unavailable optional dependency (Redis, provider) must **not**
  mark the process dead.
- **Readiness** (`/health/ready`): returns `503` when an authoritative
  dependency (database, RPC) is unavailable, or when a required backlog has not
  converged. Optional dependency degradation is reported in the body as
  `degraded` without failing readiness unless the capability is required for the
  current request class.

### Stale Data and Fail-Closed Mutations

- Any response served from cache or a last-known-good snapshot must include the
  source checkpoint and age (e.g. `source_checkpoint`, `age_seconds`). Stale
  financial state is never presented as fresh.
- Mutations that depend on authoritative state fail closed with `503` when that
  state is unavailable. There is no silent fallback to stale financial state.

### Recovery Convergence

A dependency returns to `normal` only after **both** conditions hold:

1. The dependency health probe passes, and
2. Any associated backlog (indexer lag, queue depth, reconciliation
   discrepancies) has converged below its threshold.

Until both pass, the system remains in `degraded` and continues to tag stale
reads and reject unsafe mutations.

### Operator Response

1. Identify the failing dependency from the readiness body (`degraded` list).
2. Confirm liveness is still `200`; do not restart the process for an optional
   dependency outage.
3. For RPC/provider outages, wait for the recovery signal (probe + backlog
   convergence) before issuing recovery actions.
4. For database outages, treat all mutations as blocked; do not attempt
   recovery actions until the pool is healthy.
5. Use the signed recovery actions below only after the dependency reports
   healthy and backlog has converged.

---

## Supported Action Types

| `action_type` | Description |
|---|---|
| `reconciliation_retry` | Bumps observation metadata on an open reconciliation discrepancy without resolving it. |
| `reconciliation_resolve` | Marks a discrepancy as resolved with a reason and evidence. Wraps `resolveDiscrepancy`. |
| `cross_contract_reconcile` | Marks a half-applied `cross_contract_reconciliation` row as reconciled after operator on-chain verification. |
| `loan_state_replay` | Appends an `OperatorReplayRequested` event to the loan state log to trigger indexer re-processing. |
| `loan_event_retry` | Appends a `LoanEventRetry` event to the loan state log for a specific missed on-chain event. |

---

## Supported Reason Codes

`indexer_lag` · `contract_event_missed` · `db_write_failure` ·
`duplicate_event` · `stale_snapshot` · `manual_reconciliation` ·
`operator_requested`

---

## State Machine

```
pending ──execute()──► executing ──(success)──► completed
                                └──(failure)──► failed
pending ──reject()───► rejected
```

A `completed` or `failed` action cannot be re-executed. A new action with a
fresh idempotency key must be submitted.

---

## Payment Returns and Disputes (Issue #961)

A settled payment can later be returned, rejected, or disputed. The original
payment status and its journal postings are **never overwritten or deleted**;
instead, exceptions are modelled as explicit states plus append-only
compensating financial entries linked to the original payment.

### Exception states

```
settled ──provider_notice──► return_pending ──post_compensation──► returned
settled ──provider_notice──► dispute_open ──operator_decision──► dispute_resolved
return_pending / dispute_open ──conflicting_notice──► review_required
review_required ──operator_decision──► returned | dispute_resolved | rejected
```

- `return_pending` / `dispute_open` — an exception has been recorded from a
  provider or chain notice; balances are unchanged until compensation posts.
- `returned` / `dispute_resolved` — a compensating posting has been applied
  against the original journal batch.
- `review_required` — conflicting or out-of-order notices were received; the
  exception is frozen and **no balances are mutated** until an operator
  resolves it.
- `rejected` — the notice was determined to be invalid; no compensation posts.

### Evidence model

Each return/dispute record stores, and keeps distinct:

| Field | Meaning |
|---|---|
| `source` | Where the notice originated (`provider`, `chain`, `operator`). |
| `evidence_reference` | Provider notice ID, chain tx hash, or ticket reference. |
| `reason_code` | Bounded enum describing the exception cause. |
| `actor` | Operator or system identity that recorded the transition. |
| `created_at` / `updated_at` | Timestamps for every transition. |

Provider evidence, chain evidence, and operator decisions are stored as
separate fields so they can be compared rather than merged.

### Compensating postings

- Every compensating posting references the **original journal batch** it
  reverses.
- The reversible amount is tracked per original batch; a posting **cannot
  exceed the remaining reversible amount** (partial returns are supported and
  accumulate until the batch is fully reversed).
- Postings are append-only; the original batch rows are left intact so
  balances remain explainable.

### Idempotency and conflicts

- Duplicate provider notices (same `source` + `evidence_reference`) are
  **idempotent**: the existing exception record is returned and no new posting
  is created.
- Conflicting notices (e.g. a return after a dispute, or mismatched amounts)
  move the exception to `review_required` and **do not mutate balances**.
- Out-of-order notices are held in `review_required` until an operator
  decision reconciles them.

### Operator actions

| Action | Effect |
|---|---|
| `payment_exception_review` | Inspect the exception, its evidence, and remaining reversible amount. |
| `payment_exception_resolve` | Record an operator decision (`returned`, `dispute_resolved`, or `rejected`) with reason code and approval reference. |
| `payment_exception_compensate` | Post a compensating entry against the original journal batch, bounded by the remaining reversible amount. |

Unauthorised resolution attempts (missing `admin:recovery` scope, invalid
signature, or missing approval reference) are rejected before any write. If the
journal write fails, the compensating posting is rolled back and the exception
remains in its prior state so recovery can be retried safely.

### Views

Borrower and lender views report three distinct figures per payment:

- **original** — the settled amount from the original journal batch.
- **reversed** — the sum of compensating postings applied so far.
- **unresolved** — amounts tied to exceptions still in `return_pending`,
  `dispute_open`, or `review_required`.
## Read-Only Preview (Issue #985)

Before executing a recovery action, operators can request a **read-only
preview** that resolves the current operation state, the proposed action, the
affected identifiers, and the preconditions that must hold for execution.

### Guarantees

- **No writes.** The preview endpoint performs no database writes, no state
  transitions, and no external side effects. It is safe to call repeatedly.
- **Estimates are labelled.** Any value that is computed rather than read from
  authoritative state (e.g. projected row counts, expected event counts) is
  explicitly marked as an estimate in the response.
- **External dependencies are labelled.** Any precondition that depends on an
  external system (indexer, RPC node, on-chain state) is listed under
  `external_dependencies` with its current observed status. A dependency that
  cannot be reached is reported as `unknown`, never as `ok`.
- **No existence probing.** Unauthorized callers receive the same `403`/`404`
  response regardless of whether the target record exists. Preview responses
  minimize sensitive fields (no raw payloads, secrets, or PII beyond the
  identifiers required to confirm the target).
- **Not an authorization bypass.** A successful preview does not grant
  permission to execute. Execution still requires the full JWT + scoped API
  key + operator signature + approval reference controls described above.
- **Not a state guarantee.** Mutable state may change between preview and
  execution. The preview is advisory only.

### Preview Version Binding

Each preview response includes a short-lived `preview_version` (opaque token,
TTL configurable, default 5 minutes) bound to:

- the resolved operation state (record id, status, `payload_hash`),
- the proposed action type and affected identifiers,
- the preconditions evaluated at preview time.

Execution requests must include the `preview_version` they were based on. The
executor rejects a stale or mismatched preview (state changed, TTL expired, or
`payload_hash` differs) with `409 Conflict` and a machine-readable
`preview_stale` reason. On acceptance, execution **re-computes all
authorization and state checks atomically** inside the same transaction that
claims the `pending → executing` transition; the preview is never trusted as
authorization.

### Preview & Execution Audit

Preview and execution are audited **separately** so that intent and effect can
be correlated without conflating them:

| Action | When |
|---|---|
| `OPERATOR_RECOVERY_PREVIEWED` | On `POST /recovery-actions/:id/preview` (read-only) |
| `OPERATOR_RECOVERY_EXECUTING` | Immediately before executor runs |
| `OPERATOR_RECOVERY_COMPLETED` | On success |
| `OPERATOR_RECOVERY_FAILED` | On executor error |

Both preview and execution audit entries record the **actor**, the **reason**
(reason code + note), and a **correlation ID** so a preview can be linked to
the execution it informed. Preview audit entries are written even though the
preview itself performs no state writes to the recovery record.

---

## Dependency-Specific SLOs and Error Budgets (Issue #988)

An overall API availability target hides whether failures originate in
PostgreSQL, Redis, Stellar RPC, or an external provider. The objectives below
are defined per dependency and per user-visible financial journey so that
breaches point at the responsible system. Thresholds are derived from measured
baselines and the existing capacity budgets (see `docs/CAPACITY_BUDGETS.md`),
not chosen arbitrarily; when a baseline is not yet measured the target is
marked `TBD (baseline pending)` and must not be enforced until measured.

### SLI / SLO Definitions

Each SLO names its **event source**, **denominator**, **window**, **owner**,
and **excluded maintenance conditions**.

| SLO | Journey / dependency | SLI (good events / denominator) | Event source | Window | Owner | Excluded maintenance |
|---|---|---|---|---|---|---|
| `slo.read.loan_state.availability` | Critical read: loan state fetch | successful `GET /loans/:id` (2xx, non-stale) / all requests | API access logs + `http_request_duration_seconds` | 30d rolling | `@backend-oncall` | Planned deploys, DB failover windows |
| `slo.read.loan_state.latency` | Critical read latency | requests under p95 budget / all requests | `http_request_duration_seconds` histogram | 30d rolling | `@backend-oncall` | Planned deploys |
| `slo.mutation.loan_disbursement.correctness` | Mutation: disbursement finality | disbursements reaching on-chain finality without manual reconciliation / all disbursement attempts | `loan_events` + `cross_contract_reconciliation` | 30d rolling | `@payments-oncall` | Chain halt / RPC provider outage declared incident |
| `slo.mutation.repayment.finality` | Mutation: repayment finality | repayments confirmed on-chain and indexed / all repayment attempts | `loan_events` + indexer checkpoints | 30d rolling | `@payments-oncall` | Chain halt / RPC provider outage declared incident |
| `slo.dep.postgres.availability` | Dependency: PostgreSQL | successful queries / all queries | `pg_stat_database` + app DB client metrics | 30d rolling | `@platform-oncall` | Planned failover, maintenance window |
| `slo.dep.redis.availability` | Dependency: Redis | successful commands / all commands | Redis client metrics | 30d rolling | `@platform-oncall` | Planned cache flush / maintenance window |
| `slo.dep.stellar_rpc.availability` | Dependency: Stellar RPC | successful RPC calls / all RPC calls | RPC client metrics | 30d rolling | `@platform-oncall` | Provider-declared maintenance |
| `slo.dep.external_provider.availability` | Dependency: external provider | successful provider calls / all provider calls | provider client metrics | 30d rolling | `@integrations-oncall` | Provider-declared maintenance |

Latency budgets for the read journeys are taken from the measured p95
baseline recorded in the capacity budget; correctness/finality budgets are
taken from the reconciliation discrepancy rate observed over the baseline
window. Any SLO whose baseline is not yet measured is listed as
`TBD (baseline pending)` and is excluded from alerting until a baseline is
recorded.

### Error Budgets: User-Visible Failure vs Recoverable Internal Retry

Error budgets distinguish **user-visible failure** from **recoverable internal
retry**. A request that fails internally but succeeds on a bounded retry is
**not** counted against the user-visible error budget; it is counted against
the dependency's internal retry budget instead.

- **User-visible failure** — the caller observed an error or a stale/incorrect
  result after all bounded retries were exhausted. Counted against the
  journey's error budget.
- **Recoverable internal retry** — an internal attempt failed but a bounded
  retry succeeded within the retry budget. Counted against the dependency's
  retry budget, not the user-visible budget.
- **Bounded retry behavior** — retries are capped (max attempts and max
  elapsed time) and use jittered backoff. A retry must never repeat a
  financial mutation; mutations are idempotent by `Idempotency-Key` and are
  never auto-retried past the first attempt without operator action.

### Alerts and Escalation

Alerts fire on error-budget burn rate and include actionable dependency
context (which dependency, which journey, current burn rate, and the
responsible owner). Escalation ownership follows the `Owner` column above;
unowned or `TBD` SLOs do not page.

### Breach Review and No Automated Financial Mutation

An SLO breach opens a documented change/reliability review (linked from the
incident) covering the breached SLO, the dependency context, and the
remediation. **No automated action may repeat a financial mutation** —
automated remediation is limited to read-only checks, cache refreshes, and
operator-notification; any mutation retry requires a signed operator recovery
action as described above.

### Verification

Metric queries are validated against synthetic success/failure data, and at
least one dependency outage (e.g. Redis or Stellar RPC) is exercised in the
fault-injection suite to confirm the dependency-specific SLO and alert fire
with the correct owner context.

---

## API Endpoints

All endpoints require `Authorization: Bearer <jwt>` (admin role) **and**
`X-API-Key: <admin:recovery key secret>`.

| Method | Path | Description |
|---|---|---|
| `GET` | `/admin/recovery-actions/meta` | Enumeration of supported action types and reason codes. |
| `GET` | `/admin/recovery-actions` | List actions (filterable by operator_id, action_type, status, approval_reference; keyset pagination via `cursor`). |
| `POST` | `/admin/recovery-actions` | Submit a new signed recovery action (returns `201`). |
| `GET` | `/admin/recovery-actions/:id` | Fetch a single record. |
| `POST` | `/admin/recovery-actions/:id/preview` | Read-only preview of the resolved state, proposed action, affected identifiers, and preconditions. Returns a short-lived `preview_version`. |
| `POST` | `/admin/recovery-actions/:id/execute` | Execute a pending action exactly once. Requires a current `preview_version`. |
| `POST` | `/admin/recovery-actions/:id/reject` | Cancel a pending action. |

### POST /admin/recovery-actions

Required headers:
- `Authorization: Bearer <jwt>`
- `X-API-Key: <admin:recovery key secret>`
- `Idempotency-Key: <client-unique UUID or opaque string>`

Required body:

```json
{
  "action_type": "reconciliation_retry",
  "reason_code": "indexer_lag",
  "approval_reference": "JIRA-1234",
  "operator_signature": "<64-char lowercase hex HMAC-SHA256>",
  "payload": { "discrepancy_id": 42 },
  "reason_note": "Indexer caught up after 5-minute lag; re-checking discrepancy."
}
```

### Computing `operator_signature`

```
message = `${operator_id}|${action_type}|${idempotency_key}|${canonical_payload}`
signature = HMAC-SHA256(message, admin_recovery_key_secret)
```

Where `canonical_payload` is the deterministic JSON representation of the
`payload` object: keys sorted recursively, no extra whitespace.

Example (Node.js):

```ts
import crypto from 'node:crypto';

const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
};

const message = `${operatorId}|${actionType}|${idempotencyKey}|${canonical(payload)}`;
const signature = crypto.createHmac('sha256', recoveryKeySecret).update(message).digest('hex');
```

---

## Configuration

Add an `admin:recovery:<secret>` entry to `INTERNAL_API_KEY`:

```
INTERNAL_API_KEY=admin:reconciliation:<secret1>,admin:recovery:<secret2>
```

Multiple keys are supported (comma-separated). Verification passes when any
configured `admin:recovery:` key validates the HMAC.

---

## Schema

Table: `operator_recovery_actions`

| Column | Type | Notes |
|---|---|---|
| `id` | serial PK | — |
| `operator_id` | varchar(255) | Wallet public key (G…) |
| `action_type` | varchar(64) | Constrained by CHECK |
| `reason_code` | varchar(64) | Constrained by CHECK |
| `approval_reference` | varchar(255) | External reference, min 3 chars |
| `idempotency_key` | varchar(255) UNIQUE | Client-supplied |
| `operator_signature` | varchar(64) | HMAC-SHA256 hex |
| `payload` | jsonb | Schema-validated per action_type |
| `payload_hash` | varchar(64) | SHA-256 of action_type + canonical payload |
| `status` | varchar(16) | `pending/executing/completed/failed/rejected` |
| `outcome_ref` | varchar(255) | Populated on success |
| `outcome_error` | text | Populated on failure (max 500 chars) |
| `executed_at` | timestamp | — |
| `reason_note` | text | Free-text, min 10 chars |
| `created_at` | timestamp | Immutable |

**Postgres trigger** `operator_recovery_actions_guard`:
- Blocks all DELETEs.
- Blocks UPDATE of identity/payload/signature columns.
- Permits UPDATE of `status`, `outcome_ref`, `outcome_error`, `executed_at`.

---

## Audit Trail

Every state transition appends a row to `audit_logs`:

| Action | When |
|---|---|
| `OPERATOR_RECOVERY_CREATED` | On `POST /recovery-actions` |
| `OPERATOR_RECOVERY_EXECUTING` | Immediately before executor runs |
| `OPERATOR_RECOVERY_COMPLETED` | On success |
| `OPERATOR_RECOVERY_FAILED` | On executor error |
| `OPERATOR_RECOVERY_REJECTED` | On `POST /recovery-actions/:id/reject` |

The `auditLog` middleware also records a generic entry for every write to these
endpoints (actor, method+path, sanitized body, IP, HTTP status).

---

## Security Invariants

1. The `operator_signature` is verified before any database write in
   `createRecoveryAction`. A missing or wrong key returns 401.
2. `rejectBalanceEdits` runs inside every executor. A balance-edit payload
   causes the action to transition to `failed` with a clear `outcome_error`.
3. The `strictRateLimiter` (10 req / 45 min per IP) is applied to all write
   endpoints.
4. The idempotency layer caches 2xx/4xx responses for 24 hours. A second
   request with the same `Idempotency-Key` returns the cached response without
   re-executing the action. The `idempotency_key` UNIQUE constraint on the table
   provides a database-level second line of defence.
5. The claim transition (`pending → executing`) is a single conditional UPDATE.
   Concurrent or replayed executions cannot bo
   Concurrent or replayed executions cannot both claim the same action.
  if (Array
