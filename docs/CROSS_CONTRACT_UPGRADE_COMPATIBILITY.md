# Cross-Contract Mixed-Version Upgrade Compatibility Matrix (#715)

This document defines supported mixed-version combinations, migration ordering, rollback boundaries, and event decoding guarantees across `multisig_governance`, `remittance_nft`, `lending_pool`, and `loan_manager`.

## Supported Upgrade Ordering

1. **`multisig_governance`** (governance timelock & signer set) — upgrade first; preserves pending proposal storage.
2. **`remittance_nft`** (borrower score & collateral NFT) — upgrade second; backwards-compatible with `loan_manager` v1 and v2.
3. **`lending_pool`** (liquidity shares & solvency accounting) — upgrade third; preserves share pricing and `pool_balance` / `get_total_outstanding` interfaces.
4. **`loan_manager`** (loan origination, repayment & lazy `LoanV1 -> Loan` migration) — upgrade last; reads both v1 and v2 loan storage layouts via `LoanMigrations::load_loan`.

## Rollback Boundaries

- **Pre-execution (scheduled upgrade)**: Cancel via `UpgradeProxy::cancel_upgrade` before the 48-hour timelock elapses; zero storage schema changes occur.
- **Post-WASM swap, pre-`migrate()`**: `loan_manager` lazily migrates `LoanV1` records on read without corrupting unmigrated records; reverting WASM remains safe before `migrate()` writes v2-only fields.
- **Post-`migrate()`**: Once `STORAGE_SCHEMA_VERSION` is stamped and new v2 loans carry `extension_count` / `term_ledgers`, rollback requires a forward-compatible patch release rather than downgrading to v1 WASM.

Machine-readable compatibility fixtures used by deployment automation live in [`docs/fixtures/upgrade-compatibility-matrix.v1.json`](./fixtures/upgrade-compatibility-matrix.v1.json).
