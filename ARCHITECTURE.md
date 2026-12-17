# Architecture

## Transactional Outbox for Domain-Event Delivery

Domain mutations that must emit events persist an outbox record in the **same database transaction** as the mutation. The mutation and the outbox insert therefore commit or roll back together; no event is announced for state that later rolls back, and no committed state is left without a durable event record.

### Record shape

Each outbox record carries:

- `event_id` — a stable, unique identifier generated at insert time. It is reused across every delivery attempt so consumers can deduplicate safely.
- `event_type` — the domain event name.
- `payload` — the serialized event body, with sensitive fields excluded or redacted before persistence.
- `payload_version` — the schema version of the payload, recorded alongside the event so consumers can evolve independently.
- `status` — `pending`, `delivered`, or `dead_letter`.
- `attempts` — delivery attempt count.
- `created_at`, `delivered_at`, `last_error` — operational metadata.

### Dispatch

A background dispatcher polls pending records and delivers them asynchronously through the existing event/webhook paths. It reuses the existing retry policy, webhook signature scheme, and dead-letter conventions rather than introducing a parallel delivery system.

Delivery is **at-least-once**: a crash after commit but before publish, or a duplicate dispatch, results in a redelivery with the same `event_id`. Consumers must treat `event_id` as an idempotency key.

### Failure handling

- Transient provider failures are retried with the existing backoff policy up to the configured retry limit.
- Once the retry limit is reached, the record transitions to the terminal `dead_letter` state and is surfaced to operators.
- Delivered and dead-lettered records are retained according to the configured retention window, then pruned.

### Operator visibility and recovery

Operators can inspect pending, dead-lettered, and recently delivered outbox records, including attempt counts and last errors. Recovery steps:

1. **Crash after commit / before publish** — the record remains `pending`; the dispatcher picks it up on restart and delivers it with the original `event_id`.
2. **Duplicate delivery** — consumers deduplicate on `event_id`.
3. **Transient provider failure** — retried automatically until the retry limit.
4. **Permanent provider failure** — record moves to `dead_letter`; operators inspect `last_error`, fix the downstream issue, and requeue the record for redelivery with the same `event_id`.
5. **Database rollback** — the outbox insert rolls back with the mutation, so no event is dispatched.

### Metrics

Operational metrics to monitor:

- Outbox backlog size (pending records) and age of oldest pending record.
- Delivery attempt rate, success rate, and retry rate.
- Dead-letter count and rate.
- Dispatcher lag and last successful dispatch timestamp.
