# Backend

## Bulk partner exports

Bulk partner exports are bounded and resumable. Each response returns at most `limit` records (default `100`, maximum `1000`) plus a `nextCursor` when more records remain.

### Ordering

Records are ordered deterministically by `(createdAt ASC, id ASC)` so that pages are stable across retries and concurrent writes. Clients must not re-sort or rely on any other ordering.

### Resume tokens

`nextCursor` is an opaque, signed token. Clients must treat it as opaque and pass it back verbatim as the `cursor` query parameter on the next request.

A cursor encodes and is bound to:

- the partner/account scope it was issued for,
- the export type,
- the active filter set,
- the last returned record position,
- an expiry timestamp.

Cursors are signed with the server's cursor signing key and expire after a bounded window (default 24 hours).

### Input constraints

- `limit`: integer, `1..1000`; values outside this range are rejected with `400`.
- `cursor`: optional; must be a valid, unexpired token issued for the same partner/account, export type, and filters.

### Authorization and consent

Export requests require an authenticated partner session with export consent granted for the requested export type. Cursors never widen access: a token issued for one partner/account cannot be replayed by another.

### Failure behavior

Invalid, tampered, expired, or cross-account/cross-filter cursors are rejected with `400` (or `403` for cross-account attempts) and return no records. Rejections are side-effect free: no partial export state is persisted and no financial amounts are emitted. Financial amounts in export payloads remain exact integer minor units.

### Compatibility and migration

Cursor tokens are opaque and versioned internally; the wire format is not a public contract. Existing clients that ignore `nextCursor` continue to receive the first bounded page. No stored schema changes are required; cursors are stateless and derived from the signing key and request scope.

### Validation

Automated coverage exercises the successful paginated path, limit boundaries, tampered/expired/cross-account cursors, retry/idempotency of repeated cursor use, and dependency failures during export assembly.

## Consent-based recurring transfer instructions

Recurring transfer instructions let a user define a standing instruction to send a fixed amount to a beneficiary on a schedule. Instructions are **never** executed automatically: each due occurrence requires a fresh, user-authorized transfer intent before any transfer is submitted.

### Supported states

- `active`: instruction is live and may produce due occurrences.
- `paused`: instruction is suspended; no occurrences are due while paused. May be resumed to `active`.
- `revoked`: terminal state; the instruction can no longer be edited, resumed, or executed.

Allowed transitions: `active -> paused`, `paused -> active`, `active -> revoked`, `paused -> revoked`. Any other transition (including edits or execution against `revoked`, or execution against `paused`) is rejected.

### Input constraints

- `amountMinor`: exact integer in minor units (e.g. cents); must be a positive integer. Floats and strings are rejected.
- `currency`: ISO-4217 code; must match the funding account currency.
- `beneficiaryId`: must reference an existing, verified beneficiary owned by the same user.
- `schedule`: explicit cadence (`daily`, `weekly`, `monthly`) with an anchor date; occurrences are computed deterministically from the anchor.
- `consent`: an explicit consent record (id, granted timestamp, scope) is required at creation and is stored with the instruction. Editing amount, beneficiary, or schedule requires a fresh consent record.

### Authorization and consent

- All lifecycle actions (create, edit, pause, resume, revoke) require an authenticated user session and ownership of the instruction.
- Submitting a transfer for a due occurrence requires a **fresh user-authorized intent** (a short-lived, single-use authorization bound to the instruction id, occurrence id, amount, currency, and beneficiary). A stored consent record alone never authorizes submission.
- Intents are single-use and expire; replayed, expired, or mismatched intents are rejected.

### Failure behavior

- Invalid or stale actions (bad state transition, stale/expired intent, mismatched amount or beneficiary, revoked instruction) are rejected atomically with **no partial financial side effects**: no transfer is created and no instruction state is mutated.
- Execution is idempotent per occurrence: retrying with the same occurrence id and a valid fresh intent does not create a duplicate transfer.
- Dependency failures (e.g. beneficiary lookup or ledger submission unavailable) fail fast and leave the instruction and occurrence state unchanged.

### Source-of-truth semantics

