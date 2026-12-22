//! Formal verification of `loan_manager` safety invariants.
//!
//! The fuzz suite (`contracts/fuzz/fuzz_targets/loan_manager_fuzz.rs`) explores
//! random call sequences looking for panics. This module complements it by
//! pinning down the *state invariants* that must hold after every supported
//! operation, expressed as concrete, deterministic assertions over real
//! contract state (pool balances, collateral ledger, outstanding totals,
//! per-loan accounting). Each test is an executable proof obligation:
//!
//!   INV-1  A disbursed loan never removes more than the pool actually holds.
//!   INV-2  `get_total_outstanding` equals the sum of active loan principal.
//!   INV-3  Collateral is accounted exactly and never mixes with liquidity.
//!   INV-4  Repayment monotonically reduces debt and never over-credits.
//!   INV-5  Accrued interest / late fees are non-negative at every ledger time.
//!   INV-6  Credit score is always non-negative.
//!   INV-7  Requests above `max_loan_amount` are rejected up-front.
//!   INV-8  Interest equals the closed-form formula, remainder carried exactly.
//!
//! CI runs this module as a dedicated gate (see the "Formal verification"
//! step in `.github/workflows/ci.yml`).

use crate::{LoanError, LoanManager, LoanManagerClient, LoanStatus};
use lending_pool::{LendingPool, LendingPoolClient};
use remittance_nft::{RemittanceNFT, RemittanceNFTClient};
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::token::{Client as TokenClient, StellarAssetClient};
use soroban_sdk::{Address, BytesN, Env, String};
use std::vec::Vec;

const TERM: u32 = 17_280;

/// Deploys NFT + LendingPool + LoanManager wired together, mirroring the
/// production initialization path used by the integration test-suite.
fn setup<'a>(
    env: &Env,
) -> (
    LoanManagerClient<'a>,
    RemittanceNFTClient<'a>,
    Address,
    Address,
) {
    env.mock_all_auths_allowing_non_root_auth();

    let admin = Address::generate(env);

    let nft_id = env.register(RemittanceNFT, ());
    let nft = RemittanceNFTClient::new(env, &nft_id);
    nft.initialize(&admin);

    let token_admin = Address::generate(env);
    let token_contract = env.register_stellar_asset_contract_v2(token_admin);
    let token = token_contract.address();

    let pool_id = env.register(LendingPool, ());
    let pool = LendingPoolClient::new(env, &pool_id);
    pool.initialize(&admin);

    let manager_id = env.register(LoanManager, ());
    let manager = LoanManagerClient::new(env, &manager_id);
    nft.authorize_minter(&manager_id);
    manager.initialize(&nft_id, &pool_id, &token, &admin);
    nft.set_min_repayment_amount(&0);

    (manager, nft, pool.address, token)
}

fn borrower_with_score(env: &Env, nft: &RemittanceNFTClient, score: u32) -> Address {
    let borrower = Address::generate(env);
    let history_hash = BytesN::from_array(env, &[0u8; 32]);
    let mut commitment = [0u8; 32];
    commitment[0] = 1;
    nft.mint(
        &borrower,
        &score,
        &history_hash,
        &String::from_str(env, "ipfs://QmTest"),
        &BytesN::from_array(env, &commitment),
        &None,
    );
    borrower
}

fn mint(env: &Env, token: &Address, to: &Address, amount: i128) {
    StellarAssetClient::new(env, token).mint(to, &amount);
}

/// Fund the lending pool through its deposit entry point so both the token
/// balance and `total_deposits` accounting stay in sync (required by the
/// utilization-ceiling check in `approve_loan`).
fn fund_pool(env: &Env, pool: &Address, token: &Address, amount: i128) {
    let provider = Address::generate(env);
    mint(env, token, &provider, amount);
    let pool_client = LendingPoolClient::new(env, pool);
    pool_client.deposit(&provider, token, &amount, &0);
}

