# Analytics: Metrics, Warehouse, and Freshness

Closes #732, #733, #736.

---

## Overview

Three related analytics capabilities delivered in one pass:

| Issue | Capability | Service | Migration |
|-------|-----------|---------|-----------|
| #732 | Protocol-wide metric dictionary | `metricDictionaryService.ts` | `1820000000000` |
| #733 | Reconciled financial warehouse models | `financialWarehouseService.ts` | `1821000000000` |
| #736 | Data freshness tracking | `dataFreshnessTrackingService.ts` | `1822000000000` |

All services are additive: no existing table, API route, or event payload is
modified. Access control stays at the HTTP/GraphQL layer, which must require
the `analytics` or `admin` role before exposing any snapshot or report.

---

## #732 — Protocol-wide metric dictionary

### What it does

`metricDictionaryService.ts` maintains a frozen, in-process registry of every
business metric the protocol exposes. Each entry carries:

- `metricId` — stable `<category>.<name>` identifier.
- `owner` — team responsible for accuracy and uptime.
- `freshnessTarget` — ISO-8601 duration (e.g. `PT5M`).
- `unit` — typed enum (`stroops`, `count`, `bps`, `ratio`, …).
- `timeBasis` — `snapshot`, `period_total`, `period_rate`, `moving_window`.
- `aggregation` — `sum`, `count`, `avg`, `min`, `max`, `latest`, `rate`.
- `sourceTables` — authoritative DB tables backing the metric.
- `formula` — SQL fragment describing the derivation.
- `isFinancial` — flag gating exact-integer-amount enforcement.

### Authoritative sources used by the registry

- Loans — `loan_history` money columns (`NUMERIC(38,0)` integer stroops,
  constrained by migration `1802000000000_money_stroops_integer`).
- Payments — `LoanRepaid` rows in `contract_events` (`amount` is the live
  integer-stroop money column written by `eventIndexer.ts`).
- Pool positions — the `Deposit`, `Withdraw`, `EmergencyWithdraw`, and
  `YieldDistributed` rows in `contract_events`, the same authoritative stream
  consumed by `lenderDiversificationService` and `yieldHistoryService`.
- Remittances — `remittances.amount` (`NUMERIC(20,7)`); values stay exact
  scale-7 decimal strings and are never truncated to whole stroops.
- Scoring — `scores.user_id`, `scores.current_score`, `scores.updated_at`.
- Operations — `reconciliation_discrepancies` and `ledger_checkpoints`.

### Integrity checks (automated, run at module load)

| Check | Enforcement |
|-------|-------------|
| Duplicate `metricId` | `MetricRegistryIntegrityError`; module load fails |
| Duplicate display name within a category | same error path |
| `metricId` format | must match `<category>.<name>` |
| Non-empty `owner` | validated in code and by DB `CHECK` |
| ISO-8601 `freshnessTarget` | must start with `P` |
| Financial unit with `avg` aggregation | rejected — averages of exact amounts must be expressed as separate ratio metrics |
| `isFinancial=true` with non-financial unit | rejected |
| Financial unit with `isFinancial=false` | rejected |

### Key APIs

```ts
listMetrics(category?)            // all metrics or filtered by category
getMetric(metricId)                // throws structured 404 for unknown ids
checkUnitCompatibility(id, unit)   // explicit compatibility report
registrySummary()                  // counts, owners, categories
```

### Database

`analytics_metric_definitions` persists the registry with DB-level CHECKs
mirroring every service-side rule (unit/aggregation enums, financial-unit
consistency, ISO-8601 freshness targets). `analytics_metric_registry_syncs`
records each sync with a digest of the canonical metric-id list so drift
between the process and the database copy is detectable.

---

## #733 — Reconciled financial warehouse models

### What it does

`financialWarehouseService.ts` provides versioned fact and dimension snapshots
for four data classes:

- **Loans** — `getLoanFactSnapshot(from, to)`: per-loan rows with principal,
  principal paid, interest paid, status, corridor (latest remittance per
  borrower), and latest score (`scores.current_score` via `user_id`); plus
  status and corridor-default-rate aggregates.
- **Payments** — `getPaymentFactSnapshot(from, to)`: authoritative
  `LoanRepaid` events from `contract_events` with loan, borrower address,
  integer-stroop amount, ledger, and ledger-close timestamp.
- **Pool positions** — `getPoolPositionFactSnapshot()`: per-lender net
  deposits (`SUM(Deposit) − SUM(Withdraw + EmergencyWithdraw)`), accumulated
  `YieldDistributed` yield, pool identity from the event `contract_id`, and
  utilisation (`active loan principal / net deposits`, `null` — never 0 —
  when there are no deposits).
- **Remittances** — `getRemittanceFactSnapshot(from, to)`: per-row and
  per-corridor aggregates with exact scale-7 amounts.

Each snapshot embeds:

- **Lineage** — latest verified ledger from `ledger_checkpoints.range_end`,
  checkpoint status (`verified` / `suspect`, from the gap-detection column),
  DB snapshot timestamp, model version, and the source tables consulted.
