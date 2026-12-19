use crate::{AssetLifecycleState, DataKey};
use soroban_sdk::{Address, Env, Symbol};

/// Canonical event schema version for `lending_pool` financial events (#711).
/// - Increment `EVENT_SCHEMA_MINOR` for backwards-compatible additive fields.
/// - Increment `EVENT_SCHEMA_MAJOR` only for breaking topic/payload changes.
pub const EVENT_SCHEMA_MAJOR: u32 = 1;
pub const EVENT_SCHEMA_MINOR: u32 = 0;

/// Publish a standardized versioned event envelope marker alongside financial
/// events so indexers can distinguish additive minor evolutions from breaking
/// major releases without guessing (#711).
pub fn emit_envelope_meta(env: &Env, event_name: Symbol) {
    let topics = (Symbol::new(env, "EventSchemaV1"), event_name);
    env.events().publish(
        topics,
        (EVENT_SCHEMA_MAJOR, EVENT_SCHEMA_MINOR, env.ledger().sequence()),
    );
}

pub fn deposit(env: &Env, provider: Address, token: Address, amount: i128, shares_minted: i128) {
    let topics = (Symbol::new(env, "Deposit"), provider, token);
    env.events().publish(topics, (amount, shares_minted));
    emit_envelope_meta(env, Symbol::new(env, "Deposit"));
}

pub fn withdraw(env: &Env, provider: Address, token: Address, amount: i128, shares_burned: i128) {
    let topics = (Symbol::new(env, "Withdraw"), provider, token);
    env.events().publish(topics, (amount, shares_burned));
    emit_envelope_meta(env, Symbol::new(env, "Withdraw"));
}

#[allow(dead_code)]
pub fn yield_distributed(env: &Env, token: Address, amount: i128) {
    if amount > 0 {
        let total = env
            .storage()
            .instance()
            .get::<_, i128>(&DataKey::TotalYieldDistributed(token.clone()))
            .unwrap_or(0)
            .checked_add(amount)
            .expect("total yield distributed overflow");
        env.storage()
            .instance()
            .set(&DataKey::TotalYieldDistributed(token.clone()), &total);
    }

    let topics = (Symbol::new(env, "YieldDistributed"), token);
    env.events().publish(topics, amount);
}

pub fn deposit_cap_updated(env: &Env, token: Address, old_cap: i128, new_cap: i128) {
    let topics = (Symbol::new(env, "DepositCapUpdated"), token);
    env.events().publish(topics, (old_cap, new_cap));
}

pub fn pool_paused(env: &Env) {
    let topics = (Symbol::new(env, "PoolPaused"),);
    env.events().publish(topics, ());
}

pub fn pool_unpaused(env: &Env) {
    let topics = (Symbol::new(env, "PoolUnpaused"),);
    env.events().publish(topics, ());
}

pub fn withdrawal_cooldown_updated(env: &Env, old_cooldown: u32, new_cooldown: u32) {
    let topics = (Symbol::new(env, "WithdrawalCooldownUpdated"),);
    env.events().publish(topics, (old_cooldown, new_cooldown));
}

pub fn admin_proposed(env: &Env, current_admin: Address, proposed_admin: Address) {
    let topics = (Symbol::new(env, "AdminProposed"), current_admin);
    env.events().publish(topics, proposed_admin);
}

pub fn admin_transferred(env: &Env, previous_admin: Address, new_admin: Address, via: Symbol) {
    let topics = (Symbol::new(env, "AdminTransferred"), via);
    env.events().publish(topics, (previous_admin, new_admin));
}

/// Emitted on every mutation of a token pool's share-pricing state
/// (`deposit`, `withdraw`/`emergency_withdraw`, `distribute_yield`) so that
/// off-chain indexers can reconcile quoted prices against the last settled
/// on-chain price and detect ledger skew (#1380).
pub fn price_updated(
    env: &Env,
    token: Address,
    ledger_seq: u32,
    total_managed_assets: i128,
    total_shares: i128,
) {
    let topics = (Symbol::new(env, "PriceUpdated"), token);
    env.events()
        .publish(topics, (ledger_seq, total_managed_assets, total_shares));
}

/// Emitted by `emergency_withdraw` after a successful payout. `proof` is
/// `(assets_paid, idle_before, idle_after, managed_after)`, read from the
/// authoritative token balance and internal accounting.
pub fn emergency_solvency_proof(
    env: &Env,
    provider: Address,
    token: Address,
    proof: (i128, i128, i128, i128),
) {
    let topics = (Symbol::new(env, "EmergencySolvencyProof"), provider, token);
    env.events()
        .publish(topics, (env.ledger().sequence(), proof));
}

pub fn pause_flags_updated(env: &Env, flags: crate::PauseFlags) {
    let topics = (Symbol::new(env, "PauseFlagsUpdated"),);
    env.events().publish(topics, flags.flags);
}

// ── Bounded yield authorization events ──────────────────────────────────

pub fn yield_distributor_authorized(env: &Env, token: Address, distributor: Address) {
    let topics = (Symbol::new(env, "YieldDistributorAuthorized"), token);
    env.events().publish(topics, distributor);
}

pub fn yield_distributor_revoked(env: &Env, token: Address, distributor: Address) {
    let topics = (Symbol::new(env, "YieldDistributorRevoked"), token);
    env.events().publish(topics, distributor);
}

pub fn per_distribution_limit_updated(env: &Env, token: Address, limit: i128) {
    let topics = (Symbol::new(env, "PerDistributionLimitUpdated"), token);
    env.events().publish(topics, limit);
}

pub fn cumulative_yield_limit_updated(env: &Env, token: Address, limit: i128) {
    let topics = (Symbol::new(env, "CumulativeYieldLimitUpdated"), token);
    env.events().publish(topics, limit);
}

pub fn yield_distribution_period_updated(env: &Env, token: Address, period_ledgers: u32) {
    let topics = (Symbol::new(env, "YieldDistributionPeriodUpdated"), token);
    env.events().publish(topics, period_ledgers);
}

pub fn asset_lifecycle_transition(
    env: &Env,
    token: Address,
    version: u32,
    from_state: AssetLifecycleState,
    to_state: AssetLifecycleState,
    actor: Address,
    reason: Symbol,
) {
    let topics = (Symbol::new(env, "AssetLifecycle"), token);
    env.events().publish(
        topics,
        (
            EVENT_SCHEMA_MAJOR,
            EVENT_SCHEMA_MINOR,
            version,
            from_state,
            to_state,
            actor,
            reason,
        ),
    );
}
