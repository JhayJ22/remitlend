# Operator Recovery Actions

This runbook covers persisted background jobs, including financial jobs, and how to
inspect and re-drive jobs that were quarantined because their payload schema
version is unsupported by the running worker.

## Job envelope contract

Every persisted job record must contain:

- `type` — stable job type identifier (for example `payout.settle`).
- `schemaVersion` — integer payload schema version written by the producer.
- `jobId` — stable, unique job identifier used for idempotency and replay.
- `payload` — the job-specific payload, validated by a decoder at the job boundary.

Producers write the highest schema version they support. Consumers accept every
schema version inside the documented overlap window and either process it,
safely migrate it to the current shape, or quarantine it. Consumers must never
silently discard or reinterpret a payload they do not understand.

## Compatibility and overlap window

- Schema changes are additive within a major version: new optional fields may be
  added, existing fields must not change meaning or type.
- Breaking changes require a new `schemaVersion` and a migration path.
- During rolling deploys and rollbacks, producers and consumers must overlap for
  at least one full deploy cycle: the new consumer must read the previous
  version, and the previous consumer must still read payloads written by the new
  producer (or those payloads must be quarantined, never misread).
- Unsupported versions are quarantined with an actionable diagnostic that names
  the job type, `jobId`, observed `schemaVersion`, and the supported range.

## Financial jobs

Financial jobs (payments, payouts, refunds, ledger writes) must remain
idempotent keyed by `jobId`. Their terminal state must be observable:

- `succeeded` — processed exactly once.
- `failed_terminal` — retries exhausted or non-retryable error; requires operator
  action.
- `quarantined` — unsupported schema version or undecodable payload.

Replay of a financial job must reuse the same `jobId` so downstream idempotency
keys prevent double posting.

## Inspecting quarantined jobs

1. List quarantined jobs and their diagnostics:
   - Filter by `state = quarantined` and inspect `type`, `jobId`,
     `schemaVersion`, and the decoder diagnostic.
2. Confirm the running worker version supports the job's `schemaVersion`.
   - If not, deploy a worker that supports it, or roll forward the producer.
3. For malformed payloads, capture the raw payload and diagnostic before any
   manual correction. Do not edit payloads in place without recording the
   original.

## Re-driving quarantined jobs

1. Fix the root cause (deploy compatible worker, correct producer, or apply the
   documented migration).
2. Re-drive the job using the same `jobId` so idempotency is preserved.
3. Verify the job transitions out of `quarantined` to `succeeded` or
   `failed_terminal`.
4. For financial jobs, reconcile against the ledger to confirm no duplicate
   posting occurred.

## Crash recovery

Jobs interrupted by a worker crash must be retried with the same `jobId`.
Idempotent consumers must treat a repeated `jobId` as a no-op if the effect was
already applied. Operators should verify that no job remains stuck in an
in-progress state after a crash before re-driving.
