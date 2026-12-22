use crate::{Loan, LoanStatus, RiskParam};
use soroban_sdk::{contracttype, symbol_short, Address, Env, String, Symbol};

pub const LOAN_LIFECYCLE_EVENT_SCHEMA_VERSION: u32 = 1;

#[contracttype]
#[derive(Clone, Debug)]
pub struct LoanLifecycleEventV1 {
    pub schema_version: u32,
    pub action: Symbol,
    pub loan_id: u32,
    pub borrower: Address,
    pub status: LoanStatus,
    pub amount: i128,
    pub principal_paid: i128,
    pub interest_paid: i128,
    pub late_fee_paid: i128,
    pub accrued_interest: i128,
    pub accrued_late_fee: i128,
    pub collateral_amount: i128,
    pub ledger_sequence: u32,
}

pub fn loan_lifecycle_v1(
    env: &Env,
    action: Symbol,
    loan_id: u32,
    loan: &Loan,
    amount: i128,
) {
    env.events().publish(
        (Symbol::new(env, "LoanLifecycleV1"), loan_id),
        LoanLifecycleEventV1 {
            schema_version: LOAN_LIFECYCLE_EVENT_SCHEMA_VERSION,
            action,
            loan_id,
            borrower: loan.borrower.clone(),
            status: loan.status.clone(),
            amount,
            principal_paid: loan.principal_paid,
            interest_paid: loan.interest_paid,
            late_fee_paid: loan.late_fee_paid,
            accrued_interest: loan.accrued_interest,
            accrued_late_fee: loan.accrued_late_fee,
            collateral_amount: loan.collateral_amount,
            ledger_sequence: env.ledger().sequence(),
        },
    );
}

/// Canonical event schema version for `loan_manager` financial events (#711).
pub const EVENT_SCHEMA_MAJOR: u32 = 1;
pub const EVENT_SCHEMA_MINOR: u32 = 0;

/// Publish standardized versioned event schema envelope metadata (#711).
pub fn emit_envelope_meta(env: &Env, event_name: Symbol) {
    let topics = (Symbol::new(env, "EventSchemaV1"), event_name);
    env.events().publish(
        topics,
        (EVENT_SCHEMA_MAJOR, EVENT_SCHEMA_MINOR, env.ledger().sequence()),
    );
}

pub fn loan_requested(env: &Env, loan_id: u32, borrower: Address, amount: i128) {
    let topics = (Symbol::new(env, "LoanRequested"), loan_id, borrower);
    env.events().publish(topics, amount);
    emit_envelope_meta(env, Symbol::new(env, "LoanRequested"));
}

pub fn loan_approved(
    env: &Env,
    loan_id: u32,
    borrower: Address,
    interest_rate_bps: u32,
    term_ledgers: u32,
) {
    let topics = (Symbol::new(env, "LoanApproved"), loan_id, borrower);
    env.events()
        .publish(topics, (interest_rate_bps, term_ledgers));
    emit_envelope_meta(env, Symbol::new(env, "LoanApproved"));
}

pub fn loan_refinanced(
    env: &Env,
    loan_id: u32,
    borrower: Address,
    new_amount: i128,
    new_term: u32,
) {
    let topics = (Symbol::new(env, "LoanRefinanced"), loan_id, borrower);
    env.events().publish(topics, (new_amount, new_term));
}

pub fn loan_extended(
    env: &Env,
    loan_id: u32,
    borrower: Address,
    new_due_ledger: u32,
    fee_amount: i128,
    extension_count: u32,
) {
    let topics = (Symbol::new(env, "LoanExtended"), loan_id, borrower);
    env.events()
        .publish(topics, (new_due_ledger, fee_amount, extension_count));
}

pub fn loan_repaid(env: &Env, borrower: Address, loan_id: u32, amount: i128) {
    let topics = (Symbol::new(env, "LoanRepaid"), borrower, loan_id);
    env.events().publish(topics, amount);
}

pub fn loan_cancelled(env: &Env, borrower: Address, loan_id: u32) {
    let topics = (Symbol::new(env, "LoanCancelled"), borrower);
    env.events().publish(topics, loan_id);
}

pub fn loan_rejected(env: &Env, loan_id: u32, reason: String) {
    let topics = (Symbol::new(env, "LoanRejected"), loan_id);
    env.events().publish(topics, reason);
}

pub fn late_fee_charged(env: &Env, loan_id: u32, fee_amount: i128) {
    let topics = (Symbol::new(env, "LateFeeCharged"), loan_id);
    env.events().publish(topics, fee_amount);
}

pub fn min_score_updated(env: &Env, admin: Address, old_score: u32, new_score: u32) {
    let topics = (Symbol::new(env, "MinScoreUpdated"), admin);
    env.events().publish(topics, (old_score, new_score));
}

pub fn paused(env: &Env, paused_at_ledger: u32) {
    let topics = (Symbol::new(env, "Paused"),);
    env.events().publish(topics, paused_at_ledger);
}

pub fn unpaused(env: &Env, unpaused_at_ledger: u32) {
    let topics = (Symbol::new(env, "Unpaused"),);
    env.events().publish(topics, unpaused_at_ledger);
}

// pub fn min_score_updated(env: &Env, old_score: u32, new_score: u32) {
//     let topics = (Symbol::new(env, "MinScoreUpdated"),);
//     env.events().publish(topics, (old_score, new_score));
// }

pub fn interest_rate_updated(env: &Env, old_rate: u32, new_rate: u32) {
    let topics = (Symbol::new(env, "InterestRateUpdated"),);
    env.events().publish(topics, (old_rate, new_rate));
}