// INV-1: the pool can never pay out more than it holds. An approval that would
// overdraw the pool must be rejected, and every successful approval reduces the
// pool balance by *exactly* the loan principal.
#[test]
fn inv1_disbursed_loan_never_exceeds_pool_balance() {
    let env = Env::default();
    let (manager, nft, pool, token) = setup(&env);
    let token_client = TokenClient::new(&env, &token);
    fund_pool(&env, &pool, &token, 10_000);
    let borrower = borrower_with_score(&env, &nft, 650);

    let ok_loan = manager.request_loan(&borrower, &4_000, &TERM);
    manager.approve_loan(&ok_loan);

    // Pool balance moved by exactly the principal, never more.
    assert_eq!(token_client.balance(&pool), 6_000);
    assert_eq!(manager.get_loan(&ok_loan).amount, 4_000);

    // A second loan that exceeds the remaining 6_000 of liquidity is refused,
    // leaving pool state untouched.
    let over_loan = manager.request_loan(&borrower, &9_000, &TERM);
    assert_eq!(
        manager.try_approve_loan(&over_loan),
        Err(Ok(LoanError::InsufficientPoolLiquidity))
    );
    assert_eq!(token_client.balance(&pool), 6_000);
    assert_eq!(manager.get_loan(&over_loan).status, LoanStatus::Pending);
}

// INV-2: reported total outstanding is exactly the sum of active loan principal.
#[test]
fn inv2_total_outstanding_equals_sum_of_active_principal() {
    let env = Env::default();
    let (manager, nft, pool, token) = setup(&env);
    fund_pool(&env, &pool, &token, 20_000);

    let a = borrower_with_score(&env, &nft, 700);
    let b = borrower_with_score(&env, &nft, 700);

    assert_eq!(manager.get_total_outstanding(&token), 0);

    let loan_a = manager.request_loan(&a, &3_000, &TERM);
    manager.approve_loan(&loan_a);
    assert_eq!(manager.get_total_outstanding(&token), 3_000);

    let loan_b = manager.request_loan(&b, &5_000, &TERM);
    manager.approve_loan(&loan_b);

    let expected = manager.get_loan(&loan_a).amount + manager.get_loan(&loan_b).amount;
    assert_eq!(manager.get_total_outstanding(&token), expected);
    assert_eq!(expected, 8_000);
    // Outstanding can never exceed what the pool was funded with.
    assert!(manager.get_total_outstanding(&token) <= 20_000);
}

// INV-3: collateral is tracked exactly and is additive to the manager balance;
// it is never conflated with disbursement liquidity.
#[test]
fn inv3_collateral_is_accounted_exactly() {
    let env = Env::default();
    let (manager, nft, pool, token) = setup(&env);
    let token_client = TokenClient::new(&env, &token);
    fund_pool(&env, &pool, &token, 20_000);
    let borrower = borrower_with_score(&env, &nft, 650);
    mint(&env, &token, &borrower, 5_000);

    let loan_id = manager.request_loan(&borrower, &1_000, &TERM);
    manager.approve_loan(&loan_id);

    let manager_balance_before = token_client.balance(&manager.address);
    let borrower_balance_before = token_client.balance(&borrower);

    manager.deposit_collateral(&loan_id, &300);

    assert_eq!(manager.get_collateral(&loan_id), 300);
    assert_eq!(
        token_client.balance(&manager.address),
        manager_balance_before + 300
    );
    assert_eq!(
        token_client.balance(&borrower),
        borrower_balance_before - 300
    );
    assert_eq!(manager.get_loan(&loan_id).collateral_amount, 300);
}

