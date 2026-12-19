# Deployment Guide

## Structured Logging

The backend emits structured JSON logs. Every log line is a single JSON object with the
following fields:

| Field       | Type   | Description                                                                 |
|-------------|--------|-----------------------------------------------------------------------------|
| `level`     | string | Log level (`debug`, `info`, `warn`, `error`).                               |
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

## Webhook Consumer Conformance Kit

Operators and partner integrators can certify a webhook consumer without sending real
financial events. The kit ships signed sample events, replay cases, retry scenarios,
key-rotation overlap windows, and the expected acknowledgement for each case.

### Running the kit

```bash
# Verify a consumer endpoint against the full conformance suite
npm run webhook:conformance -- --endpoint https://consumer.example.com/webhooks --secret "$WEBHOOK_SIGNING_SECRET"

# Run a single scenario (e.g. replay, retry, key-rotation)
npm run webhook:conformance -- --endpoint https://consumer.example.com/webhooks --scenario key-rotation-overlap
```

The kit only emits synthetic, clearly-marked sample events (`eventType` prefixed with
`conformance.`). It never dispatches real financial events and never mutates ledger or
balance state.

### Supported states and input constraints

| State                | Meaning                                                                 |
|----------------------|-------------------------------------------------------------------------|
| `delivered`          | Event accepted by the consumer with a `2xx` acknowledgement.            |
| `retry_pending`      | Consumer returned `5xx`/timeout; the dispatcher will retry.             |
| `dead_lettered`      | Retries exhausted; event is parked for manual inspection.               |
| `replayed`           | A previously delivered event was re-sent with the same `eventId`.       |

- All monetary amounts in sample events are exact integer minor units (no floats).
- `eventId` is the idempotency key; consumers must deduplicate on it.
- Signatures use the `X-Webhook-Signature` header (`t=<timestamp>,v1=<hmac>`).
- Requests with a timestamp older than the configured tolerance (default 5 minutes) are
  rejected as stale and must not produce partial side effects.

### Authorization and consent

- Conformance runs require a scoped API token with `webhooks:conformance` permission.
- The signing secret is supplied by the operator; the kit never persists or logs it.
- Consumers must verify the signature before acting on any event; unsigned or
  invalidly-signed events are rejected with `401` and no state change.

### Failure behavior

- Invalid or stale signatures are rejected without partial financial side effects.
- Retryable failures (`5xx`, timeouts) are retried with exponential backoff; the
  expected acknowledgement for each retry case is documented in the fixture.
- During key rotation, both the previous and current signing keys are accepted for the
  overlap window; events signed with an expired key are rejected.
- Non-retryable failures (`4xx` other than `429`) are not retried and are reported as
  conformance failures.

### Compatibility and migration

The conformance kit is additive and does not change the public webhook payload schema.
Existing consumers continue to receive the same event envelope; the kit only adds
synthetic `conformance.*` event types and a new `webhooks:conformance` permission scope.
No stored schema migration is required.