The database remains the source of truth for instruction state, consent records, and occurrence status. Financial amounts are stored and compared as exact integer minor units end to end (API, events, persistence, UI).

### Compatibility and migration

This capability is additive. New tables/fields for instructions, consent records, and occurrences are introduced; existing remittance and transfer records are unchanged. API and event payloads use the same state names and integer-unit amounts as persistence and UI. No breaking changes to existing endpoints; clients that do not use recurring instructions are unaffected.

### Validation

Automated coverage exercises the successful create/edit/pause/resume/revoke lifecycle, state-transition boundaries, integer-amount validation, consent and fresh-intent enforcement, stale/replayed intent rejection, idempotent retry per occurrence, access-control (cross-user) attempts, and dependency failures during submission.

## Sandbox fixtures (deterministic API integration tests)

Synthetic fixtures live under `backend/fixtures/sandbox/` and are intended for local and CI integration tests only. They contain **no production data** and load **without external services** (no network, chain, or third-party calls).

### Fixture files

| File | Contents |
| --- | --- |
| `identities.json` | Synthetic identities (stable `id`, `externalRef`, KYC/consent flags) |
| `loans.json` | Loan states with exact integer minor-unit amounts |
| `remittances.json` | Remittance evidence records linked to loans |
| `events.json` | Domain events with stable `eventId` and monotonic `sequence` |

### Stable IDs

All fixture records use fixed, human-readable IDs (e.g. `idn_sandbox_001`, `loan_sandbox_001`, `rem_sandbox_001`, `evt_sandbox_001`). IDs are stable across runs so tests can assert on them and re-load fixtures idempotently.

## Webhook consumer conformance kit

Partners can certify their webhook consumer against a self-contained, executable kit that never sends real financial events. The kit ships signed sample events, replay cases, retry scenarios, key-rotation overlap windows, and the expected acknowledgement for each case.

### Supported states

Each sample event carries an explicit delivery state the consumer must handle:

- `delivered`: first delivery; consumer must verify the signature and acknowledge with `2xx`.
- `replayed`: redelivery of an already-processed event id; consumer must acknowledge idempotently without re-applying side effects.
- `retry`: a delivery that previously failed; consumer must acknowledge once it succeeds and must not double-apply.
- `stale`: an event older than the consumer's accepted window; consumer must reject without partial financial side effects.

### Input constraints

- Sample events are signed with the kit's test signing key and include a `kid` header identifying the key.
- Event payloads use exact integer minor units for all financial amounts; consumers must not coerce to floating point.
- Replay and retry cases reuse the original event `id`; consumers must deduplicate on `id`.
- Key-rotation overlap cases include events signed with both the previous and current key so consumers can verify during the overlap window.

### Authorization and consent

Certification runs against the kit's sandbox endpoint only. Consumers must authenticate to the sandbox with a test credential and must never forward kit events to production endpoints. No real financial events, accounts, or consent records are created.
- **Identity**: `pending`, `verified`, `rejected`
- **Loan**: `draft`, `submitted`, `approved`, `disbursed`, `repaying`, `repaid`, `defaulted`
- **Remittance**: `pending`, `confirmed`, `failed`
- **Event**: `identity.verified`, `loan.submitted`, `loan.approved`, `loan.disbursed`, `remittance.confirmed`, `loan.repaid`

### Input constraints

- Financial amounts are **exact integers in minor units** (e.g. cents); no floats or strings.
- `currency` is an ISO-4217 code; amounts must be non-negative.
- Every remittance references an existing loan; every event references an existing aggregate.
- `sequence` values are unique and strictly increasing per aggregate.
- Fixture records must carry `synthetic: true`; any record without it is rejected.

### Authorization / consent

- Fixture loading is gated behind an explicit sandbox flag (e.g. `SANDBOX_FIXTURES=1`) and is **disabled in production**.
- Identities include explicit `consent` records; actions requiring consent (e.g. disbursement) fail if consent is absent.

### Failure behavior

