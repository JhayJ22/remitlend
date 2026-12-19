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
