# Consent Ledger — User-Visible Consent for Sensitive Data Processing

> Issue #845 — security: define a user-visible consent ledger for sensitive data processing

## Overview

The consent ledger records every processing grant and revocation a user makes,
exposing a full history to both the user and internal auditors. It enforces
those decisions in downstream jobs — no background job may process a user's
sensitive data without an active, in-policy-version consent grant.

---

## Architecture

| Layer | Location | Responsibility |
|---|---|---|
| Database | `consent_ledger` table + `consent_effective` view | Append-only history; latest-status view |
| Service | `backend/src/services/consentLedgerService.ts` | Business logic, validation, audit writes |
| Controller | `backend/src/controllers/consentController.ts` | HTTP layer, extract JWT identity & IP |
| Routes | `backend/src/routes/userRoutes.ts` | Mount under `/user/consent/*` |
| Job enforcement | `backend/src/cron/scoreDecayJob.ts` | Calls `isConsentGranted` before each user |
| Frontend hooks | `frontend/src/app/hooks/useApi.ts` | `useConsentLedger`, `useGrantConsent`, `useRevokeConsent` |
| Frontend UI | `frontend/src/app/[locale]/settings/page.tsx` | Privacy & Data tab in Settings |

---

## Database schema

### `consent_ledger` (append-only)

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | `gen_random_uuid()` |
| `user_id` | varchar(255) | Stellar public key |
| `purpose` | varchar(64) | Bounded by CHECK constraint |
| `status` | varchar(16) | `granted` / `revoked` / `expired` |
| `policy_version` | varchar(16) | MAJOR.MINOR format, e.g. `"1.0"` |
| `data_categories` | jsonb | Array of category strings |
| `revocation_reason` | text | Null on grant rows |
| `idempotency_key` | varchar(255) UNIQUE | Client-supplied header |
| `ip_address` | varchar(64) | Captured at action time |
| `user_agent` | text | Captured at action time |
| `created_at` | timestamp NOT NULL | Immutable |

**Postgres trigger** `consent_ledger_guard`:
- Blocks all `UPDATE` and `DELETE`.
- Revocation = new row with `status='revoked'`, not an update to the grant row.

### `consent_effective` (view)

```sql
SELECT DISTINCT ON (user_id, purpose)
  id, user_id, purpose, status, policy_version, data_categories,
  created_at AS effective_since
FROM consent_ledger
ORDER BY user_id, purpose, created_at DESC;
```

Downstream jobs query this view, never the raw table, to get the current status.

---

## Supported purposes

| Purpose | Data categories | Background job |
|---|---|---|
| `credit_score_processing` | `wallet_address`, `loan_history`, `credit_score` | `scoreDecayJob` |
| `remittance_analytics` | `remittance_history`, `wallet_address` | (future) |
| `marketing_communications` | `contact_info` | notification service |
| `third_party_sharing` | `credit_score`, `loan_history`, `remittance_history` | (future) |
| `document_vault_sharing` | `supporting_documents` | document vault access grants |
| `affordability_preview` | `income_estimate`, `obligations_estimate` | affordability preview (non-binding) |

Adding a new purpose requires:
1. Extending the `CHECK` constraint in a new migration.
2. Adding the purpose to `CONSENT_PURPOSES` in `consentLedgerService.ts`.
3. Updating `PURPOSE_LABELS` in `settings/page.tsx`.

---

## API endpoints

All write endpoints require `Authorization: Bearer <jwt>` and `Idempotency-Key` header.

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/user/consent/meta` | Public | Supported purposes, data categories, policy version |
| `GET` | `/user/consent` | JWT | Effective consent for every purpose |
| `GET` | `/user/consent/history` | JWT | Paginated append-only history |
| `POST` | `/user/consent/grant` | JWT + rate-limit | Record a consent grant |
| `POST` | `/user/consent/revoke` | JWT + rate-limit | Record a consent revocation |

### POST /user/consent/grant

```json
{
  "purpose": "credit_score_processing",
  "policy_version": "1.0",
  "data_categories": ["credit_score", "wallet_address", "loan_history"]
}
```

Returns `201` with the created consent record.

### POST /user/consent/revoke

```json
{
  "purpose": "credit_score_processing",
  "revocation_reason": "No longer needed"
}
```

Returns `200` with the revocation record.
Returns `404` if no active grant exists for the purpose.
Returns `409` if the consent is already revoked.

---

## Idempotency

- Global `idempotencyMiddleware` caches all 2xx/4xx responses in Redis for 24 h.
- The `idempotency_key UNIQUE` constraint on `consent_ledger` provides a database-level
  second line of defence. A duplicate key returns the existing row rather than failing.

---

## Downstream-job enforcement

Every background job that processes user-sensitive data MUST call:

```typescript
import { isConsentGranted } from '../services/consentLedgerService.js';

