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
