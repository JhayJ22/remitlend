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

## Versioned Job Payloads

Background jobs are persisted with an explicit envelope so that queued work survives
rolling deployments and rollbacks without being misread:

| Field          | Type   | Description                                                                 |
|----------------|--------|-----------------------------------------------------------------------------|
| `id`           | string | Stable job ID, assigned once by the producer and never regenerated.         |
| `type`         | string | Job type (e.g. `payout.execute`).                                            |
| `schemaVersion`| number | Payload schema version the producer wrote.                                   |
| `payload`      | object | Job-specific data, validated against the schema for `schemaVersion`.         |

### Compatibility rules

- **Additive changes only** within a schema version: new optional fields may be added;
existing fields must not be removed, renamed, or change meaning.
- **Breaking changes** require bumping `schemaVersion` and adding a migration from the
previous version.
- Workers accept a documented **overlap window** of schema versions (current and the
previous version) so producers and consumers can be deployed in either order during a
rolling deploy or rollback.
- Payloads are decoded through a validated decoder at the job boundary. Malformed payloads
are never silently discarded or reinterpreted.

### Unsupported versions and quarantine

When a worker encounters a payload it cannot decode or migrate, the job is moved to the
**quarantine** state with an actionable diagnostic (job ID, type, `schemaVersion`, and the
validation error). Quarantined jobs are retained for inspection and replay rather than
dropped.

### Financial jobs

Financial jobs (e.g. payouts) are idempotent: re-processing the same stable job ID is a
no-op once the job has reached a terminal state. Terminal failure and replay state are
exposed so operators can distinguish completed, failed, and re-driven jobs.

### Operator runbook

1. **Inspect quarantined jobs** — filter jobs by `state = quarantine` and read the stored
diagnostic to identify the `type`, `schemaVersion`, and validation error.
2. **Resolve** — deploy a worker that supports the payload version, or apply the
registered migration for that version.
3. **Re-drive** — replay quarantined jobs by their stable job ID; idempotency guarantees
financial jobs are not double-applied.
4. **Verify** — confirm the job reaches a terminal state and that no jobs remain in
quarantine for the affected type/version.
