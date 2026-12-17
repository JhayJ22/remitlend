# Deployment Guide

## Structured Logging

The backend emits structured JSON logs. Every log line is a single JSON object with the
following fields:

| Field       | Type   | Description                                                                 |
|-------------|--------|-----------------------------------------------------------------------------|
| `level`     | string | Log level (`debug`, `info`, `warn`, `error`).                                 |
| `timestamp` | string | ISO-8601 timestamp of when the log line was emitted.                        |
| `requestId` | string | Correlation ID for the originating HTTP request (omitted outside a request).|
| `traceId`   | string | Distributed trace ID when a trace context is active (omitted otherwise).    |
| `service`   | string | Service name emitting the log (e.g. `backend`).                             |
| `message`   | string | Human-readable log message.                                                 |
| `data`      | object | Optional structured data attached to the log line.                          |

### Request correlation

Request correlation is implemented with Node.js `AsyncLocalStorage` (`requestContext.ts`).
The request ID is stored for the duration of the request lifecycle, so any log line emitted
within that context — including Soroban calls, DB queries, webhook dispatches, and
notification sends — automatically inherits the `requestId` without per-call plumbing.

When a trace context is active (`traceContext.ts`), the `traceId` is included on every log
line as well, allowing correlation across services.

### Example

```json
{"level":"info","timestamp":"2024-01-01T00:00:00.000Z","requestId":"a1b2c3","traceId":"t9x8y7","service":"backend","message":"soroban call completed","data":{"contract":"multisig","durationMs":42}}
```

Logs can be correlated in production by filtering on `requestId` (single request) or
`traceId` (cross-service trace).

## Versioned OpenAPI Client Package

The canonical OpenAPI document is the source of truth for the public HTTP contract. A typed
TypeScript client is generated from it and published as a versioned package for TypeScript
consumers.

### Generation and publishing

- The client is generated from the canonical OpenAPI document; generated artifacts are
  committed and versioned alongside the backend so consumers can audit the exact contract
  they depend on.
- The package version tracks the OpenAPI document version. Any breaking change to the
  public contract requires a major version bump and a migration note in this document.
- Compatibility tests compare the generated client against the backend routes and fail
  when generated artifacts drift from the canonical OpenAPI document.

### Supported runtime and error shapes

- **Runtime:** Node.js 18+ and modern browsers with `fetch` support. The client accepts an
  injectable `fetch` implementation and a base URL.
- **Authorization/consent:** Endpoints that require authentication expect a bearer token
  supplied via the client configuration; consent-gated endpoints surface a typed
  `ConsentRequiredError` and must not be retried automatically.
- **Input constraints:** Request payloads are validated against the OpenAPI schema before
  dispatch; invalid input rejects locally with a typed `ValidationError` and no network
  call is made.
- **Failure behavior:** Non-2xx responses map to typed errors (`ApiError` with status and
  parsed body, `ValidationError`, `ConsentRequiredError`, `NetworkError`). Retryable
  failures (429, 5xx, network errors) are retried with backoff only for idempotent requests
  or requests carrying an idempotency key; non-idempotent requests are never retried to
  avoid partial financial side effects.
- **Financial amounts:** Amounts are represented as exact integer units (strings or
  integers per the OpenAPI schema), never floating point.

### Compatibility and migration

- Additive, backward-compatible changes ship as minor versions.
- Removing or renaming fields, changing types, or altering error shapes is a breaking
  change and requires a major version bump plus migration guidance here.
- Consumers pinning a major version receive only backward-compatible updates.