// INV-4: repayment only ever moves accounting in the safe direction -- principal
// paid rises, stays positive, and never exceeds the borrowed amount; a fully
// repaid loan settles and releases its collateral.
#[test]
fn inv4_repayment_monotonically_reduces_debt() {
    let env = Env::default();
    let (manager, nft, pool, token) = setup(&env);
    let borrower = borrower_with_score(&env, &nft, 600);
    fund_pool(&env, &pool, &token, 20_000);
    mint(&env, &token, &borrower, 20_000);

    let loan_id = manager.request_loan(&borrower, &1_000, &TERM);
    manager.approve_loan(&loan_id);
    manager.deposit_collateral(&loan_id, &200);

    env.ledger()
        .set_sequence_number(env.ledger().sequence() + 2_000);

    manager.repay(&borrower, &loan_id, &500);
    let mid = manager.get_loan(&loan_id);
    assert!(mid.principal_paid > 0, "principal paid must advance");
    assert!(
        mid.principal_paid <= mid.amount,
        "cannot repay more principal than borrowed"
    );
    assert!(mid.interest_paid >= 0);
    assert_eq!(mid.status, LoanStatus::Approved);

    let remaining = mid.amount + mid.accrued_interest + mid.accrued_late_fee
        - mid.principal_paid
        - mid.interest_paid
        - mid.late_fee_paid;
    manager.repay(&borrower, &loan_id, &remaining);

    let done = manager.get_loan(&loan_id);
    assert_eq!(done.status, LoanStatus::Repaid);
    assert!(done.principal_paid <= done.amount);
    // Collateral is returned once the debt is cleared.
    assert_eq!(manager.get_collateral(&loan_id), 0);
}

// Partial payments in opposite orders must not release any escrowed collateral.
// The collateral is returned only when the authoritative loan state is Repaid.
#[test]
fn inv9_partial_repayment_preserves_collateral_across_payment_orderings() {
    let env = Env::default();
    let (manager, nft, pool, token) = setup(&env);
    let token_client = TokenClient::new(&env, &token);
    fund_pool(&env, &pool, &token, 20_000);
    let borrower = borrower_with_score(&env, &nft, 700);
    mint(&env, &token, &borrower, 20_000);
    manager.set_min_repayment_amount(&1);

    let first = manager.request_loan(&borrower, &1_000, &TERM);
    manager.approve_loan(&first);
    manager.deposit_collateral(&first, &200);
    let second = manager.request_loan(&borrower, &1_000, &TERM);
    manager.approve_loan(&second);
    manager.deposit_collateral(&second, &200);
    let escrowed_before_repayments = token_client.balance(&manager.address);
    assert_eq!(escrowed_before_repayments, 400);

    env.ledger().set_sequence_number(2_000);
    for (loan_id, payments) in [(first, [1, 100]), (second, [100, 1])] {
        // After the first loan settles its collateral is released, so only the
        // still-open loan's collateral remains escrowed during the second pass.
        let expected_escrow = if loan_id == first { 400 } else { 200 };
        for payment in payments {
            manager.repay(&borrower, &loan_id, &payment);
            assert_eq!(manager.get_loan(&loan_id).status, LoanStatus::Approved);
            assert_eq!(manager.get_collateral(&loan_id), 200);
            assert_eq!(token_client.balance(&manager.address), expected_escrow);
        }

        let loan = manager.get_loan(&loan_id);
        let remaining_debt = loan.amount + loan.accrued_interest + loan.accrued_late_fee
            - loan.principal_paid
            - loan.interest_paid
            - loan.late_fee_paid;
        manager.repay(&borrower, &loan_id, &remaining_debt);
        assert_eq!(manager.get_loan(&loan_id).status, LoanStatus::Repaid);
        assert_eq!(manager.get_collateral(&loan_id), 0);
    }

    assert_eq!(token_client.balance(&manager.address), 0);
}

