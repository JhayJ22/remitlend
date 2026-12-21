# Contract Event Schema Versioning Standard (#711)

All RemitLend financial contracts publish a standardized versioned event schema envelope alongside their financial events so off-chain indexers, analytics pipelines, and reconciliation services can distinguish additive fields from breaking changes without guessing.

## Versioning Policy

- **Schema version tuple**: `(major: u32, minor: u32)` exposed via `get_event_schema_version()` on `lending_pool` and `loan_manager`.
- **Minor increment (`1.x -> 1.(x+1)`)**: Backwards-compatible additive changes only (new trailing tuple elements, new optional struct fields, or new event names). Existing topic positions and existing payload field semantics never change.
- **Major increment (`1.x -> 2.0`)**: Breaking changes to topic arity, topic types, or existing payload field ordering/types. Requires a new envelope topic (`EventSchemaV2`) and dual-read indexer migration window.

## Envelope Topic & Payload

Alongside each financial event, contracts publish a companion envelope event:

- **Topics**: `("EventSchemaV1", <event_name: Symbol>)`
- **Data**: `(schema_major: u32, schema_minor: u32, ledger_sequence: u32)`

`AssetLifecycle` events also embed `(schema_major, schema_minor, version, from_state, to_state, actor, reason)` directly in their payload.

## Compatibility Fixtures

Canonical machine-readable schemas and compatibility expectations for every financial event are published in [`docs/fixtures/contract-event-schema.v1.json`](./fixtures/contract-event-schema.v1.json).

## Bounded Indexer Portfolio Snapshots (#710)

- `LendingPool::get_pool_positions_snapshot(token, cursor, limit)` — returns `PoolPositionsSnapshotPage` with `snapshot_ledger`, `total_managed_assets`, `total_shares`, `total_entries`, `next_cursor`, and `items` (bounded to `1 <= limit <= 50`).
- `LendingPool::get_asset_lifecycle_history(token, cursor, limit)` — returns `AssetHistoryPage` (bounded to `1 <= limit <= 50`).
- `LoanManager::get_loans_snapshot(cursor, limit)` — returns `LoanSnapshotPage` over monotonic 1-based loan IDs (bounded to `1 <= limit <= 50`).

Because both depositor indexes and loan IDs are append-only, advancing `cursor = page.next_cursor` guarantees deterministic continuation across ledger updates without skipping or duplicating entries.
