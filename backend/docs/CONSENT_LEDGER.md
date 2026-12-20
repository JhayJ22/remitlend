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

File: `backend/migrations/1810000000000_consent-ledger.js`

```bash
npm run db:migrate
```

The migration is fully reversible via `down` (drops table, trigger, function, view).

---

## Testing

### Backend

```bash
cd backend
npm test -- --testPathPattern=consentLedgerService
```

Covers: grant happy path, idempotency (dup key), all validation guards, revoke happy path,
revoke-404, revoke-409, listConsentHistory filters, getEffectiveConsents, isConsentGranted
version comparison, downstream-job enforcement contract.

### Frontend

```bash
cd frontend
npm test -- --testPathPattern=PrivacySection
```

Covers: render four purpose rows, Consented/Not-consented badges, grant/revoke
mutation payloads, success/error toasts, history accordion, empty history state.

---

## Schema / migration compatibility

No existing tables are modified. The `consent_ledger` table and `consent_effective` view
are purely additive. No OpenAPI changes are required beyond the new routes (the Swagger
JSDoc in `userRoutes.ts` documents them). No frontend build changes.