// INV-5: interest and late-fee accumulators are non-negative at any ledger time,
// including far in the future where naive accrual maths tends to overflow or
// wrap.
#[test]
fn inv5_accrued_amounts_never_negative() {
    let env = Env::default();
    let (manager, nft, pool, token) = setup(&env);
    fund_pool(&env, &pool, &token, 20_000);
    let borrower = borrower_with_score(&env, &nft, 700);

    let loan_id = manager.request_loan(&borrower, &2_000, &TERM);
    manager.approve_loan(&loan_id);

    for delta in [0u32, 1, TERM, TERM * 10, TERM * 20] {
        env.ledger().set_sequence_number(delta);
        let loan = manager.get_loan(&loan_id);
        assert!(loan.accrued_interest >= 0, "accrued interest went negative");
        assert!(loan.accrued_late_fee >= 0, "accrued late fee went negative");
        assert!(
            loan.interest_residual >= 0,
            "interest residual went negative"
        );
        assert!(loan.principal_paid >= 0 && loan.interest_paid >= 0);
    }
}

// INV-6: the credit score exposed to the loan manager is always non-negative.
#[test]
fn inv6_credit_score_non_negative() {
    let env = Env::default();
    let (_manager, nft, _pool, _token) = setup(&env);
    let borrower = borrower_with_score(&env, &nft, 500);
    assert_eq!(nft.get_score(&borrower), 500);
}

// INV-7: the `max_loan_amount` ceiling is enforced at request time, before any
// pool state is touched.
#[test]
fn inv7_requests_above_max_are_rejected() {
    let env = Env::default();
    let (manager, nft, pool, token) = setup(&env);
    fund_pool(&env, &pool, &token, 1_000_000);
    let borrower = borrower_with_score(&env, &nft, 750);

    manager.set_max_loan_amount(&5_000);
    assert_eq!(
        manager.try_request_loan(&borrower, &6_000, &TERM),
        Err(Ok(LoanError::InvalidAmount))
    );

    // The boundary value is still accepted.
    let ok = manager.request_loan(&borrower, &5_000, &TERM);
    assert_eq!(manager.get_loan(&ok).amount, 5_000);
}

// INV-8: interest is exactly floor(principal * rate_bps * elapsed / (10_000 * term)),
// with the sub-unit remainder carried in `interest_residual` so that no value is
// lost or created.
#[test]
fn inv8_interest_calculation_is_exact() {
    let env = Env::default();
    let (manager, nft, pool, token) = setup(&env);
    fund_pool(&env, &pool, &token, 20_000);
    let borrower = borrower_with_score(&env, &nft, 700);

    // Start from a non-zero ledger so `last_interest_ledger` is set to a real
    // timestamp rather than the zero sentinel.
    env.ledger().set_sequence_number(1);
    let loan_id = manager.request_loan(&borrower, &10_000, &TERM);
    manager.approve_loan(&loan_id);

    let start = manager.get_loan(&loan_id);
    let rate = start.interest_rate_bps as i128;
    let precision: i128 = 1_000_000;
    let denominator = 10_000i128 * TERM as i128;

    for elapsed in [1u32, 777, 5_000] {
        env.ledger()
            .set_sequence_number(start.last_interest_ledger + elapsed);
        let loan = manager.get_loan(&loan_id);
        let scaled = 10_000i128 * rate * elapsed as i128 * precision / denominator;
        assert_eq!(loan.accrued_interest, scaled / precision);
        assert_eq!(loan.interest_residual, scaled % precision);
    }
}

// ---------------------------------------------------------------------------
// State-machine exhaustiveness (issue #746)
// ---------------------------------------------------------------------------
//
// The macro below declares the complete, machine-readable transition table:
// every `(from_state, entry_point, to_state)` outcome that a successful call to
// the loan manager may produce. It is the Rust counterpart of the loan
// lifecycle diagram in `docs/domain-state-machines.md`.
//
// `state_machine_table_matches_documented_diagram` compares the two directions
// of this table against the markdown diagram, so adding, removing or renaming
// any transition without updating the document is a `cargo test` failure.
// `every_declared_transition_executes_and_reaches_its_target_state` and
// `state_machine_matrix_has_no_undeclared_transitions_and_terminals_are_final`
// then execute the contract itself and fail on any unguarded entry point or any
// terminal-state escape.

