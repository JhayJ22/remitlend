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

## Configuration Ownership

This section is the canonical ownership map for runtime environment variables. Each
setting has exactly one source of truth; other locations (`.env.example`, Docker Compose,
CI, deployment manifests) must mirror it and never redefine it. When a value appears in
more than one place, the precedence rule below applies.

### Precedence rule

1. **Runtime schema** (`backend/src/config/env.ts` or equivalent validation module) is the
   canonical definition of name, type, requiredness, and allowed environments.
2. **Deployment manifests / CI secrets** supply values at deploy time and override
   `.env.example` defaults.
3. **`.env.example`** documents local defaults only and must never contain real secrets.
4. **This document** is the canonical human-readable reference; CI verifies it matches the
   runtime schema.

### Ownership map

| Variable | Consuming service | Validation location | Allowed environments | Secret? | Documentation |
|----------|-------------------|---------------------|----------------------|---------|---------------|
| `NODE_ENV` | backend | runtime schema | all | no | this section |
| `PORT` | backend | runtime schema | all | no | this section |
| `DATABASE_URL` | backend | runtime schema | all | yes | this section |
| `REDIS_URL` | backend | runtime schema | all | yes | this section |
| `SOROBAN_RPC_URL` | backend | runtime schema | all | no | this section |
| `SOROBAN_NETWORK_PASSPHRASE` | backend | runtime schema | all | no | this section |
| `CONTRACT_ID` | backend | runtime schema | all | no | this section |
| `JWT_SECRET` | backend | runtime schema | all | yes | this section |
| `LOG_LEVEL` | backend | runtime schema | all | no | this section |
| `WEBHOOK_SIGNING_SECRET` | backend | runtime schema | all | yes | this section |
| `DEPLOY_ENVIRONMENT` | deployment manifests | CI validation | staging, production | no | this section |
| `GENERATED_BUILD_ID` | deployment manifests | CI validation | all | no | this section |

Generated and deployment-only values (e.g. `GENERATED_BUILD_ID`, `DEPLOY_ENVIRONMENT`) are
produced by the deployment pipeline and are not expected in `.env.example`.

### Network and contract identifier safety

Network and contract identifiers (`SOROBAN_RPC_URL`, `SOROBAN_NETWORK_PASSPHRASE`,
`CONTRACT_ID`) must be explicitly set per environment. They must not silently default to
production values in non-production environments, or to testnet values in production. The
runtime schema rejects missing or mismatched identifiers when `NODE_ENV` does not match the
configured network, and CI fails if a non-production manifest references a production
contract or RPC endpoint.

### Consistency checks

CI runs a configuration consistency check that compares this ownership map, the runtime
schema, and `.env.example`. It reports:

- **Missing entries**: variables present in the runtime schema but absent from this map.
- **Unknown entries**: variables listed here or in `.env.example` that the schema does not
  recognize.
- **Misclassified entries**: secret variables marked non-secret (or vice versa), or
  variables whose allowed environments disagree with the schema.

Fixtures for missing, unknown, and misclassified variables live alongside the check so
regressions are caught before merge.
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
## Dependency-Specific SLOs and Error Budgets

An overall API availability target hides whether failures originate in PostgreSQL, Redis,
Stellar RPC, or an external provider. The objectives below are defined per dependency and
per user-visible financial journey so that teams can attribute failures and bound retry
behavior. Thresholds are derived from measured production baselines and the existing
capacity budgets (see the capacity planning notes); they are not arbitrary targets and
must be re-baselined whenever the measured baseline shifts materially.

### SLI / SLO definitions

Each SLO names its event source, denominator, window, owner, and excluded maintenance
conditions. Latency is measured at the backend boundary; correctness/finality is measured
against the authoritative ledger or chain state.