- **Reconciliation result** — the warehouse aggregate compared against
  `warehouse_reconciliation_checkpoints`. Drift beyond
  `WAREHOUSE_MAX_DRIFT_STROOPS` (default `0`) throws
  `ReconciliationDriftError`; a missing checkpoint yields
  `reconciled: false` without throwing, so availability is preserved while
  lineage is explicitly marked unverified.

### Financial amount rules

- `contract_events.amount` and the `loan_history` money columns are
  `NUMERIC(38,0)` integer stroops; sums are read with `::text` and combined
  with `BigInt` in TypeScript.
- `remittances.amount` is `NUMERIC(20,7)`; totals remain exact decimal
  strings, and reconciliation converts both sides to BigInt at scale 7
  (`toScaledStroops`) so a single fractional stroop of drift is still
  detected.
- No `number`/float ever participates in a financial comparison.

### Database

- `warehouse_reconciliation_checkpoints` — authoritative per-data-class
  balance snapshots (`numeric(40,7)`, non-negative CHECK) written by the
  cross-contract reconciler or ledger-checkpoint job.
- `warehouse_fact_snapshots` — append-only audit log of every snapshot with
  its reconciliation outcome; a trigger blocks `UPDATE`/`DELETE`.

---

## #736 — Data freshness tracking

### What it does

`dataFreshnessTrackingService.ts` measures two stages per data class:

- **Source-to-projection (S→P)** — age of the newest projection row:
  `NOW() − MAX(write timestamp)` over `loan_history.updated_at`,
  `contract_events.created_at` (filtered to `LoanRepaid` for payments and to
  the four pool event types for pool positions), `remittances.created_at`,
  `scores.updated_at`, and verified `ledger_checkpoints.created_at`. When the
  writer stalls, this age grows past the objective and the class flips to
  stale.
- **Projection-to-API (P→A)** — worst in-projection write delay:
  `MAX(write ts − occurrence ts)`, where the occurrence timestamp is
  `ledger_closed_at` for events, `observed_at` for remittances, and
  `requested_at` for loans. This bounds how far behind the served view can be
  even while writes continue.

Measured classes: `loans`, `payments`, `pool_positions`, `remittances`,
`scores`, `ledger_checkpoints`.

Each measurement returns a `FreshnessReport` with one of four typed statuses:

| Status | Meaning |
|--------|---------|
| `fresh` | Both delays within objectives |
| `stale` | A delay exceeded its objective |
| `unavailable` | Table has no qualifying rows — **not** reported as zero lag |
| `error` | Measurement query failed; alert and investigate |

### Freshness objectives

| Data class | S→P max | P→A max |
|------------|---------|---------|
| `loans` | 300 s | 60 s |
| `payments` | 300 s | 60 s |
| `pool_positions` | 300 s | 60 s |
| `remittances` | 300 s | 60 s |
| `scores` | 3600 s | 300 s |
| `ledger_checkpoints` | 60 s | 30 s |

Objectives are version-locked in `FRESHNESS_TRACKING_VERSION`; changing them
is a documented SLO change requiring a version bump.

### Never misreporting unavailable data as zero

When a projection table has no qualifying rows, the SQL aggregates return
`NULL`. The service maps that to `delays: null` and
`status: 'unavailable'`; it is never coerced to a 0-second lag or `fresh`.
The persistence layer keeps lag columns `NULL` (not zero) for the same
reason.

### Key APIs

```ts
measureFreshness(dataClass)        // single class report; never throws
measureAllFreshness()              // all classes in parallel; never throws
listObjectives()                   // SLO definitions
persistReport(report)              // fail-open persistence
runAndPersistAll()                 // measure + persist; for cron jobs
getLatestPersistedMeasurements()   // last measurement per class
getMeasurementHistory(dataClass)   // bounded time-series per class
```

### Database

- `data_freshness_objectives` — persisted SLO definitions per data class.
- `data_freshness_measurements` — append-only time-series with status CHECKs
  limited to the four typed values; lag columns are nullable to preserve
  `unavailable` semantics; an immutability trigger blocks retroactive edits.

---

## Migration order

```
1820000000000_analytics-metric-dictionary.js
1821000000000_analytics-financial-warehouse.js
1822000000000_analytics-data-freshness.js
```

Each migration is additive and reversible via its `down` export. No existing
table is altered.

---

## Testing

Focused suites live in `backend/src/services/__tests__/`:

| File | Covers |
|------|--------|
| `metricDictionaryService.test.ts` | Registry load, duplicate detection, unit and financial-consistency checks, validation rules, boundary cases |
| `financialWarehouseService.test.ts` | All four fact snapshots, pool event-stream derivation, scale-7 exactness, reconciliation drift (including sub-stroop), suspect lineage, unavailable checkpoint, input validation |
| `dataFreshnessTrackingService.test.ts` | Fresh/stale/unavailable/error paths, status priority, persistence behaviour, input validation |

Run them with:

```sh
cd backend
npx jest --selectProjects unit \
  --testPathPattern="metricDictionaryService|financialWarehouseService|dataFreshnessTrackingService"
```
