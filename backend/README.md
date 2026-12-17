# Backend

This directory contains the backend services for the project.

## Transactional outbox for domain-event delivery

Domain mutations that must notify external consumers persist an **outbox record in the
same database transaction** as the mutation itself. The mutation and the outbox insert
commit or roll back together, so an event can never be published for state that rolled
back, and a committed mutation can never lose its event to a process crash between
commit and publish.

### Delivery semantics

- Dispatch is **at-least-once**. Each outbox record carries a stable `event_id`
  (generated at insert time) that is reused on every delivery attempt, so consumers can
  deduplicate safely on `event_id`.
- A background dispatcher polls pending records and publishes them asynchronously to
  the existing event/webhook paths. It reuses the existing retry/backoff, webhook
  signature, and dead-letter conventions rather than introducing a parallel delivery
  system.
- Records are marked `dispatched` only after the downstream path acknowledges the
  publish. A crash after commit and before publish simply leaves the record pending and
  it is retried on the next poll.

### States, retries, and terminal failure

An outbox record moves through:

- `pending` — persisted with the domain mutation, awaiting dispatch.
- `dispatched` — acknowledged by the downstream event/webhook path.
- `dead_letter` — terminal failure after the configured retry limit is exhausted.

Retry limits follow the existing delivery retry policy. Transient provider failures are
retried with backoff; permanent failures (e.g. rejected payload, 4xx from the provider)
are moved to `dead_letter` immediately. `dead_letter` is terminal and requires operator
intervention; records are never silently dropped.

### Payload versioning and redaction

Each record stores a `payload_version` alongside the payload so consumers can handle
schema evolution. Sensitive fields are excluded or redacted before the record is
persisted, using the same redaction profile as the existing event/webhook payloads.

### Retention and operator visibility

Dispatched records are retained for the configured retention window and then pruned;
`dead_letter` records are retained until an operator resolves them. Operators can
inspect pending and dead-letter records and their attempt counts, and can requeue a
dead-letter record after fixing the underlying cause.

### Verification and recovery

Operational verification covers: a crash injected after commit and before publish
(record remains pending and is delivered on retry), duplicate delivery (same
`event_id`, consumer deduplicates), transient and permanent provider failures (retry
vs. dead-letter), and database rollback (no outbox record is left behind). Metrics to
watch are outbox backlog size, oldest pending age, dispatch attempt count, and
dead-letter count. Recovery steps: inspect dead-letter records, fix the downstream
cause, and requeue; pending records recover automatically on the next dispatcher poll.

## Analytics: Historical Contract-State Snapshots

For audit queries, the analytics service persists **bounded, immutable contract-state
snapshots** at documented ledger checkpoints. Each snapshot is linked to the source
event range it was derived from and is validated against direct contract reads.

### Supported states

A snapshot captures the contract state at a single ledger checkpoint. Supported
snapshot states are:

- `pending` — snapshot record created, reconstruction not yet validated.
- `validated` — reconstruction matched the direct contract read at the checkpoint.
- `mismatch` — reconstruction diverged from the direct contract read; the snapshot is
  retained for audit but flagged as unreliable.
- `failed` — reconstruction or validation could not complete (dependency failure).

Only `validated` snapshots are served to audit queries by default; `mismatch` and
`failed` snapshots are retained for inspection and are never silently promoted.

### Input constraints

Snapshot requests are rejected (without any partial persistence) when:

- the requested ledger checkpoint is outside the documented, bounded checkpoint range;
- the source event range is empty or its start is after its end;
- the event range does not fall within the checkpoint window it claims to describe;
- a snapshot already exists for the same checkpoint and event range (idempotent replay
  returns the existing immutable snapshot rather than writing a new one).

### Authorization / consent

Creating or invalidating snapshots requires the analytics operator role. Read access to
snapshots follows the same authorization as the underlying audit queries. No snapshot
is created on behalf of a user without an explicit operator action.

### Failure behavior

Snapshot creation is transactional: either the snapshot record and its event-range link
are persisted together, or nothing is written. Validation failures mark the snapshot
`mismatch`/`failed` rather than deleting it, preserving the audit trail. Stale requests
(checkpoint already superseded by a newer validated snapshot) are rejected without
side effects.

### Persistence and compatibility

Snapshots are stored alongside the existing event/indexer schema and reference the
source event range by ledger bounds. The snapshot table is additive; existing event and
indexer records are unchanged. Consumers that do not read snapshots are unaffected.
Any future change to the stored snapshot schema must be documented here with its
migration implications before rollout.

## Analytics: Governed Data-Access Request Workflow

Analysts who need sensitive analytical data must go through a governed, auditable
access-request workflow. Every request states a purpose, selects a minimal dataset,
carries a bounded expiry, and names an approver. Grants and revocations are logged and
expired permissions are removed automatically.