macro_rules! loan_state_machine {
    ($( $from:ident -- $entry:literal --> $to:ident, )*) => {
        /// Every legal `(from_state, entry_point, to_state)` triple.
        ///
        /// A successful entry point always leaves the loan in the `to_state`
        /// listed for its current `from_state`. Entry points that reject the
        /// call are, by construction, absent from this table.
        pub const LOAN_TRANSITIONS: &[(LoanStatus, &str, LoanStatus)] = &[
            $( (LoanStatus::$from, $entry, LoanStatus::$to), )*
        ];
    };
}

loan_state_machine! {
    Pending -- "approve_loan" --> Approved,
    Pending -- "reject_loan" --> Rejected,
    Pending -- "cancel_loan" --> Cancelled,
    Approved -- "repay" --> Approved,
    Approved -- "repay" --> Repaid,
    Approved -- "deposit_collateral" --> Approved,
    Approved -- "extend_loan" --> Approved,
    Approved -- "refinance_loan" --> Approved,
    Approved -- "check_default" --> Defaulted,
    Approved -- "check_defaults" --> Defaulted,
    Approved -- "liquidate" --> Liquidated,
    Repaid -- "release_collateral" --> Repaid,
    Defaulted -- "check_default" --> Defaulted,
}

/// All `LoanStatus` variants in the on-chain state machine. Every variant must
/// have at least one documented transition or be classified as terminal below.
pub const ALL_LOAN_STATES: [LoanStatus; 7] = [
    LoanStatus::Pending,
    LoanStatus::Approved,
    LoanStatus::Repaid,
    LoanStatus::Defaulted,
    LoanStatus::Liquidated,
    LoanStatus::Cancelled,
    LoanStatus::Rejected,
];

/// Terminal states may never be re-entered or left once reached. The only
/// successful call permitted on a terminal loan is a documented no-op self-loop
/// (`release_collateral` on `Repaid`, idempotent `check_default` on `Defaulted`)
/// that leaves the status unchanged.
pub const TERMINAL_LOAN_STATES: [LoanStatus; 5] = [
    LoanStatus::Repaid,
    LoanStatus::Defaulted,
    LoanStatus::Liquidated,
    LoanStatus::Cancelled,
    LoanStatus::Rejected,
];

const fn state_eq(a: &LoanStatus, b: &LoanStatus) -> bool {
    matches!(
        (a, b),
        (&LoanStatus::Pending, &LoanStatus::Pending)
            | (&LoanStatus::Approved, &LoanStatus::Approved)
            | (&LoanStatus::Repaid, &LoanStatus::Repaid)
            | (&LoanStatus::Defaulted, &LoanStatus::Defaulted)
            | (&LoanStatus::Liquidated, &LoanStatus::Liquidated)
            | (&LoanStatus::Cancelled, &LoanStatus::Cancelled)
            | (&LoanStatus::Rejected, &LoanStatus::Rejected)
    )
}

