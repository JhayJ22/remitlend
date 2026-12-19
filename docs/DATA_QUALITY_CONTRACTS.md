# Data quality contracts for critical financial tables

Issue #739 defines, evaluates, and enforces data quality contracts for the
critical financial tables that feed regulated analytics reports. A contract is
a named check — nullability, uniqueness, referential integrity, range, or
freshness — over one financial table. When a critical contract fails,
publication of downstream reports is blocked with HTTP 503 rather than
shipping stale or corrupted data to operators and regulators.

## Covered tables

| Table | Purpose |
|-------|---------|
| `loan_history` | Loan lifecycle projections (origination, repayment, default) |
| `reconciliation_discrepancies` | Cross-system financial reconciliation evidence |
| `ledger_checkpoints` | Contiguous indexer cursor records per contract |
| `contract_events` | Indexed on-chain events (renamed from `loan_events`) |

## Check types

| Type | What it verifies |
|------|-----------------|
| `nullability` | Required columns are not null and not empty |
| `uniqueness` | Unique columns contain no duplicates |
| `referential_integrity` | FK-like relationships hold between tables |
| `range` | Numeric values are within valid bounds; amount columns are whole integer stroops (`column <> trunc(column)`) |
| `freshness` | The most recent row is not older than the configured threshold |

## Severity and blocking policy

| Severity | Behaviour |
|----------|-----------|
| `critical` | Failing contract blocks publication of any report type listed in `blocksReportTypes`; logged with `alert: data_quality_contract_critical` |
| `warning` | Logged but never blocks publication |

`assertNoBlockingFailures(reportType)` runs only the contracts relevant to the
requested report type. If any critical contract fails it throws
`AppError.serviceUnavailable` (HTTP 503). Warnings are advisory only.

| Report type | Blocking contracts (critical only) |
|-------------|-------------------------------------|
| `protocol_stats` | `loan_history.*` (nullability, range), `contract_events.event_id.uniqueness`, `contract_events.amount.range`, `ledger_checkpoints.*` |
| `settlement_exceptions` | `reconciliation_discrepancies.*` (uniqueness, range, nullability), `ledger_checkpoints.*` |
| `discrepancy_ledger` | Same as `settlement_exceptions` |

## Money amount contracts

All amount checks reference exact integer stroop values using
`column <> trunc(column)` — the same SQL pattern used by
`restoreConsistencyChecker.checkFinancialInvariants()`. No JavaScript `Number`
is used for financial comparisons. The scale (7 decimal places,
`SCALE = BigInt(10000000)`) and rounding mode (`half_even`) declared in
`money-policy.json` are the authoritative references; the contracts validate
that stored values conform to the integer-stroop requirement without performing
any currency arithmetic.

## States and failure behavior

| State | Trigger | HTTP |
|-------|---------|------|
| All pass | Zero violations in all contracts for the report type | 200 |
| Warning(s) only | Warning contracts fail; no critical failures | 200 |
| Blocked | One or more critical contracts fail | 503 |
| Registry unavailable | DB error prevents any check from running | 503 (closed fail) |

The run itself **never has financial side effects**. It reads financial tables
and writes only to `data_quality_contract_runs` (the append-only audit trail)
and optionally to `data_quality_contracts` (registry sync). No loan, score,
settlement, or reconciliation row is ever written or modified.

A failing run never produces partial financial writes. `assertNoBlockingFailures`
throws before any report payload is generated, so there is no partial export.

## Persistence

### `data_quality_contracts`

Stores the static registry. One row per contract name, updated on each
`syncRegistry()` call via `ON CONFLICT DO UPDATE`. Columns: `contract_name`,
`table_name`, `check_type`, `severity`, `config` (JSONB with description),
`enabled`, `created_at`.

### `data_quality_contract_runs`

