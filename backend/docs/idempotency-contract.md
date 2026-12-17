# Idempotency Contract

This document defines how idempotency keys are scoped, fingerprinted, and retained for financial API operations.

## Key Scope

An idempotency key is never global. It is bound to the tuple:

- `actorId` — the authenticated actor (user or service identity) that issued the request.
- `operation` — the route operation, e.g. `POST /api/transfers`, `POST /api/payouts`.
- `resourceBoundary` — the financial resource the request targets (e.g. account, wallet, or transfer source), when the operation is resource-scoped.
- `key` — the client-supplied `Idempotency-Key` header value.

Two requests with the same `key` but a different actor, operation, or resource boundary are treated as distinct keys and never deduplicate each other. A key cannot collide across actors, route operations, or financial resource boundaries.

## Request Fingerprint

For each scoped key, the server computes a canonical request fingerprint over the normalized request body (stable key ordering, no insignificant whitespace) plus the operation and resource boundary. The fingerprint is stored alongside the original result.

- **Same key + same fingerprint**: the original stored result is returned without repeating side effects.
- **Same key + different fingerprint**: the request is rejected with a typed conflict (`409 Conflict`, error code `IDEMPOTENCY_KEY_REUSED`). The conflict is audited. The response never reveals the original request body, result, or any data belonging to another actor.

## Lifecycle and Retention

The idempotency record has an explicit lifecycle: `in_progress` → `completed` (or `failed`).

- The retention window must outlast the supported retry/recovery period so a delayed retry cannot repeat a completed financial action.
- Expiry and cleanup only remove records that are past the retention window; a completed record is never purged while a retry could still be accepted.
- Cleanup boundaries are enforced server-side; clients must not rely on key reuse after the retention window.

## Parallel Duplicate Requests

Concurrent requests with the same scoped key and fingerprint are serialized: the first acquires the record and performs the side effect; duplicates wait for or observe the completed result and return it without repeating the action. A duplicate that arrives while the first is `in_progress` returns the in-progress outcome rather than starting a second side effect.

## Failure Handling

- If the underlying DB write fails, the idempotency record is not marked `completed`; the request fails and may be safely retried with the same key.
- A failed operation does not leave a `completed` record that would mask a legitimate retry.

## API Examples

Successful first request:

```http
POST /api/transfers
Idempotency-Key: 7f3c1a9e-2b4d-4c8a-9e1f-0a2b3c4d5e6f
Content-Type: application/json

{ "fromAccount": "acct_123", "toAccount": "acct_456", "amount": 5000 }
```

```http
HTTP/1.1 201 Created
{ "id": "tr_abc", "status": "completed" }
```

Same-key/same-request retry returns the original result:

```http
POST /api/transfers
Idempotency-Key: 7f3c1a9e-2b4d-4c8a-9e1f-0a2b3c4d5e6f
Content-Type: application/json

{ "fromAccount": "acct_123", "toAccount": "acct_456", "amount": 5000 }
```

```http
HTTP/1.1 200 OK
{ "id": "tr_abc", "status": "completed" }
```

Same-key/different-request reuse returns a typed conflict:

```http
POST /api/transfers
Idempotency-Key: 7f3c1a9e-2b4d-4c8a-9e1f-0a2b3c4d5e6f
Content-Type: application/json

{ "fromAccount": "acct_123", "toAccount": "acct_456", "amount": 9999 }
```

```http
HTTP/1.1 409 Conflict
{ "error": { "code": "IDEMPOTENCY_KEY_REUSED", "message": "Idempotency key reused with a different request" } }
```

A different actor using the same key value is treated as a new key and does not conflict with the first actor's record.