pub fn default_term_updated(env: &Env, old_term: u32, new_term: u32) {
    let topics = (Symbol::new(env, "DefaultTermUpdated"),);
    env.events().publish(topics, (old_term, new_term));
}

pub fn loan_defaulted(env: &Env, loan_id: u32, borrower: Address) {
    let topics = (Symbol::new(env, "LoanDefaulted"), loan_id);
    env.events().publish(topics, borrower);
}

pub fn term_limits_updated(env: &Env, min_term: u32, max_term: u32) {
    let topics = (Symbol::new(env, "TermLimitsUpdated"),);
    env.events().publish(topics, (min_term, max_term));
}

pub fn rate_oracle_updated(env: &Env, old_oracle: Option<Address>, new_oracle: Address) {
    let topics = (Symbol::new(env, "RateOracleUpdated"),);
    env.events().publish(topics, (old_oracle, new_oracle));
}

pub fn collateral_returned(env: &Env, borrower: Address, loan_id: u32, amount: i128) {
    let topics = (Symbol::new(env, "CollateralReturned"), borrower, loan_id);
    env.events().publish(topics, amount);
}

pub fn collateral_deposited(env: &Env, borrower: Address, loan_id: u32, amount: i128) {
    let topics = (Symbol::new(env, "CollateralDeposited"), borrower, loan_id);
    env.events().publish(topics, amount);
}

pub fn collateral_released(env: &Env, borrower: Address, loan_id: u32) {
    let topics = (Symbol::new(env, "CollateralReleased"), borrower, loan_id);
    env.events().publish(topics, ());
}

#[allow(dead_code)]
pub fn late_fee_rate_updated(env: &Env, admin: Address, old_rate: u32, new_rate: u32) {
    let topics = (Symbol::new(env, "LateFeeRateUpdated"), admin);
    env.events().publish(topics, (old_rate, new_rate));
}

pub fn grace_period_updated(env: &Env, admin: Address, old_ledgers: u32, new_ledgers: u32) {
    let topics = (Symbol::new(env, "GracePeriodUpdated"), admin);
    env.events().publish(topics, (old_ledgers, new_ledgers));
}

pub fn default_window_updated(env: &Env, admin: Address, old_ledgers: u32, new_ledgers: u32) {
    let topics = (Symbol::new(env, "DefaultWindowUpdated"), admin);
    env.events().publish(topics, (old_ledgers, new_ledgers));
}

pub fn max_loan_amount_updated(env: &Env, admin: Address, old_amount: i128, new_amount: i128) {
    let topics = (Symbol::new(env, "MaxLoanAmountUpdated"), admin);
    env.events().publish(topics, (old_amount, new_amount));
}

pub fn min_repayment_updated(env: &Env, admin: Address, old_amount: i128, new_amount: i128) {
    let topics = (Symbol::new(env, "MinRepaymentUpdated"), admin);
    env.events().publish(topics, (old_amount, new_amount));
}

pub fn max_loans_per_borrower_updated(env: &Env, admin: Address, old_max: u32, new_max: u32) {
    let topics = (Symbol::new(env, "MaxLoansPerBorrower"), admin);
    env.events().publish(topics, (old_max, new_max));
}

pub fn loan_approved_by_admin(env: &Env, admin: Address, loan_id: u32, borrower: Address) {
    let topics = (symbol_short!("LoanApprv"), admin);
    env.events().publish(topics, (loan_id, borrower));
}

pub fn collateral_liquidated(env: &Env, loan_id: u32, amount: i128) {
    let topics = (Symbol::new(env, "CollateralLiquidated"), loan_id);
    env.events().publish(topics, amount);
}

pub fn loan_liquidated(
    env: &Env,
    loan_id: u32,
    borrower: Address,
    liquidator: Address,
    debt_repaid: i128,
    liquidator_bonus: i128,
    borrower_refund: i128,
) {
    let topics = (
        Symbol::new(env, "LoanLiquidated"),
        loan_id,
        borrower,
        liquidator,
    );
    env.events()
        .publish(topics, (debt_repaid, liquidator_bonus, borrower_refund));
}

pub fn min_rate_bps_updated(env: &Env, admin: Address, old_rate: u32, new_rate: u32) {
    let topics = (Symbol::new(env, "MinRateBpsUpdated"), admin);
    env.events().publish(topics, (old_rate, new_rate));
}

pub fn max_rate_bps_updated(env: &Env, admin: Address, old_rate: u32, new_rate: u32) {
    let topics = (Symbol::new(env, "MaxRateBpsUpdated"), admin);
    env.events().publish(topics, (old_rate, new_rate));
}

pub fn risk_change_proposed(env: &Env, param: RiskParam, new_value: u32, eta_ledger: u32) {
    let topics = (Symbol::new(env, "RiskChangeProposed"), param);
    env.events().publish(topics, (new_value, eta_ledger));
}

pub fn risk_change_executed(env: &Env, param: RiskParam, old_value: u32, new_value: u32) {
    let topics = (Symbol::new(env, "RiskChangeExecuted"), param);
    env.events().publish(topics, (old_value, new_value));
}

pub fn risk_change_cancelled(env: &Env, param: RiskParam, cancelled_value: u32) {
    let topics = (Symbol::new(env, "RiskChangeCancelled"), param);
    env.events().publish(topics, cancelled_value);
}

pub fn loan_purged(env: &Env, loan_id: u32) {
    let topics = (Symbol::new(env, "LoanPurged"),);
    env.events().publish(topics, loan_id);
}
