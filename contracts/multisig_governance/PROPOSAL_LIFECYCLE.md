# Governance proposal lifecycle

## Admin transfers

The stored and legacy getter `Active` value is retained for compatibility.
`get_proposal_status` exposes an active proposal as `Queued` until both the
timelock and approval threshold are met, then as `Executable`. At the proposal
TTL boundary, that getter reports `Expired`; approvals, cancellation, and
finalization cannot revive or execute the proposal.

Finalization, cancellation, and expiry write a `ProposalHistoryRecord` keyed by
proposal id before releasing the active slot. The record retains the proposal
parameters, terminal status, reason when cancelled, and terminal timestamp.
`cancel_admin_transfer` remains available with a documented default reason;
`cancel_admin_transfer_with_reason` accepts an explicit reason between 1 and
256 bytes. Expiry cleanup is permissionless and bounded by `MAX_SWEEP_BATCH`.
Repeated sweeps do not re-write terminal history.

Each terminal admin-transfer transition also emits `ProposalTerminalV1` with
the proposal id, schema version, status, actor, reason, and timestamp. This
event is the durable audit trail if a persistent storage entry eventually
reaches Soroban's normal TTL boundary. Existing event names and payloads remain
unchanged.

## Validation

The governance tests cover queued/executable visibility, authorized
cancellation and reason retention, expiry at the TTL boundary, execution,
terminal-history retrieval, and bounded cleanup. Terminal history remains
available after its active proposal slot is removed.