#[allow(dead_code)]
const fn str_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut i = 0;
    while i < a.len() {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

#[allow(dead_code)]
const fn transitions_are_unique() -> bool {
    let mut i = 0;
    while i < LOAN_TRANSITIONS.len() {
        let mut j = i + 1;
        while j < LOAN_TRANSITIONS.len() {
            let (a_from, a_entry, a_to) = &LOAN_TRANSITIONS[i];
            let (b_from, b_entry, b_to) = &LOAN_TRANSITIONS[j];
            if state_eq(a_from, b_from) && str_eq(a_entry, b_entry) && state_eq(a_to, b_to) {
                return false;
            }
            j += 1;
        }
        i += 1;
    }
    true
}

#[allow(dead_code)]
const fn terminal_states_are_unique() -> bool {
    let mut i = 0;
    while i < TERMINAL_LOAN_STATES.len() {
        let mut j = i + 1;
        while j < TERMINAL_LOAN_STATES.len() {
            if state_eq(&TERMINAL_LOAN_STATES[i], &TERMINAL_LOAN_STATES[j]) {
                return false;
            }
            j += 1;
        }
        i += 1;
    }
    true
}

// Compile-time obligations: the table has the exact expected shape, contains no
// duplicate triples, and classifies every terminal state at most once.
const _: () = assert!(LOAN_TRANSITIONS.len() == 13);
const _: () = assert!(ALL_LOAN_STATES.len() == 7);
const _: () = assert!(TERMINAL_LOAN_STATES.len() == 5);
const _: () = assert!(transitions_are_unique());
const _: () = assert!(terminal_states_are_unique());

fn loan_status_name(status: &LoanStatus) -> &'static str {
    match status {
        LoanStatus::Pending => "Pending",
        LoanStatus::Approved => "Approved",
        LoanStatus::Repaid => "Repaid",
        LoanStatus::Defaulted => "Defaulted",
        LoanStatus::Liquidated => "Liquidated",
        LoanStatus::Cancelled => "Cancelled",
        LoanStatus::Rejected => "Rejected",
    }
}

fn table_contains(from: &LoanStatus, entry: &str, to: &LoanStatus) -> bool {
    LOAN_TRANSITIONS
        .iter()
        .any(|(f, e, t)| state_eq(f, from) && *e == entry && state_eq(t, to))
}

fn is_terminal(status: &LoanStatus) -> bool {
    TERMINAL_LOAN_STATES
        .iter()
        .any(|terminal| state_eq(terminal, status))
}

const DOMAIN_DOC: &str = include_str!("../../../docs/domain-state-machines.md");

/// Parse `From --> To: trigger()` lines from the loan-lifecycle mermaid diagram.
fn documented_loan_transitions() -> Vec<(&'static str, &'static str, &'static str)> {
    let section_start = DOMAIN_DOC
        .find("## Loan lifecycle")
        .expect("loan lifecycle section missing from docs/domain-state-machines.md");
    let section = &DOMAIN_DOC[section_start..];
    let mermaid_start = section
        .find("```mermaid")
        .expect("loan lifecycle diagram missing");
    let body_start = mermaid_start + "```mermaid".len();
    let body_end = section[body_start..]
        .find("```")
        .expect("unterminated loan lifecycle diagram");
    let body = &section[body_start..body_start + body_end];

    let mut transitions = Vec::new();
    for raw_line in body.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line == "stateDiagram-v2" {
            continue;
        }
        let Some((left, right)) = line.split_once("-->") else {
            continue;
        };
        let from = left.trim();
        let (to_part, trigger) = match right.split_once(':') {
            Some((to, trigger)) => (to, Some(trigger)),
            None => (right, None),
        };
        let to = to_part.trim();
        if from == "[*]" || to == "[*]" {
            continue;
        }
        let entry = trigger
            .expect("diagram transition missing trigger after ':'")
            .trim()
            .split('(')
            .next()
            .expect("empty trigger")
            .trim();
        transitions.push((from, entry, to));
    }
    transitions
}

#[test]
fn state_machine_table_matches_documented_diagram() {
    let documented = documented_loan_transitions();
    assert_eq!(
        documented.len(),
        LOAN_TRANSITIONS.len(),
        "loan lifecycle diagram has {} transitions but LOAN_TRANSITIONS has {}",
        documented.len(),
        LOAN_TRANSITIONS.len()
    );

    for (from, entry, to) in &documented {
        let present = LOAN_TRANSITIONS.iter().any(|(f, e, t)| {
            loan_status_name(f) == *from && *e == *entry && loan_status_name(t) == *to
        });
        assert!(
            present,
            "diagram transition {from} --{entry}--> {to} is missing from LOAN_TRANSITIONS"
        );
    }

    for (from, entry, to) in LOAN_TRANSITIONS.iter() {
        let from_name = loan_status_name(from);
        let to_name = loan_status_name(to);
        let present = documented
            .iter()
            .any(|(f, e, t)| *f == from_name && *e == *entry && *t == to_name);
        assert!(
            present,
            "table transition {from_name} --{entry}--> {to_name} is missing from the loan lifecycle diagram"
        );
    }
}