- Loading is **all-or-nothing**: validation runs before any write. Invalid, stale (mismatched `sequence`/version), or non-synthetic records cause the entire load to be rejected with **no partial financial side effects**.
- Re-loading the same fixture set is idempotent: existing records with matching IDs and versions are skipped; conflicting versions are rejected.
- Missing dependencies (e.g. referenced loan not present) fail fast with a descriptive error.

### Source-of-truth semantics

Fixtures mirror the authoritative domain model; the database remains the source of truth at runtime. Fixtures are seed inputs only and never override live state.

### Compatibility / migration

Invalid signatures, unknown `kid` values outside the overlap window, stale events, and duplicate deliveries must be rejected or acknowledged idempotently as specified per case, with no partial financial side effects. A consumer that applies a replayed or stale event fails certification.

### Expected acknowledgements

Each fixture declares the expected acknowledgement (`2xx` status and idempotency outcome). The kit reports a pass/fail per case so partners can reproduce certification locally before requesting production webhook access.

### Compatibility and migration

The kit is additive and versioned alongside the webhook contract. Existing consumers are unaffected until they opt into certification. No stored schema changes are required; fixtures are static and signed with test keys only.

### Validation

Automated coverage exercises the successful delivery path, replay/idempotency, retry behavior, key-rotation overlap, stale-event rejection, invalid-signature rejection, and dependency failures during consumer acknowledgement.
Fixture schemas are versioned (`schemaVersion`). Adding fields is backward-compatible; renaming or removing fields requires a `schemaVersion` bump and a migration note here.

### Validation evidence

Run the sandbox fixture loader against `backend/fixtures/sandbox/` in CI to confirm: successful load, idempotent re-load, rejection of non-synthetic/invalid records, and no external service calls.

## Borrower cash-flow affordability preview

Before submitting a loan application, a borrower can request a **non-binding** repayment-affordability preview computed from user-entered income and obligations. The preview is an estimate only: it never changes eligibility, credit scores, or any authoritative borrower record.

### Supported states

- `draft`: inputs are being collected; nothing is persisted beyond the borrower's own draft.
- `estimated`: a preview has been computed from user-entered figures and is shown as an estimate.
- `consented`: the borrower has explicitly consented to share the preview with the lender for review; still non-binding.
- `rejected`: the preview request was refused (invalid/stale input, missing consent, or failed dependency); no partial financial side effects are written.

### Input constraints

- All financial amounts are **exact integers in minor units** (e.g. cents); floats and strings are rejected.
- `currency` is an ISO-4217 code; amounts must be non-negative.
- Income and obligation entries must be non-empty and reference a supported cadence; unknown cadences are rejected with `400`.
- A preview request carries an `inputVersion`; a request whose `inputVersion` is older than the borrower's current draft is rejected as **stale** with `409` and no side effects.

### Estimates vs. verified facts

Every preview response labels each figure as `estimated` (user-entered) or `verified` (sourced from authoritative records). Estimates are never presented as verified facts, and the UI must surface the assumption that the preview is non-binding and does not affect eligibility or credit scores.

### Authorization and consent

- Preview requests require an authenticated borrower session scoped to that borrower; cross-borrower access is rejected with `403`.
- Sharing a preview with a lender (`consented` state) requires explicit borrower consent; without it the request is rejected and no preview is shared.
- Consent is recorded as an explicit, auditable event; the preview itself remains non-binding.

### Failure behavior

- Invalid, stale, or unauthorized requests are rejected atomically with **no partial financial side effects** and no persisted preview state.
- Repeated identical requests are idempotent: the same `inputVersion` returns the same preview without duplicating records.
- Dependency failures (e.g. unavailable income-source lookup) fail fast with a descriptive error and leave no partial state.

### Source-of-truth semantics

The database remains the source of truth for verified facts. Preview estimates are derived, clearly labeled, and never override authoritative borrower, eligibility, or credit data.

### Compatibility and migration

This capability is additive. No existing public or stored schema is changed; preview drafts and consent events are new, versioned records. Existing clients that do not request a preview are unaffected.

### Validation

Automated coverage exercises the successful preview path, integer-minor-unit and cadence boundaries, stale `inputVersion` rejection, retry/idempotency of repeated requests, cross-borrower access control, missing-consent rejection, and dependency failures during preview assembly.