### Supported states

An access request moves through the following states:

- `requested` — created by the requester with purpose, dataset, expiry, and approver.
- `approved` — an authorized approver (distinct from the requester) accepted the request.
- `granted` — the grantor/system materialized the permission for the approved request.
- `denied` — an authorized approver rejected the request.
- `revoked` — a previously granted permission was withdrawn before expiry.
- `expired` — the permission passed its expiry and was removed automatically.

Allowed transitions are `requested → approved | denied`, `approved → granted`,
`granted → revoked | expired`. Any other transition (e.g. `denied → granted`,
`revoked → granted`, `expired → granted`) is rejected as invalid or stale without any
partial side effects.

### Input constraints

Requests are rejected (without any partial persistence) when:

**A documented command no longer exists.**
The verification workflow reports the file, section, and missing script. Update
this README and `package.json` together in the same pull request.

## Financial SLO alert ownership and escalation

Every critical financial SLO alert is registered in
`ops/alerts/financial-slos.yaml` with a stable `alert_id`. Each entry must
declare all of the following; the `npm run ops:alerts:validate` script fails CI
if any field is missing, if an `alert_id` is duplicated, or if an owner or
escalation route is not in the on-call roster.

| Field | Description |
| --- | --- |
| `alert_id` | Stable identifier, e.g. `slo.settlement.lag.p99` |
| `owner` | Owning team from the on-call roster |
| `severity` | `sev1`, `sev2`, or `sev3` |
| `runbook` | Path to the runbook under `ops/runbooks/` |
| `escalation` | Ordered escalation route (primary, secondary, incident commander) |
| `slo` | The SLO expression and threshold the alert fires on |

Supported states for an alert are `firing`, `acknowledged`, `recovering`, and
`resolved`. Transitions are recorded in the `alert_events` table with the
acknowledging actor, so acknowledgement and recovery are auditable. Alerts are
read-only from the API; they are produced by the monitoring pipeline and cannot
be created or mutated by clients.

### Scheduled drill procedure

Run the drill quarterly (and before any major release) with:

```bash
npm run ops:drill -- --alert-id <alert_id> --dry-run   # validate routing only
npm run ops:drill -- --alert-id <alert_id>             # send test notification
npm run ops:drill:report -- --drill-id <drill_id>      # ack/recovery metrics
```

The drill sends a synthetic notification through the real escalation route,
records time-to-acknowledge and time-to-recovery, and writes a report. A drill
that fails to deliver a notification, or that exceeds the acknowledgement
target for the alert's severity, fails the command with a non-zero exit code.
Drills never touch production financial state; the synthetic alert carries a
`drill: true` marker and is excluded from SLO error budgets.

## Incident evidence bundles

`GET /api/ops/incidents/:incidentId/evidence` returns a bounded, redacted
evidence bundle for a financial incident. Bundles are reproducible from the
incident ID alone: the same incident ID yields the same bundle contents for the
same retention window.

The bundle schema (`contracts/ops/evidence-bundle.schema.json`) contains:

| Field | Description |
| --- | --- |
| `incidentId` | Incident identifier the bundle was requested for |
| `generatedAt` | Server timestamp (UTC, ISO 8601) the bundle was assembled |
| `requestRefs` | Bounded list of request IDs (max 200) |
| `traceRefs` | Bounded list of trace IDs (max 200) |
| `checkpointRefs` | Ledger checkpoint references at incident time |
| `stateRefs` | Pointers to authoritative state snapshots (no inline payloads) |
| `redaction` | Redaction profile applied, always `default` unless overridden |

Constraints and failure behavior:

- References are capped at 200 per list; larger incidents return a `413` with
  guidance to narrow the time window rather than a partial bundle.
- Redaction is on by default: PII, tokens, and full request bodies are stripped.
  An unredacted bundle requires the `ops:evidence:raw` scope and is audited.
- Bundles are access-controlled: the caller needs the `ops:evidence:read` scope
  and membership in the incident's owning team. Unauthorized requests return
  `403` without revealing whether the incident exists.
- Bundles are time-limited: links expire after 15 minutes and the stored bundle
  is retained for 30 days, after which the endpoint returns `410 Gone`.
- Unknown or expired incident IDs return `404`/`410` respectively; no partial
  bundle is ever returned.

Migration notes: the `incident_evidence` table and the `ops:evidence:*` scopes
are additive. Existing clients are unaffected; the endpoint is new and gated
behind the scopes above. No stored financial schema changes.

## Clock skew and authoritative timestamps

Each workflow has exactly one authoritative timestamp source. Services must not
derive ordering from local clocks; use the persisted server timestamp recorded with
the domain mutation (and, for outbox records, the insert timestamp) as the source of
truth.