const STATE_ENTRY_POINTS: [&str; 11] = [
    "approve_loan",
    "reject_loan",
    "cancel_loan",
    "repay",
    "check_default",
    "check_defaults",
    "liquidate",
    "extend_loan",
    "refinance_loan",
    "deposit_collateral",
    "release_collateral",
];

/// Build a fresh, fully funded contract set with one loan driven into `state`.
fn prepare_loan_in_state<'a>(
    env: &'a Env,
    state: &LoanStatus,
) -> (LoanManagerClient<'a>, Address, Address, u32) {
    let (manager, nft, pool, token) = setup(env);
    let borrower = borrower_with_score(env, &nft, 700);
    let liquidator = Address::generate(env);
    fund_pool(env, &pool, &token, 1_000_000);
    mint(env, &token, &borrower, 1_000_000);
    manager.set_min_repayment_amount(&0);

    let loan_id = manager.request_loan(&borrower, &1_000, &TERM);

    if state_eq(state, &LoanStatus::Approved) {
        manager.approve_loan(&loan_id);
        manager.deposit_collateral(&loan_id, &1_000);
    } else if state_eq(state, &LoanStatus::Repaid) {
        manager.approve_loan(&loan_id);
        manager.deposit_collateral(&loan_id, &1_000);
        manager.repay(&borrower, &loan_id, &1_000);
    } else if state_eq(state, &LoanStatus::Cancelled) {
        manager.cancel_loan(&borrower, &loan_id);
    } else if state_eq(state, &LoanStatus::Rejected) {
        manager.reject_loan(&loan_id, &String::from_str(env, "risk"));
    } else if state_eq(state, &LoanStatus::Defaulted) {
        manager.approve_loan(&loan_id);
        manager.deposit_collateral(&loan_id, &1_000);
        let due = manager.get_loan(&loan_id).due_date;
        let window = manager.get_default_window_ledgers();
        env.ledger().set_sequence_number(due + window + 1);
        manager.check_default(&loan_id);
    } else if state_eq(state, &LoanStatus::Liquidated) {
        manager.approve_loan(&loan_id);
        manager.deposit_collateral(&loan_id, &1_000);
        manager.liquidate(&liquidator, &loan_id);
    }

    let actual = manager.get_loan(&loan_id).status;
    assert!(
        state_eq(&actual, state),
        "fixture failed to prepare state {state:?}, got {actual:?}"
    );

    (manager, borrower, liquidator, loan_id)
}

/// Invoke one state-mutating entry point. `full_repay` selects the full-balance
/// repayment path; otherwise `repay` sends a partial amount.
fn invoke_state_entry(
    env: &Env,
    manager: &LoanManagerClient<'_>,
    borrower: &Address,
    liquidator: &Address,
    loan_id: u32,
    entry: &str,
    full_repay: bool,
) -> bool {
    match entry {
        "approve_loan" => manager.try_approve_loan(&loan_id).is_ok(),
        "reject_loan" => manager
            .try_reject_loan(&loan_id, &String::from_str(env, "risk"))
            .is_ok(),
        "cancel_loan" => manager.try_cancel_loan(borrower, &loan_id).is_ok(),
        "repay" => {
            let amount = if full_repay {
                let loan = manager.get_loan(&loan_id);
                loan.amount + loan.accrued_interest + loan.accrued_late_fee
                    - loan.principal_paid
                    - loan.interest_paid
                    - loan.late_fee_paid
            } else {
                1
            };
            manager.try_repay(borrower, &loan_id, &amount).is_ok()
        }
        "check_default" => manager.try_check_default(&loan_id).is_ok(),
        "check_defaults" => manager
            .try_check_defaults(&soroban_sdk::vec![env, loan_id])
            .is_ok(),
        "liquidate" => manager.try_liquidate(liquidator, &loan_id).is_ok(),
        "extend_loan" => manager.try_extend_loan(borrower, &loan_id, &100).is_ok(),
        "refinance_loan" => manager.try_refinance_loan(&loan_id, &1_000, &TERM).is_ok(),
        "deposit_collateral" => manager.try_deposit_collateral(&loan_id, &10).is_ok(),
        "release_collateral" => manager.try_release_collateral(&loan_id).is_ok(),
        other => panic!("unknown entry point {other}"),
    }
}

