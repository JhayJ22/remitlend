# Lenders Dashboard Design

## Lender Position Statements (#688)

Lenders can generate downloadable position histories that reconcile deposits, shares, yield, withdrawals, and fees to finalized ledger events.

### Supported states

- `draft` — statement assembled from finalized ledger events; not yet published.
- `published` — immutable snapshot available for download.
- `superseded` — replaced by a newer statement covering the same period.

Only finalized ledger events are included. Pending events are surfaced separately and never folded into reconciled totals.

### Input constraints

- `lenderId` (required, must match the authenticated lender).
- `periodStart` / `periodEnd` (required, ISO-8601, `periodStart <= periodEnd`).
- `currency` (required, must match the lender's ledger currency).
- All monetary amounts are exact integer minor units; no floating point is used in assembly, storage, or rendering.

### Authorization and consent

- Only the authenticated lender (or an authorized delegate with an active consent record) may request or download a statement.
- Requests for another lender's statement are rejected with `403` and produce no side effects.
- Consent scope must include `position_statements`; missing or revoked consent is rejected with `403`.

### Failure behavior

- Invalid input (bad period, currency mismatch, unknown lender) returns `400`/`404` without partial writes.
- Stale requests (period already superseded or ledger head advanced past `periodEnd` snapshot) are rejected with `409`; no partial financial side effects occur.
- Statement generation is idempotent per `(lenderId, periodStart, periodEnd, ledgerHead)`; retries return the existing statement.
- Dependency failures (ledger read, storage write) fail atomically — no partial statement is persisted or published.

### Event-level provenance

Each statement line carries provenance linking it to the finalized ledger event(s) that produced it:

- `eventId`, `eventType`, `finalizedAt`, `ledgerSequence`.
- `amountMinor` (integer) and `direction` (`credit`/`debit`).
- `roundingMinor` — explicit integer remainder when exact allocation is not possible; never silently absorbed.
- `pending` — boolean flag for amounts not yet finalized, shown separately from reconciled totals.

### API and persistence consistency

- Statement JSON, stored snapshot, and UI rendering share the same field names and integer-unit semantics.
- Public schema additions are additive; existing fields are unchanged. Migration: backfill `roundingMinor = 0` and `pending = false` for historical statements.

### UI

- Statement list shows period, status, and download action.
- Statement detail renders reconciled totals, per-line provenance, and a clearly separated pending/rounding section with explicit assumptions.

### Coverage

Focused tests cover: successful generation and download, boundary periods, idempotent retry, cross-lender access denial, missing consent, stale/superseded rejection, and ledger/storage dependency failure with no partial side effects.
