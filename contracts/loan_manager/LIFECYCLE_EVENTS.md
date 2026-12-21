# Loan lifecycle events

## Versioned event envelope

Every successful loan lifecycle transition emits a supplemental
`LoanLifecycleV1` event. Its `LoanLifecycleEventV1` payload includes:

- `schema_version` (`1`) and the transition `action`
- loan id, borrower, and committed `LoanStatus`
- principal amount and the principal / interest / fee balances
- collateral remaining in escrow
- ledger sequence

Amounts use the loan token's canonical smallest unit, matching contract
storage. The event is emitted after state and token interactions succeed.
Failed or rolled-back calls therefore cannot leave a success-shaped lifecycle
event. Existing named events remain unchanged for compatibility; indexers can
adopt the versioned event independently.

## Transition coverage

| Entry point(s) | `LoanLifecycleV1.action` | Related legacy event |
| --- | --- | --- |
| `request_loan` | `requested` | `LoanRequested` |
| `approve_loan` | `approved` | `LoanApproved` |
| `repay` | `repaid` | `LoanRepaid` |
| `deposit_collateral` | `collateral_deposited` | `CollateralDeposited` |
| `release_collateral` | `collateral_released` | `CollateralReleased` |
| `cancel_loan` | `cancelled` | `LoanCancelled` |
| `reject_loan` | `rejected` | `LoanRejected` |
| `liquidate` | `liquidated` | `LoanLiquidated` |
| `check_default`, `check_defaults` | `defaulted` | `LoanDefaulted` |
| `refinance_loan` | `refinanced` | `LoanRefinanced` |
| `extend_loan` | `extended` | `LoanExtended` |
| `purge_loan` | `purged` | `LoanPurged` |

`release_collateral` emits a transition only when a positive collateral balance
is actually returned. Full repayment includes the post-release zero collateral
balance in its `repaid` event; the existing `CollateralReturned` event retains
its detailed transfer amount.

## Compatibility and tests

The versioned envelope is additive. Do not change the names or payload shapes
of existing events without a separately reviewed compatibility plan. Contract
tests assert the version, identity, status, accounting balances, collateral,
and absence of lifecycle events for a rejected repayment. Extend the coverage
table and focused tests together whenever a state-changing loan lifecycle
entry point is added.
