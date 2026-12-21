# Loan collateral accounting

Collateral is escrowed in the same token used for the loan. The contract's
`value_collateral` boundary therefore values one collateral unit as one debt
unit; collateral health calculations do not consume an oracle quote, so there
is no stale-oracle valuation path to accept or reject.

`repay` updates principal, interest, and fee balances but leaves collateral
unchanged while the loan remains `Approved`. The only normal repayment path
that returns collateral is the atomic transition to `Repaid`; it zeroes the
stored collateral before transferring the complete balance. A failed transfer
rolls back the storage update and events with the transaction.

The health check avoids rounded-ratio comparison by using checked
cross-multiplication. The display ratio is separately rounded down. Refinancing
may return collateral only in proportion to principal returned, rounded down,
and validates the remaining collateral against the new principal before any
state is committed.

`loan_manager/src/formal_verification.rs` exercises one-unit repayment
boundaries, repeated partial payments in both orders, escrow conservation, and
full payoff release. Every intermediate approved state must retain the full
collateral balance; terminal repayment must leave no collateral in escrow.