Append-only audit trail. One row per contract per run, guarded by an
immutability trigger (`data_quality_contract_runs_guard`) that blocks `UPDATE`
and `DELETE`. Columns: `contract_name` (FK), `run_id` (UUID shared across
all contracts in one `run()` call), `passed`, `violation_count`, `detail`,
`checked_at`.

## API

Three admin-only endpoints, all requiring a JWT with the `admin` role.

### GET /api/v1/admin/data-quality/contracts

Returns `200` when all critical contracts pass, `503` when any critical
contract has a failing latest result. The `registryDigest` is a stable SHA-256
of all contract names, check types, and severities.

**Response (200):**
```json
{
  "success": true,
  "data": {
    "registryDigest": "<sha256 hex>",
    "contractCount": 15,
    "anyFailingCritical": false,
    "contracts": [
      {
        "name": "loan_history.principal_amount.range",
        "table": "loan_history",
        "checkType": "range",
        "severity": "critical",
        "description": "principal_amount must be a positive integer number of stroops…",
        "blocksReportTypes": ["protocol_stats"],
        "latestRun": {
          "runId": "<uuid>",
          "passed": true,
          "violationCount": 0,
          "detail": "loan_history.principal_amount.range OK",
          "checkedAt": "2026-06-15T12:00:00.000Z"
        }
      }
    ]
  }
}
```

**Failures:** `401` missing JWT, `403` non-admin, `503` critical contract failing.

### POST /api/v1/admin/data-quality/contracts/run

Runs all contracts (or a named subset), persists results, returns the report.

**Request (optional):**
```json
{ "contractNames": ["loan_history.principal_amount.range"] }
```

**Response (200 — all pass):**
```json
{
  "success": true,
  "data": {
    "runId": "<uuid>",
    "checkedAt": "2026-06-15T12:00:00.000Z",
    "passed": true,
    "criticalFailures": 0,
    "warnings": 0,
    "results": [{ "contractName": "…", "passed": true, "violationCount": 0, "detail": "… OK" }]
  }
}
```

**Failures:** `400` invalid `contractNames`, `401` missing JWT, `403` non-admin,
`503` critical failure.

### GET /api/v1/admin/data-quality/contracts/{name}

Returns the static definition and paginated run history (default 50, max 200).

**Failures:** `401` missing JWT, `403` non-admin, `404` unknown contract name.

## Adding a new contract

1. Add a `ContractDefinition` entry to `DATA_QUALITY_CONTRACTS` in
   `backend/src/services/dataQualityContractService.ts`.
2. Embed the name in the SQL as `/* dqc:<name> */`.
3. Set `severity: 'critical'` only when violations must block regulated reports.
4. Add affected report types to `blocksReportTypes` only for critical contracts.
5. Write a targeted Jest test using the `routeQueries` helper.
6. Update this document and `docs/api-reference.md`.
7. `syncRegistry()` runs at startup to persist the new entry.

## Explicit assumptions

- Contracts validate projections in the read database. The Stellar ledger
  remains the ultimate authority; a passing contract does not substitute
  for on-chain verification.
- All amount checks use SQL `<> trunc(column)` integer arithmetic — no
  floating-point comparisons are ever made.
- Freshness checks use `NOW()`. The ledger freshness threshold (default 10 min)
  is intentionally wider than the clock-skew alert threshold (2 s) to avoid
  false positives from minor drift.
- Empty tables pass all contracts (zero rows = zero violations). Minimum-row
  validation is handled by `restoreConsistencyChecker` independently.
- Multiple concurrent runs produce distinct `runId` values and independent
  rows in `data_quality_contract_runs`.

## Compatibility and migration

- `backend/migrations/1815000000000_data-quality-contracts.js` creates two
  new tables. No existing financial table is altered.
- The immutability trigger blocks `UPDATE` and `DELETE` on
  `data_quality_contract_runs` so the audit trail cannot be retroactively altered.
- The three new admin endpoints are additive. All existing admin, analytics,
  and statement endpoints are unaffected.
