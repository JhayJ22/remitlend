#![no_main]

//! Stateful fuzz target for `loan_manager` (issue #746).
//!
//! Drives a random sequence of real lifecycle entry points against a fully
//! initialised contract set and asserts two safety properties after every
//! step:
//!
//!   1. No call may panic the host or leave an inconsistent loan record.
//!   2. Terminal states (`Repaid`, `Defaulted`, `Liquidated`, `Cancelled`,
//!      `Rejected`) are final: once a loan reaches one of them, no later
//!      action in the sequence may change its status to another state or
//!      re-enter a terminal state.

use arbitrary::Arbitrary;
use lending_pool::{LendingPool, LendingPoolClient};
use libfuzzer_sys::fuzz_target;
use loan_manager::{LoanManager, LoanManagerClient, LoanStatus};
use remittance_nft::{RemittanceNFT, RemittanceNFTClient};
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::{Address, BytesN, Env, String};
use std::collections::HashMap;

const TERM: u32 = 17_280;
const STEPS: usize = 8;

#[derive(Arbitrary, Debug)]
struct FuzzInput {
    steps: [Step; STEPS],
}

#[derive(Arbitrary, Debug)]
struct Step {
    op: u8,
    loan_idx: u8,
    amount_seed: u16,
    extra_seed: u16,
}

fn is_terminal(status: &LoanStatus) -> bool {
    matches!(
        status,
        LoanStatus::Repaid
            | LoanStatus::Defaulted
            | LoanStatus::Liquidated
            | LoanStatus::Cancelled
            | LoanStatus::Rejected
    )
}

fn sorted_loan_ids(loans: &HashMap<u32, (Address, LoanStatus)>) -> Vec<u32> {
    let mut ids: Vec<u32> = loans.keys().copied().collect();
    ids.sort_unstable();
    ids
}

fuzz_target!(|input: FuzzInput| {
    let env = Env::default();
    env.mock_all_auths_allowing_non_root_auth();

    // ── Contract set-up (mirrors the integration test setup) ──────────────
    let admin = Address::generate(&env);

    let nft_id = env.register(RemittanceNFT, ());
    let nft = RemittanceNFTClient::new(&env, &nft_id);
    nft.initialize(&admin);

    let token_admin = Address::generate(&env);
    let token_contract = env.register_stellar_asset_contract_v2(token_admin);
    let token = token_contract.address();

    let pool_id = env.register(LendingPool, ());
    let pool = LendingPoolClient::new(&env, &pool_id);
    pool.initialize(&admin);

    // Seed the pool through its deposit entry point so both the token balance
    // and `total_deposits` accounting exist for utilization checks.
    let provider = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&provider, &10_000_000);
    pool.deposit(&provider, &token, &10_000_000, &0);

    let manager_id = env.register(LoanManager, ());
    let manager = LoanManagerClient::new(&env, &manager_id);
    nft.authorize_minter(&manager_id);
    manager.initialize(&nft_id, &pool_id, &token, &admin);
    nft.set_min_repayment_amount(&0);
    manager.set_min_repayment_amount(&0);

    // loan_id -> (borrower, last observed status)
    let mut loans: HashMap<u32, (Address, LoanStatus)> = HashMap::new();

    for step in input.steps.iter() {
        // Snapshot every terminal loan before the action so we can assert that
        // the action never moves it to another state afterwards.
        let terminal_before: Vec<(u32, LoanStatus)> = loans
            .iter()
            .filter(|(_, (_, status))| is_terminal(status))
            .map(|(id, (_, status))| (*id, status.clone()))
            .collect();

        // Advance the ledger in bounded increments so the default and
        // liquidation paths are reachable without expiring storage TTLs.
        let next_ledger = env.ledger().sequence().saturating_add(2_000);
        env.ledger().set_sequence_number(next_ledger);

        let ids = sorted_loan_ids(&loans);
        let target = if ids.is_empty() {
            None
        } else {
            Some(ids[(step.loan_idx as usize) % ids.len()])
        };

        match step.op % 11 {
            0 => {
                // request_loan: create a fresh funded borrower with a score in
                // the valid range [500, 850].
                let borrower = Address::generate(&env);
                let score = 500u32 + (step.amount_seed as u32 % 351);
                let history_hash = BytesN::from_array(&env, &[0u8; 32]);
                nft.mint(
                    &borrower,
                    &score,
                    &history_hash,
                    &String::from_str(&env, "ipfs://fuzz"),
                    &BytesN::from_array(&env, &[0u8; 32]),
                    &None,
                );
                StellarAssetClient::new(&env, &token).mint(&borrower, &100_000);

                let amount = 100i128 + (step.amount_seed as i128 % 10_000);
                if let Ok(loan_id) = manager.try_request_loan(&borrower, &amount, &TERM) {
                    loans.insert(loan_id, (borrower, LoanStatus::Pending));
                }
            }
            1 => {
                if let Some(loan_id) = target {
                    let _ = manager.try_approve_loan(&loan_id);
                }
            }
            2 => {
                if let Some(loan_id) = target {
                    let _ = manager.try_reject_loan(&loan_id, &String::from_str(&env, "fuzz"));
                }
            }
            3 => {
                if let Some(loan_id) = target {
                    if let Some((borrower, _)) = loans.get(&loan_id) {
                        let borrower = borrower.clone();
                        let _ = manager.try_cancel_loan(&borrower, &loan_id);
                    }
                }
            }
            4 => {
                if let Some(loan_id) = target {
                    if let Some((borrower, _)) = loans.get(&loan_id) {
                        let borrower = borrower.clone();
                        let amount = 1i128 + (step.amount_seed as i128 % 5_000);
                        let _ = manager.try_repay(&borrower, &loan_id, &amount);
                    }
                }
            }
            5 => {
                if let Some(loan_id) = target {
                    let _ = manager.try_check_default(&loan_id);
                }
            }
            6 => {
                if let Some(loan_id) = target {
                    let liquidator = Address::generate(&env);
                    let _ = manager.try_liquidate(&liquidator, &loan_id);
                }
            }
            7 => {
                if let Some(loan_id) = target {
                    let amount = 1i128 + (step.amount_seed as i128 % 500);
                    let _ = manager.try_deposit_collateral(&loan_id, &amount);
                }
            }
            8 => {
                if let Some(loan_id) = target {
                    if let Some((borrower, _)) = loans.get(&loan_id) {
                        let borrower = borrower.clone();
                        let extra = 1u32 + (step.extra_seed as u32 % 1_000);
                        let _ = manager.try_extend_loan(&borrower, &loan_id, &extra);
                    }
                }
            }
            9 => {
                if let Some(loan_id) = target {
                    let new_amount = 100i128 + (step.amount_seed as i128 % 5_000);
                    let _ = manager.try_refinance_loan(&loan_id, &new_amount, &TERM);
                }
            }
            _ => {
                if let Some(loan_id) = target {
                    let _ = manager.try_release_collateral(&loan_id);
                }
            }
        }

        // Refresh the observed status of every tracked loan.
        for (loan_id, (_, status)) in loans.iter_mut() {
            let current = manager.get_loan(loan_id);
            *status = current.status;
        }

        // Terminal-state finality: a loan that was terminal before this action
        // must still be in the same terminal state afterwards.
        for (loan_id, before) in terminal_before {
            let after = manager.get_loan(&loan_id).status;
            assert!(
                is_terminal(&after),
                "terminal state re-entered: loan {loan_id} left {before:?} for {after:?}"
            );
            assert!(
                after == before,
                "terminal state changed: loan {loan_id} moved {before:?} -> {after:?}"
            );
        }
    }
});
