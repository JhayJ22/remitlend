# API Snapshot Semantics for Combined Financial Reads

This document defines the snapshot semantics for composite read endpoints that
combine loan, repayment, and pool data (e.g. dashboard endpoints). It is the
contract for issue #966 and is versioned alongside the API responses.

## Goals

- A single response must never mix values from different database or ledger
  moments.
- On-chain-derived fields must be tied to an authoritative chain/indexer
  checkpoint.
- Database transactions must not be held open while awaiting remote RPC calls.
- Incompatible or stale sources must surface a typed partial/unavailable state
  instead of a success-shaped mixed result.

## Snapshot token

Every composite financial read response includes a `snapshot` object:

```json
{
  "snapshot": {
    "token": "snap_2024-06-01T12:00:00Z_7f3a9c",
    "schemaVersion": 2,
    "db": {
      "txId": "123456789",
      "isolation": "repeatable_read",
      "capturedAt": "2024-06-01T12:00:00.123Z"
    },
    "chain": {
      "network": "mainnet",
      "ledgerSequence": 51234567,
      "indexerCheckpoint": "ckpt_9b2e",
      "capturedAt": "2024-06-01T11:59:58.000Z"
    },
    "freshness": {
      "db": { "maxAgeSeconds": 5, "ageSeconds": 0.4, "status": "fresh" },
      "chain": { "maxAgeSeconds": 30, "ageSeconds": 2.0, "status": "fresh" }
    }
  }
}
```

- `token` is an opaque, stable identifier for the snapshot used to build the
  response. Clients may log or correlate on it but must not parse it.
- `schemaVersion` is the response contract version (see Versioning below).
- `db` identifies the database transaction snapshot used for all DB-backed
  fields in the response.
- `chain` identifies the authoritative chain/indexer checkpoint used for all
  on-chain-derived fields.
- `freshness` reports the freshness boundary for each source, including the
  policy `maxAgeSeconds`, the observed `ageSeconds`, and a `status` of
  `fresh`, `stale`, or `unavailable`.

## Consistent database snapshot

All DB-backed fields in one response are read inside a single database
transaction using `REPEATABLE READ` (or the engine's equivalent snapshot
isolation). The transaction is opened, all DB reads are performed, and the
transaction is committed/closed **before** any remote RPC or indexer call is
made. Remote calls are never performed while the transaction is open.

On-chain-derived fields are fetched separately and then joined with the DB
snapshot in memory. The response records both the DB snapshot and the chain
checkpoint so the join is auditable.

## Partial and unavailable states

When source checkpoints are incompatible (e.g. the indexer checkpoint is behind
the DB snapshot beyond policy, or the chain network does not match) or a source
is stale beyond its `maxAgeSeconds`, the endpoint must not return a
success-shaped mixed result. Instead it returns a typed state:

```json
{
  "snapshot": { "token": "...", "schemaVersion": 2, "...": "..." },
  "state": "partial",
  "unavailable": [
    {
      "source": "chain",
      "reason": "stale_checkpoint",
      "detail": "indexer checkpoint age 45s exceeds maxAgeSeconds 30"
    }
  ],
  "data": {
    "loans": { "...": "..." },
    "repayments": { "...": "..." },
    "pool": null
  }
}
```

- `state` is one of `complete`, `partial`, or `unavailable`.
- `unavailable` lists each source that could not be included, with a typed
  `reason` (`stale_checkpoint`, `incompatible_checkpoint`, `rpc_timeout`,
  `rpc_error`, `source_unavailable`) and a human-readable `detail`.
- Fields derived from an unavailable source are `null`; fields from healthy
  sources remain populated. Clients must check `state` before treating the
  response as complete.
- If no source can be served, `state` is `unavailable` and `data` is `null`.

## RPC timeouts

Remote RPC and indexer calls are bounded by a configured timeout. A timeout is
reported as `reason: "rpc_timeout"` in `unavailable` and yields a `partial` or
`unavailable` state rather than failing the whole request or returning stale
mixed data.

## Versioning and backward compatibility

- `snapshot.schemaVersion` versions this contract. Version `2` introduces the
  `snapshot`, `state`, and `unavailable` fields.
- Existing clients that ignore unknown fields continue to parse the legacy
  `data` payload unchanged; the `data` shape is preserved.
- Clients that require atomic semantics must check `snapshot.schemaVersion >= 2`
  and `state === "complete"` before relying on combined totals.
- Breaking changes to the snapshot contract increment `schemaVersion` and are
documented here.

## Verification

- Concurrent-write tests assert that a single response never mixes rows from
  different DB snapshots.
- Stale indexer state tests assert a `partial`/`unavailable` state with
  `reason: "stale_checkpoint"`.
- RPC timeout tests assert `reason: "rpc_timeout"` and that no DB transaction
  remains open during the timeout.
- Backward-compatible client parsing tests assert legacy clients still parse
  the `data` payload.
