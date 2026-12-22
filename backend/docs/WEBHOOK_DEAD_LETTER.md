# Webhook dead-letter and re-drive runbook

## States

A delivery whose retries are exhausted (`attempt_count` reaches the retry ceiling without a 2xx)
is marked dead-lettered: `dead_lettered_at` and a redacted `dead_letter_reason` are set. The
signed payload, `event_id` and history stay in `webhook_deliveries`; nothing is deleted.
Dead-lettered rows are skipped by the retry processor.

## Operator API (JWT, `admin` role)

- `GET /admin/webhooks/dead-letter?limit=50&page=1` lists dead-lettered deliveries with
  pagination metadata (`page`, `limit`, `offset`, `total`, `totalPages`, `hasNextPage`).
  `limit` is capped at 100. No payload or callback URL is returned.
- `POST /admin/webhooks/dead-letter/:id/reprocess` re-queues one delivery with a fresh retry
  schedule (`attempt_count = 0`, `next_retry_at = now`, generation bumped). It accepts no body and
  requires an `Idempotency-Key` header. Returns `202` with the new delivery state, or `409` if the
  delivery is not dead-lettered (duplicate or concurrent reprocess: only one request wins the
  conditional update).
- `POST /admin/webhooks/dead-letter/bulk-reprocess` accepts `{ "ids": number[] }` with at most 100
  ids and reprocesses every matching delivery in one conditional update. Returns `202` with
  `requested`, `reprocessed`, `skipped`, `notFound`, and `deliveries`. Requires an
  `Idempotency-Key` header.
- Each reprocessed delivery increments the Prometheus counter
  `webhook_dead_letter_reprocessed_total{webhook_id="<subscription_id>", event_type="<event type>"}`.
- Legacy aliases kept for compatibility:
  - `GET /admin/webhooks/dead-letters?limit=50` (unpaginated list)
  - `POST /admin/webhooks/deliveries/:deliveryId/redrive` (single re-drive, same `202`/`409` contract)
- Each reprocess call is written to `audit_logs`, and `last_redriven_by` / `last_redriven_at` are stored.

## Runbook

1. List dead letters; read `dead_letter_reason` and `last_status_code`.
2. Fix the consumer (or rotate the subscription secret; re-drive signs with the current secret).
3. Re-drive the delivery. The retry processor sends it on its next poll (<= 10s).
4. If it fails again it returns to the dead-letter state with a higher generation.

## Consumer idempotency requirements

Every request carries `x-remitlend-event-id` (stable for the life of the event, identical across
retries and re-drives) and `x-remitlend-delivery-generation` (starts at 1, +1 per re-drive).
Consumers MUST deduplicate financial side effects on `x-remitlend-event-id` and treat a repeated
event ID as a no-op that still returns 2xx. The body and HMAC signature semantics
(`x-remitlend-signature: sha256=<hmac of body>`) are unchanged.