| SLO | Journey | SLI (event source) | Denominator | Window | Target | Owner | Excluded maintenance |
|-----|---------|--------------------|-------------|--------|--------|-------|----------------------|
| Read availability | Critical read journeys (balance, transaction history, account state) | Successful reads / total read requests (`http_request_duration_seconds` + `http_requests_total` at the API boundary) | All read requests excluding client 4xx | 30d rolling | 99.9% | Backend on-call | Planned deploys, dependency maintenance windows |
| Read latency | Critical read journeys | Reads completing under the measured p95 baseline (`http_request_duration_seconds_bucket`) | All successful reads | 30d rolling | p95 within baseline | Backend on-call | Planned deploys, dependency maintenance windows |
| Mutation correctness/finality | Financial mutations (transfers, approvals, contract calls) | Mutations reaching confirmed finality / total accepted mutations (`mutation_finality_total` reconciled against ledger/chain state) | All accepted mutations | 30d rolling | 99.95% | Backend on-call + Ledger owner | Planned deploys, chain maintenance windows |
| Mutation latency | Financial mutations | Mutations confirmed under the measured p95 baseline (`mutation_duration_seconds_bucket`) | All accepted mutations | 30d rolling | p95 within baseline | Backend on-call | Planned deploys, chain maintenance windows |
| PostgreSQL availability | All journeys | Successful DB operations / total DB operations (`pg_query_duration_seconds` + `pg_query_errors_total`) | All DB operations | 30d rolling | 99.95% | Data platform on-call | Planned DB maintenance, failover drills |
| Redis availability | Caching, rate limiting, idempotency | Successful Redis operations / total Redis operations (`redis_command_duration_seconds` + `redis_command_errors_total`) | All Redis operations | 30d rolling | 99.9% | Data platform on-call | Planned Redis maintenance |
| Stellar RPC availability | Chain reads and submissions | Successful RPC calls / total RPC calls (`stellar_rpc_duration_seconds` + `stellar_rpc_errors_total`) | All RPC calls | 30d rolling | 99.9% | Integrations on-call | Stellar network maintenance, RPC provider maintenance |
| External provider availability | Provider-backed journeys (webhooks, notifications, KYC) | Successful provider calls / total provider calls (`provider_call_duration_seconds` + `provider_call_errors_total`) | All provider calls | 30d rolling | 99.5% | Integrations on-call | Provider-declared maintenance windows |

### Error budgets

Error budgets distinguish **user-visible failure** from **recoverable internal retry**:

- **User-visible failure** consumes the error budget. It is any request or mutation that
  returns an error to the caller, fails to reach finality, or produces an incorrect result
  after all bounded retries are exhausted.
- **Recoverable internal retry** does **not** consume the error budget. It is a transient
  dependency error that is retried within the bounded retry policy and ultimately succeeds.
  Retries are tracked separately (`*_retry_total`) so retry storms remain observable without
  masking real failures.

Retry behavior is bounded per dependency and per mutation. No automated retry, alert, or
remediation path may repeat a financial mutation; mutations are idempotent and any replay
must be an explicit, operator-initiated action.

### Alerts and escalation

Alerts are emitted with actionable dependency context (dependency name, affected journey,
current burn rate against the error budget, and the failing event source) and route to the
owners named above. Escalation ownership follows the on-call rotation for the owning team,
with the Ledger owner paged for mutation finality breaches and the Data platform on-call
paged for PostgreSQL/Redis availability breaches.

### Breach review

An SLO breach (error budget exhausted or burn rate above the alert threshold) triggers a
documented change/reliability review. The review records the dependency, the affected
journey, the contributing failures versus recoverable retries, and any change or capacity
adjustment required. No automated action may repeat a financial mutation as part of
remediation.

### Verification

Metric queries for each SLO are validated against synthetic success/failure data, and at
least one dependency outage (e.g. Redis or Stellar RPC) is exercised in the
fault-injection suite to confirm that user-visible failures consume the error budget while
recoverable retries do not.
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

## Per-Route Request Deadlines (#743)

The backend enforces structured per-route request deadlines to prevent slow
admin reconciliation routes from consuming the same timeout window as fast
read endpoints, and to avoid dangerously long cancellation windows on light
endpoints.

### Configuration

Deadlines are defined in `src/middleware/deadlineConfig.ts` as a prioritised
list of `(pathPrefix, method, deadlineMs)` entries. The first matching entry
wins. If no entry matches, the global `REQUEST_DEADLINE_MS` environment
variable is used (defaulting to `30 000` ms).

Environment variable:

| Variable              | Default  | Description                                      |
|-----------------------|----------|--------------------------------------------------|
| `REQUEST_DEADLINE_MS` | `30000`  | Global fallback deadline when no route matches.  |

Clients may request a narrower window via the `x-request-timeout-ms` header.
The server never honours a client-requested value above the per-route ceiling.

### Representative timeouts

| Route family                    | Method | Deadline   |
|---------------------------------|--------|------------|
| `GET /api/v1/pool/*`            | GET    | 5 000 ms   |
| `POST /api/v1/pool/submit`      | POST   | 30 000 ms  |
| `POST /api/v1/admin/reindex`    | POST   | 120 000 ms |
| `* /api/v1/admin/*`             | *      | 30 000 ms  |
| `POST /api/v1/analytics/reports`| POST   | 30 000 ms  |
| `GET /health*`                  | *      | 5 000 ms   |

### Prometheus metric

The middleware emits a labeled histogram to track the applied deadline per
request so SLA violations are alertable:

```
http_request_deadline_ms{route_family="<prefix>", method="<HTTP_METHOD>"} <ms>
```

**Buckets:** `2000, 3000, 5000, 10000, 15000, 20000, 30000, 60000, 120000`

Suggested alert: fire when the 99th-percentile deadline bucket for
`GET /api/v1/pool` or `GET /api/v1/loans` exceeds `5 000 ms`, indicating
the config has drifted or a route family was miscategorised.