const allowed = await isConsentGranted(userId, 'credit_score_processing');
if (!allowed) {
  // skip this user — do not process
  continue;
}
```

`isConsentGranted` checks the `consent_effective` view and also compares the
stored `policy_version` against the minimum required version. If the user's
consent was recorded against an older policy the function returns `false`,
requiring a fresh grant.

Currently wired: `scoreDecayJob` (credit score decay for all users).

---

## Policy version comparison

`isConsentGranted(userId, purpose, minimumPolicyVersion)` compares versions as
numeric `MAJOR.MINOR` tuples:

| Stored version | Minimum required | Result |
|---|---|---|
| `1.0` | `1.0` | ✅ granted |
| `2.1` | `1.0` | ✅ granted |
| `1.0` | `2.0` | ❌ stale — re-consent required |

---

## Audit trail

Every state transition writes two records:
1. A new row in `consent_ledger` (the durable source of truth).
2. A row in `audit_logs` (actor, `CONSENT_GRANTED` / `CONSENT_REVOKED`, target, detail JSON).

---

## Borrower document vault (issue #671)
## Recurring transfer instructions (Issue #670)

Recurring remittance instructions are consent-based: an instruction is a stored
*plan*, never an authorization to move funds. Every execution must be preceded by
a fresh, user-authorized transfer intent.

### States and transitions

| State | Meaning | Allowed transitions |
|---|---|---|
| `active` | Instruction is eligible to produce a due execution | `paused`, `revoked` |
| `paused` | Temporarily suspended; no executions due | `active`, `revoked` |
| `revoked` | Terminal; cannot be resumed or edited | — |

- `create` → `active` (requires an active `remittance_analytics`-style consent record
  for the instruction's beneficiary/amount scope, captured with `policy_version`).
- `edit` is only permitted in `active` or `paused`; editing a `revoked` instruction
  returns `409` and leaves no partial state.
- `pause` / `resume` are idempotent: pausing an already-paused instruction returns
  the current record without side effects; resuming a `revoked` instruction returns `409`.
- `revoke` is terminal and idempotent; revoking an already-revoked instruction
  returns the existing record.

### Input constraints

- `amount` is stored and validated as an **exact integer** in the asset's smallest
  unit (e.g. stroops for XLM). Floating-point or string decimals are rejected with `400`.
- `schedule` must be a valid cadence (`daily` / `weekly` / `monthly`) with an explicit
  `start_at` and optional `end_at`; `end_at` before `start_at` is rejected.
- `beneficiary` must be a valid Stellar public key and is immutable after creation
  (changing it requires revoke + create).
- `consent_record_id` must reference an active consent grant owned by the same user;
  a missing, revoked, or stale-policy consent is rejected with `403`/`409`.

### Fresh-intent requirement

A scheduled execution MUST NOT submit a transfer on its own. Before each due
execution the system requires a fresh user-authorized intent (signed/confirmed by
the user for that specific execution). If no fresh intent is present, the execution
is skipped and recorded as `skipped_no_intent` — no funds move and no partial
financial side effects occur.

### Failure behavior

- Invalid or stale actions (e.g. editing a revoked instruction, executing against a
  revoked consent, or a stale `policy_version`) are rejected atomically: the
  instruction state and any financial records are unchanged.
- All write endpoints require `Authorization: Bearer <jwt>` and `Idempotency-Key`;
  duplicate keys return the original result rather than double-executing.
- Access control: a user may only read/modify instructions and consent records they
  own; cross-user access returns `404`/`403` without leaking existence.

### Compatibility / migration

Recurring-instruction storage is additive (new table + consent linkage). No existing
`consent_ledger` rows are modified; existing grants remain valid. The `remittance_analytics`
purpose is reused for instruction consent, so no new purpose CHECK constraint is required.
## Decision replay snapshots (Issue #986)

Scoring decisions pin their replay to immutable source snapshots so a replay is
reproducible even after source features, verification statuses, or correction
records change. Each decision record identifies:

- `policy_version` / `model_version` used at decision time
- `input_snapshot_ids` — immutable references to the exact feature values and
  source versions consumed
- `source_timestamps` — when each source value was captured
- `correction_state` — whether the decision used original or corrected inputs

Replay mode is explicit:

| Mode | Behavior |
|---|---|
| `historical_as_decided` | Deterministically reproduces the original output from the pinned snapshots without querying mutable current values. |
| `recomputed_with_current_corrections` | Clearly labeled; reads current corrected data and never overwrites the original decision. |

### Retention and consent compliance

Snapshots are subject to the same data-purpose controls as the underlying data:

- Snapshot retention follows the retention window of the purpose that produced
  the decision (e.g. `credit_score_processing`).
- When a user revokes consent for a purpose, snapshots tied to that purpose are
  deleted or anonymized per the existing retention policy; historical replay of
  an unavailable snapshot fails explicitly rather than falling back to mutable
  current values.
- Consent/retention expiry is enforced before a snapshot is served to a replay.

---

## Migration

Borrowers own a document vault: they upload, classify, replace, and revoke access
to supporting documents. Sharing is purpose-specific and time-boxed, and every
grant/access event is auditable.

### Document states

| State | Meaning | Allowed transitions |
|---|---|---|
| `active` | Current version, visible to the borrower and to holders of a valid grant | `replaced`, `revoked` |
| `replaced` | Superseded by a newer version; retained for audit, never served | terminal |
| `revoked` | Borrower withdrew the document; never served | terminal |

Replacement creates a new version row and marks the prior row `replaced` in the same
transaction — no partial state is persisted if either write fails.

### Input constraints

- `classification` is a bounded enum (e.g. `identity`, `income`, `collateral`, `other`).
- Uploads are validated for MIME type and size before persistence; rejected uploads
  leave no document row and no stored blob.
- `purpose` must be a supported consent purpose (`document_vault_sharing`).
- Grant TTL is short-lived and bounded (e.g. ≤ 15 minutes); expired grants are never
  honoured and are reported as `expired` in history.

### Authorization & consent

- Only the owning borrower may upload, classify, replace, or revoke a document.
- Sharing a document requires an active `document_vault_sharing` consent grant
  (see the consent ledger above) plus an explicit, purpose-specific access grant.
- Access grants are scoped to a single document version and a single purpose; they
  cannot be widened or reused across purposes.
- Revoking a grant or the underlying consent takes effect immediately; in-flight
  reads that have not yet been served are rejected.

### Failure behavior

- Invalid classification, unsupported MIME type, oversized upload, or stale/expired
  grant → rejected with a 4xx and no partial writes.
- Replacing or revoking an already-terminal document → `409`.
- Accessing a document without a valid grant → `403`, recorded in access history.
- All state changes are idempotent via the `Idempotency-Key` header, matching the
  consent ledger contract.

### Auditable access history

Every lifecycle event is appended to an access-history table (upload, classify,
replace, revoke, grant, access, denied) with actor, document version, purpose,
and timestamp. History rows are append-only and never mutated.

---

## Cash-flow affordability preview (issue #673)

Before applying, a borrower can build a **non-binding** repayment-affordability
preview from self-entered income and obligations. The preview is an estimate only:
it never changes eligibility, credit scores, or any authoritative financial record,
and it never triggers credit-score processing.

No existing tables are modified. The `consent_ledger` table and `consent_effective` view
are purely additive. No OpenAPI changes are required beyond the new routes (the Swagger
JSDoc in `userRoutes.ts` documents them). No frontend build changes.

---

## Related: Journal Ledger (#957)

Consent records are not financial postings. The balanced, append-only journal
introduced for issue #957 is documented separately in `docs/DATABASE.md` and the
money/data-lineage documentation. This consent ledger remains the source of truth
for processing grants and revocations only; it does not carry balances, custody,
or transfer authority.
## Ledger reconciliation report (Issue #962)

Operators need a deterministic, read-only way to compare financial journal
postings against finalized chain events without mutating either source.

### Run evidence record

Every reconciliation run persists an immutable evidence record capturing:

| Field | Description |
|---|---|
| `run_id` | Unique identifier for the run |
| `network` | Bounded network identifier (e.g. `testnet`, `mainnet`) |
| `contract_ids` | Sorted list of contract IDs included in the run |
| `ledger_range` | `{ from, to }` inclusive ledger sequence bounds |
| `decoder_version` | Version of the event decoder used to normalize chain events |
| `started_at` / `ended_at` | Run timestamps (UTC) |
| `input_digest` | Deterministic SHA-256 digest over the canonicalized input rows |
| `status` | `running` / `completed` / `interrupted` / `failed` |

Rerunning the same inputs (same network, contracts, ledger range, decoder
version, and journal rows) MUST yield the same `input_digest` and the same
findings set.

### Findings

Each finding links back to both sides of the comparison:

- `journal_operation_id` — the journal posting operation ID (when present)
- `chain_event_id` — the chain event ID (when present)
- `kind` — one of:
  - `missing_event` — journal posting has no matching finalized chain event
  - `duplicate_event` — more than one chain event matches a single posting
  - `amount_mismatch` — matched pair differs in amount
  - `asset_mismatch` — matched pair differs in asset code/issuer
  - `delayed_finality` — event exists but is not yet finalized at run time

### Read-only guarantee

Reconciliation NEVER auto-corrects balances or edits journal/chain sources.
Authorized resolution is a separate, audited workflow that records an explicit
operator action and audit log entry.

### Bounded, resumable batches

Large ledger ranges are processed in bounded batches with persisted checkpoints.
An interrupted run resumes from the last committed checkpoint without
reprocessing completed batches; incomplete checkpoints are marked `interrupted`
and never reported as `completed`.

### Safe operator interpretation

- Treat findings as evidence, not instructions — do not manually edit balances.
- Confirm `status = completed` and matching `input_digest` before acting.
- `delayed_finality` findings may resolve on a later run once finality advances.
- Escalate `missing_event` / `duplicate_event` / `amount_mismatch` / `asset_mismatch`
  through the audited resolution workflow with the `run_id` and finding IDs attached.
### Preview states

| State | Meaning | Allowed transitions |
|---|---|---|
| `draft` | Inputs being entered; nothing persisted as an estimate | `estimated`, `discarded` |
| `estimated` | Deterministic estimate computed from user-entered inputs | `consented`, `discarded` |
| `consented` | Borrower explicitly consented to persist/share the estimate | terminal |
| `discarded` | Borrower abandoned the preview; no estimate retained | terminal |

State transitions are atomic: an invalid or stale transition is rejected with a 4xx
and leaves no partial estimate, consent, or audit side effects.

### Input constraints

- All monetary amounts are **exact integer minor units** (e.g. cents); no floats.
- `monthly_income` and each obligation amount must be non-negative integers within a
  bounded maximum; negative, fractional, or out-of-range values are rejected.
- Obligation entries are bounded in count and each carries a bounded category enum.
- Inputs are user-entered estimates and are labelled as such; they are never treated
  as verified facts.

### Estimates vs. verified facts

- The preview response explicitly tags every figure as `estimated` and echoes the
  user-entered assumptions used to derive it.
- Verified facts (e.g. verified income or credit data) are never merged into the
  preview without an explicit, separate consent grant.
- The preview is non-binding: it does not create a loan application, does not alter
  eligibility, and does not affect credit scores.

### Authorization & consent

- Only the authenticated borrower may create, update, or discard their own preview.
- Persisting or sharing an estimate beyond the session requires an active
  `affordability_preview` consent grant (see the consent ledger above).
- Without that consent the preview remains ephemeral and is not stored as a durable
  estimate; no eligibility or credit-score side effects occur.

### Failure behavior

- Invalid inputs (negative/fractional/out-of-range amounts, unknown category) → `400`
  with no partial writes.
- Stale or out-of-order state transition (e.g. consenting a `discarded` preview) →
  `409` with no partial writes.
- Missing or revoked `affordability_preview` consent when persistence is requested →
  `403`, recorded in the audit trail.
- All state-changing actions are idempotent via the `Idempotency-Key` header, matching
  the consent ledger contract; retries return the original result without duplicating
  estimates or audit rows.

### Compatibility & migration

- Adding the `affordability_preview` purpose extends the `consent_ledger` CHECK
  constraint in a new migration; existing rows are unaffected.
- The preview is additive and non-binding, so no existing eligibility, credit-score,
  or application schema changes are required.
