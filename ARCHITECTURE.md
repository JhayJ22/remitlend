# Architecture

## Borrowers: Hardship Request Workflow (#675)

### Purpose
Allow a borrower to request hardship assistance, attach a reason and supporting information, track review states, and communicate clearly that a request does **not** modify contractual obligations until it is approved.

### Supported states
Hardship requests move through an explicit, auditable state machine:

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
