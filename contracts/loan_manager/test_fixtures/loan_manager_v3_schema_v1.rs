//! Sanitized archived storage fixture for the LoanManager v3 / storage v1 layout.
//!
//! The snapshot uses generated test addresses and synthetic amounts; it contains
//! no live account data. `extension_count` and `term_ledgers` are intentionally
//! absent because they were introduced in storage schema v2.

use crate::{migration::LoanV1, LoanStatus};
use soroban_sdk::Address;
use std::vec::Vec;

const SNAPSHOT: &str = include_str!("loan_manager_v3_schema_v1.csv");

fn field(key: &str) -> &'static str {
    SNAPSHOT
        .lines()
        .find_map(|line| {
            line.strip_prefix(key)
                .and_then(|value| value.strip_prefix(','))
        })
        .unwrap_or_else(|| panic!("archived storage fixture is missing `{key}`"))
}

pub fn source_contract_version() -> u32 {
    field("source_contract_version")
        .parse()
        .expect("valid source contract version")
}

pub fn storage_schema_version() -> u32 {
    field("storage_schema_version")
        .parse()
        .expect("valid storage schema version")
}

pub fn omitted_fields() -> Vec<&'static str> {
    field("omitted_fields").split('|').collect()
}

pub fn archived_loan(borrower: Address) -> LoanV1 {
    LoanV1 {
        borrower,
        amount: field("loan.amount").parse().expect("valid amount"),
        collateral_amount: field("loan.collateral_amount")
            .parse()
            .expect("valid collateral amount"),
        principal_paid: field("loan.principal_paid")
            .parse()
            .expect("valid principal paid"),
        interest_paid: field("loan.interest_paid")
            .parse()
            .expect("valid interest paid"),
        accrued_interest: field("loan.accrued_interest")
            .parse()
            .expect("valid accrued interest"),
        late_fee_paid: field("loan.late_fee_paid")
            .parse()
            .expect("valid late fee paid"),
        accrued_late_fee: field("loan.accrued_late_fee")
            .parse()
            .expect("valid accrued late fee"),
        interest_rate_bps: field("loan.interest_rate_bps")
            .parse()
            .expect("valid interest rate"),
        due_date: field("loan.due_date").parse().expect("valid due date"),
        last_interest_ledger: field("loan.last_interest_ledger")
            .parse()
            .expect("valid interest ledger"),
        last_late_fee_ledger: field("loan.last_late_fee_ledger")
            .parse()
            .expect("valid late fee ledger"),
        status: match field("loan.status") {
            "Approved" => LoanStatus::Approved,
            other => panic!("unsupported archived loan status `{other}`"),
        },
        interest_residual: field("loan.interest_residual")
            .parse()
            .expect("valid interest residual"),
    }
}