fn advance_past_default_window(env: &Env, manager: &LoanManagerClient<'_>, loan_id: u32) {
    let due = manager.get_loan(&loan_id).due_date;
    let window = manager.get_default_window_ledgers();
    env.ledger().set_sequence_number(due + window + 1);
}

#[test]
fn every_declared_transition_executes_and_reaches_its_target_state() {
    for (from, entry, to) in LOAN_TRANSITIONS.iter() {
        let env = Env::default();
        let (manager, borrower, liquidator, loan_id) = prepare_loan_in_state(&env, from);

        if state_eq(from, &LoanStatus::Approved)
            && (*entry == "check_default" || *entry == "check_defaults")
        {
            advance_past_default_window(&env, &manager, loan_id);
        }

        let full_repay = *entry == "repay" && state_eq(to, &LoanStatus::Repaid);
        let ok = invoke_state_entry(
            &env,
            &manager,
            &borrower,
            &liquidator,
            loan_id,
            entry,
            full_repay,
        );
        assert!(
            ok,
            "declared transition {:?} --{}--> {:?} was rejected by the contract",
            from, entry, to
        );

        let after = manager.get_loan(&loan_id).status;
        assert!(
            state_eq(&after, to),
            "declared transition {:?} --{}--> {:?} ended in {:?}",
            from,
            entry,
            to,
            after
        );
    }
}

#[test]
fn state_machine_matrix_has_no_undeclared_transitions_and_terminals_are_final() {
    for from in ALL_LOAN_STATES.iter() {
        for entry in STATE_ENTRY_POINTS.iter() {
            let env = Env::default();
            let (manager, borrower, liquidator, loan_id) = prepare_loan_in_state(&env, from);

            if state_eq(from, &LoanStatus::Approved)
                && (*entry == "check_default" || *entry == "check_defaults")
            {
                advance_past_default_window(&env, &manager, loan_id);
            }

            let ok = invoke_state_entry(
                &env,
                &manager,
                &borrower,
                &liquidator,
                loan_id,
                entry,
                false,
            );
            let after = manager.get_loan(&loan_id).status;

            if !state_eq(&after, from) {
                assert!(
                    ok,
                    "{:?} --{}--> {:?} changed state after a rejected call",
                    from, entry, after
                );
                assert!(
                    table_contains(from, entry, &after),
                    "undeclared transition {:?} --{}--> {:?}",
                    from,
                    entry,
                    after
                );
            } else if ok && !table_contains(from, entry, &after) {
                // `check_defaults` is a keeper batch call: it returns Ok(0)
                // when no loan in the batch is eligible, without changing state.
                assert_eq!(
                    *entry, "check_defaults",
                    "unexpected successful no-op {:?} --{}--> {:?}",
                    from, entry, after
                );
            }

            if is_terminal(from) {
                assert!(
                    state_eq(&after, from),
                    "terminal state {:?} was left via {} to {:?}",
                    from,
                    entry,
                    after
                );
            }
        }
    }
}
