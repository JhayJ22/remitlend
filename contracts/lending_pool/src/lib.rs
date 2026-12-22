#![no_std]
// Lending pool contract for RemitLend.
use soroban_sdk::token::Client as TokenClient;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, BytesN, Env, Symbol, Vec,
};

/// Maximum page size enforced across bounded read-only snapshot entry points (#710).
pub const MAX_SNAPSHOT_PAGE_SIZE: u32 = 50;
/// Maximum supported token decimal precision for onboarded assets (#709).
pub const MAX_ASSET_DECIMALS: u32 = 18;

mod events;
use events::*;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum PoolError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    ContractPaused = 3,
    InvalidAmount = 4,
    PoolSizeExceeded = 5,
    InsufficientBalance = 6,
    InsufficientLiquidity = 7,
    InvalidMaxPoolSize = 9,
    NoProposedAdmin = 10,
    CooldownTooLong = 11,
    /// `deposit` would mint fewer shares than the caller's `min_shares_out`.
    MinSharesNotMet = 12,
    /// `redeem`/`withdraw` would return fewer assets than the caller's
    /// `min_assets_out`.
    MinAssetsNotMet = 13,
    /// The computed share/asset amount for an operation rounded down to
    /// zero, so no value would actually move.
    ZeroShares = 14,
    /// Operation is paused (deposits, withdrawals, or yield distribution).
    OperationPaused = 15,
    /// Caller is not authorized to distribute yield (not admin or registered distributor).
    YieldDistributorNotAuthorized = 16,
    /// Single distribution amount exceeds per-distribution limit.
    YieldExceedsPerDistributionLimit = 17,
    /// Cumulative yield distributed this period exceeds cumulative limit.
    YieldExceedsCumulativeLimit = 18,
    /// Yield distribution path or method is not supported.
    UnauthorizedYieldPath = 19,
    /// A post-operation invariant check failed.  The transaction is atomically
    /// rolled back by the Soroban runtime before any state is committed.
    InvariantViolation = 20,
    /// Asset lifecycle record does not exist for the requested token (#709).
    AssetNotFound = 21,
    /// Asset has already been proposed/onboarded (#709).
    AssetAlreadyExists = 22,
    /// Requested asset lifecycle transition is invalid from the current state (#709).
    InvalidAssetTransition = 23,
    /// Asset is not currently in the `Enabled` lifecycle state (#709, #714).
    AssetNotEnabled = 24,
    /// Asset cannot be retired while open loans, active LP shares, managed assets,
    /// or pending withdrawals still depend on it (#709, #714).
    AssetHasOutstandingLiabilities = 25,
    /// Asset has already reached the terminal `Retired` state (#714).
    AssetAlreadyRetired = 26,
    /// Asset configuration failed compatibility bounds (decimals or caps) (#709).
    InvalidAssetConfig = 27,
    /// Pagination limit must be in `1..=MAX_SNAPSHOT_PAGE_SIZE` (#710).
    InvalidPageLimit = 28,
    /// Approving this loan would push utilization above `max_utilization_bps` (#740).
    UtilizationExceeded = 29,
}

/// Versioned on-chain lifecycle states for pool assets (#709, #714).
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum AssetLifecycleState {
    Proposed = 0,
    Reviewed = 1,
    Enabled = 2,
    /// Wind-down state: new deposits are blocked while withdrawals and repayments stay open.
    Restricted = 3,
    /// Terminal disabled state reachable only from `Restricted` with zero liabilities.
    Retired = 4,
}

/// Authoritative on-chain asset onboarding and retirement record (#709, #714).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetLifecycleRecord {
    pub token: Address,
    pub version: u32,
    pub state: AssetLifecycleState,
    pub decimals: u32,
    pub max_pool_size: i128,
    pub proposed_at_ledger: u32,
    pub updated_at_ledger: u32,
    pub wind_down_since_ledger: u32,
    pub updated_by: Address,
    pub reason: Symbol,
}

/// Immutable read-only audit entry for an asset lifecycle transition (#709).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetTransitionRecord {
    pub version: u32,
    pub from_state: AssetLifecycleState,
    pub to_state: AssetLifecycleState,
    pub actor: Address,
    pub ledger: u32,
    pub reason: Symbol,
}

/// Bounded paginated response for asset lifecycle history (#709, #710).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetHistoryPage {
    pub snapshot_ledger: u32,
    pub token: Address,
    pub total_entries: u32,
    pub next_cursor: Option<u32>,
    pub items: Vec<AssetTransitionRecord>,
}

/// Preflight view summarizing retirement preconditions for an asset (#714).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetRetirementPreconditions {
    pub state: AssetLifecycleState,
    pub total_shares: i128,
    pub total_managed_assets: i128,
    pub total_outstanding: i128,
    pub pending_withdrawals: i128,
    pub can_retire: bool,
}

/// Read-only LP position entry for bounded indexer portfolio snapshots (#710).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LenderPositionSnapshot {
    pub provider: Address,
    pub shares: i128,
    pub estimated_assets: i128,
    pub deposit_ledger: u32,
}

/// Bounded paginated portfolio snapshot page with deterministic cursor (#710).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolPositionsSnapshotPage {
    pub snapshot_ledger: u32,
    pub token: Address,
    pub total_managed_assets: i128,
    pub total_shares: i128,
    pub total_entries: u32,
    pub next_cursor: Option<u32>,
    pub items: Vec<LenderPositionSnapshot>,
}

/// Contract event schema version metadata (#711).
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub struct EventSchemaMeta {
    pub major: u32,
    pub minor: u32,
}

/// Granular pause flags for pool operations.
/// Uses bit flags to represent which operations are paused:
/// - Bit 0 (1):   Deposits paused
/// - Bit 1 (2):   Withdrawals paused
/// - Bit 2 (4):   Yield distribution paused
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub struct PauseFlags {
    pub flags: u32,
}

impl PauseFlags {
    const DEPOSITS_BIT: u32 = 0x1; // Bit 0
    const WITHDRAWALS_BIT: u32 = 0x2; // Bit 1
    const YIELD_BIT: u32 = 0x4; // Bit 2

    pub fn new(deposits: bool, withdrawals: bool, yield_distribution: bool) -> Self {
        let mut flags = 0u32;
        if deposits {
            flags |= Self::DEPOSITS_BIT;
        }
        if withdrawals {
            flags |= Self::WITHDRAWALS_BIT;
        }
        if yield_distribution {
            flags |= Self::YIELD_BIT;
        }
        PauseFlags { flags }
    }

    pub fn none() -> Self {
        PauseFlags { flags: 0 }
    }

    pub fn all() -> Self {
        PauseFlags {
            flags: Self::DEPOSITS_BIT | Self::WITHDRAWALS_BIT | Self::YIELD_BIT,
        }
    }

    pub fn is_deposits_paused(&self) -> bool {
        (self.flags & Self::DEPOSITS_BIT) != 0
    }

    pub fn is_withdrawals_paused(&self) -> bool {
        (self.flags & Self::WITHDRAWALS_BIT) != 0
    }

    pub fn is_yield_paused(&self) -> bool {
        (self.flags & Self::YIELD_BIT) != 0
    }

    pub fn is_any_paused(&self) -> bool {
        self.flags != 0
    }

    pub fn pause_deposits(&mut self) {
        self.flags |= Self::DEPOSITS_BIT;
    }

    pub fn unpause_deposits(&mut self) {
        self.flags &= !Self::DEPOSITS_BIT;
    }

    pub fn pause_withdrawals(&mut self) {
        self.flags |= Self::WITHDRAWALS_BIT;
    }

    pub fn unpause_withdrawals(&mut self) {
        self.flags &= !Self::WITHDRAWALS_BIT;
    }

    pub fn pause_yield(&mut self) {
        self.flags |= Self::YIELD_BIT;
    }

    pub fn unpause_yield(&mut self) {
        self.flags &= !Self::YIELD_BIT;
    }
}

/// Storage keys.
///
/// v2 replaces the accumulator-style keys (Deposit, RewardDebt, ClaimableYield,
/// AccYieldPerDeposit, UnclaimedYieldPool) with a share-based (LP-token) model.
/// Yield is now implicit in the exchange rate between shares and underlying
/// assets — no separate accumulation or claim step is required.
///
/// All per-token keys carry the token address so one contract instance can
/// serve multiple token liquidity pools.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Paused,
    /// Granular pause flags: bit 0 = deposits, bit 1 = withdrawals, bit 2 = yield distribution
    PauseFlags,
    WithdrawalCooldown,
    /// token → max pool size cap (0 = unlimited)
    MaxPoolSize(Address),
    /// token → total LP shares outstanding across all providers
    TotalShares(Address),
    /// (provider, token) → LP shares held
    Shares(Address, Address),
    /// (provider, token) → ledger sequence of the most recent deposit
    DepositTimestamp(Address, Address),
    /// token → total principal deposited (net of withdrawals); used for
    /// utilisation stats and the MaxPoolSize cap
    TotalDeposits(Address),
    /// token → total principal currently deployed in approved loans
    TotalOutstanding(Address),
    /// token → internally tracked total assets (idle + outstanding) backing
    /// outstanding shares. This is the sole input to share pricing
    /// (`calc_shares_to_mint` / `calc_assets_to_redeem`) and is mutated only
    /// by `deposit`, `redeem`/`withdraw`, and `distribute_yield`. It is
    /// never derived from `token::Client::balance`, so an unsolicited
    /// direct transfer to the pool's address ("donation") cannot move the
    /// share price.
    TotalManagedAssets(Address),
    /// token → number of active depositors
    DepositorCount(Address),
    /// token → cumulative yield explicitly distributed to the pool
    TotalYieldDistributed(Address),
    ProposedAdmin,
    Version,
    // Bounded yield distribution authorization (v4+)
    /// Set of addresses authorized to distribute yield for a token
    YieldDistributorsSet(Address),
    /// token → max yield per single distribution call (0 = unlimited)
    PerDistributionYieldLimit(Address),
    /// token → cumulative yield limit across distribution period (0 = unlimited)
    CumulativeYieldLimit(Address),
    /// token → ledger sequence of last cumulative period reset
    YieldDistributionPeriodReset(Address),
    /// token → period length in ledgers for cumulative reset (0 = never resets)
    YieldDistributionPeriod(Address),
    /// (distributor, token) → cumulative yield distributed by this distributor (current period)
    DistributorCumulativeYield(Address, Address),
    /// token → current versioned asset lifecycle record (#709, #714)
    AssetLifecycle(Address),
    /// token → number of immutable transition history records (#709)
    AssetHistoryCount(Address),
    /// (token, index) → immutable lifecycle transition record (#709)
    AssetHistoryEntry(Address, u32),
    /// token → append-only indexed depositor count for deterministic pagination (#710)
    TokenDepositorCount(Address),
    /// (token, index) → depositor address at stable append-only index (#710)
    TokenDepositorAt(Address, u32),
    /// (token, provider) → whether provider has been appended to `TokenDepositorAt` (#710)
    TokenDepositorIndexed(Address, Address),
    /// token → maximum utilization in basis points (default 9000 = 90%) (#740)
    MaxUtilizationBps(Address),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PoolStats {
    pub total_deposits: i128,
    pub total_shares: i128,
    pub pool_token_balance: i128,
    pub depositor_count: u32,
    pub total_yield_distributed: i128,
    /// Fraction of tracked principal currently out on loan, in basis points.
    /// Only positive when active loans have reduced pool_balance below
    /// total_deposits.
    pub utilization_bps: u32,
    /// Internally tracked total assets used for share pricing. See
    /// `DataKey::TotalManagedAssets`.
    pub total_managed_assets: i128,
}

#[contract]
pub struct LendingPool;

#[contractimpl]
impl LendingPool {
    const INSTANCE_TTL_THRESHOLD: u32 = 17280;
    const INSTANCE_TTL_BUMP: u32 = 518400;
    const PERSISTENT_TTL_THRESHOLD: u32 = 17280;
    const PERSISTENT_TTL_BUMP: u32 = 518400;
    const CURRENT_VERSION: u32 = 3;
    const DEFAULT_WITHDRAWAL_COOLDOWN: u32 = 1_440;
    const SHARE_PRICE_SCALE: i128 = 1_000_000;
    const MAX_WITHDRAWAL_COOLDOWN_LEDGERS: u32 = 17_280 * 30;
    /// Decimals offset applied to both shares and assets before computing
    /// exchange rates: `10^3`. This is the standard ERC4626-style "virtual
    /// shares/assets" mitigation for the classic first-depositor inflation
    /// attack: it makes the share price prohibitively expensive to
    /// manipulate via a donation, because the attacker's donated assets are
    /// diluted by the offset instead of being able to round a victim's
    /// minted shares down to zero.
    const VIRTUAL_SHARES: i128 = 1_000; // 10^3
    const VIRTUAL_ASSETS: i128 = 1_000; // 10^3
    /// Default maximum utilization in basis points: 90% (#740).
    const DEFAULT_MAX_UTILIZATION_BPS: u32 = 9_000;
    /// Hard ceiling on max_utilization_bps: 100% (no over-commitment). (#740).
    const MAX_UTILIZATION_BPS_CEIL: u32 = 10_000;

    // ── TTL helpers ───────────────────────────────────────────────────────

    fn bump_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(Self::INSTANCE_TTL_THRESHOLD, Self::INSTANCE_TTL_BUMP);
    }

    fn bump_persistent_ttl(env: &Env, key: &DataKey) {
        env.storage().persistent().extend_ttl(
            key,
            Self::PERSISTENT_TTL_THRESHOLD,
            Self::PERSISTENT_TTL_BUMP,
        );
    }

    // ── Storage accessors ─────────────────────────────────────────────────

    fn admin(env: &Env) -> Address {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized")
    }

    fn read_pool_balance(env: &Env, token: &Address) -> i128 {
        TokenClient::new(env, token).balance(&env.current_contract_address())
    }

    fn read_total_outstanding(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalOutstanding(token.clone()))
            .unwrap_or(0)
    }

    /// Internally tracked total assets (idle + outstanding) backing
    /// outstanding shares. This is the *only* input to share pricing.
    ///
    /// Deliberately never derived from `token::Client::balance`: reading the
    /// live balance would let anyone move the share price within a single
    /// ledger by transferring tokens directly to the pool's address,
    /// without going through `deposit`/`redeem` (see #1380). It is mutated
    /// only by `deposit` (+amount), `redeem`/`withdraw` (-assets_to_return),
    /// and `distribute_yield` (+amount) — never by `adjust_outstanding`,
    /// since moving principal between "idle" and "outstanding" does not
    /// change the total value under management.
    fn total_managed_assets(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalManagedAssets(token.clone()))
            .unwrap_or(0)
    }

    fn set_total_managed_assets(env: &Env, token: &Address, value: i128) {
        env.storage()
            .instance()
            .set(&DataKey::TotalManagedAssets(token.clone()), &value);
    }

    fn total_deposits(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalDeposits(token.clone()))
            .unwrap_or(0)
    }

    fn total_shares(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalShares(token.clone()))
            .unwrap_or(0)
    }

    fn read_shares(env: &Env, provider: &Address, token: &Address) -> i128 {
        let key = DataKey::Shares(provider.clone(), token.clone());
        let shares: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if shares > 0 {
            Self::bump_persistent_ttl(env, &key);
        }
        shares
    }

    fn read_deposit_timestamp(env: &Env, provider: &Address, token: &Address) -> Option<u32> {
        let key = DataKey::DepositTimestamp(provider.clone(), token.clone());
        let deposit_ledger: Option<u32> = env.storage().persistent().get(&key);
        if deposit_ledger.is_some() {
            Self::bump_persistent_ttl(env, &key);
        }
        deposit_ledger
    }

    fn read_depositor_count(env: &Env, token: &Address) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::DepositorCount(token.clone()))
            .unwrap_or(0)
    }

    fn total_yield_distributed(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalYieldDistributed(token.clone()))
            .unwrap_or(0)
    }

    fn withdrawal_cooldown(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::WithdrawalCooldown)
            .unwrap_or(Self::DEFAULT_WITHDRAWAL_COOLDOWN)
    }

    fn assert_not_paused(env: &Env) -> Result<(), PoolError> {
        Self::bump_instance_ttl(env);
        let paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);
        if paused {
            return Err(PoolError::ContractPaused);
        }
        Ok(())
    }

    /// Reads the granular pause flags from storage.
    fn read_pause_flags(env: &Env) -> PauseFlags {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::PauseFlags)
            .unwrap_or_else(PauseFlags::none)
    }

    /// Checks if deposits are paused. Returns `OperationPaused` if paused.
    fn assert_deposits_not_paused(env: &Env) -> Result<(), PoolError> {
        let flags = Self::read_pause_flags(env);
        if flags.is_deposits_paused() {
            return Err(PoolError::OperationPaused);
        }
        Ok(())
    }

    /// Checks if withdrawals are paused. Returns `OperationPaused` if paused.
    fn assert_withdrawals_not_paused(env: &Env) -> Result<(), PoolError> {
        let flags = Self::read_pause_flags(env);
        if flags.is_withdrawals_paused() {
            return Err(PoolError::OperationPaused);
        }
        Ok(())
    }

    /// Checks if yield distribution is paused. Returns `OperationPaused` if paused.
    fn assert_yield_not_paused(env: &Env) -> Result<(), PoolError> {
        let flags = Self::read_pause_flags(env);
        if flags.is_yield_paused() {
            return Err(PoolError::OperationPaused);
        }
        Ok(())
    }

    // ── Bounded yield authorization helpers ────────────────────────────────

    /// Checks if `distributor` is authorized to distribute yield for `token`.
    fn is_yield_distributor_authorized(env: &Env, token: &Address, distributor: &Address) -> bool {
        let key = DataKey::YieldDistributorsSet(token.clone());
        let distributors: Option<soroban_sdk::Vec<Address>> = env.storage().instance().get(&key);
        if let Some(dists) = distributors {
            for d in dists.iter() {
                if &d == distributor {
                    return true;
                }
            }
        }
        false
    }

    /// Reads the per-distribution yield limit for a token. 0 = unlimited.
    fn per_distribution_yield_limit(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::PerDistributionYieldLimit(token.clone()))
            .unwrap_or(0)
    }

    /// Reads the cumulative yield limit for a token. 0 = unlimited.
    fn cumulative_yield_limit(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::CumulativeYieldLimit(token.clone()))
            .unwrap_or(0)
    }

    /// Reads the cumulative yield distribution period length in ledgers. 0 = no resets.
    fn yield_distribution_period(env: &Env, token: &Address) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::YieldDistributionPeriod(token.clone()))
            .unwrap_or(0)
    }

    /// Reads the ledger sequence of the last cumulative period reset for a token.
    fn yield_distribution_period_reset(env: &Env, token: &Address) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::YieldDistributionPeriodReset(token.clone()))
            .unwrap_or(0)
    }

    /// Reads cumulative yield distributed by a distributor in the current period.
    fn distributor_cumulative_yield(env: &Env, distributor: &Address, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::DistributorCumulativeYield(
                distributor.clone(),
                token.clone(),
            ))
            .unwrap_or(0)
    }

    /// Sets cumulative yield distributed by a distributor in the current period.
    fn set_distributor_cumulative_yield(
        env: &Env,
        distributor: &Address,
        token: &Address,
        value: i128,
    ) {
        env.storage().instance().set(
            &DataKey::DistributorCumulativeYield(distributor.clone(), token.clone()),
            &value,
        );
    }

    /// Determines authorization path for yield distribution and validates limits.
    /// Returns true if distributor can proceed, Err if authorization fails.
    fn check_yield_authorization(
        env: &Env,
        caller: &Address,
        token: &Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        let admin_addr = Self::admin(env);

        // Path 1: Admin (no per-distribution limit)
        if caller == &admin_addr {
            return Ok(());
        }

        // Path 2: Authorized distributor (subject to per-distribution limit)
        if Self::is_yield_distributor_authorized(env, token, caller) {
            let limit = Self::per_distribution_yield_limit(env, token);
            if limit > 0 && amount > limit {
                return Err(PoolError::YieldExceedsPerDistributionLimit);
            }
            return Ok(());
        }

        // Not authorized
        Err(PoolError::YieldDistributorNotAuthorized)
    }

    /// Checks and updates cumulative yield limits for all authorization paths.
    /// Must be called after basic authorization checks pass.
    fn check_and_update_cumulative_yield(
        env: &Env,
        distributor: &Address,
        token: &Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        let cumulative_limit = Self::cumulative_yield_limit(env, token);
        if cumulative_limit == 0 {
            // No cumulative limit enforced
            return Ok(());
        }

        let period_length = Self::yield_distribution_period(env, token);
        let current_ledger = env.ledger().sequence();
        let last_reset = Self::yield_distribution_period_reset(env, token);

        // Check if period has elapsed and reset cumulative if needed
        let should_reset = if period_length > 0 && last_reset > 0 {
            current_ledger > last_reset.saturating_add(period_length)
        } else {
            false
        };

        let current_cumulative = if should_reset {
            // Period elapsed: reset cumulative to 0
            env.storage().instance().set(
                &DataKey::YieldDistributionPeriodReset(token.clone()),
                &current_ledger,
            );
            0i128
        } else {
            Self::distributor_cumulative_yield(env, distributor, token)
        };

        // Check if adding amount would exceed cumulative limit
        let new_cumulative = current_cumulative
            .checked_add(amount)
            .expect("cumulative yield overflow");
        if new_cumulative > cumulative_limit {
            return Err(PoolError::YieldExceedsCumulativeLimit);
        }

        // Update cumulative for this distributor
        Self::set_distributor_cumulative_yield(env, distributor, token, new_cumulative);
        Ok(())
    }

    // ── Share / asset math ────────────────────────────────────────────────

    /// LP shares to mint for `amount` of deposited assets.
    ///
    // ── Post-operation invariant checks (issue #807) ─────────────────────
    //
    // `assert_invariants` is called after every state-changing operation
    // (deposit, redeem/withdraw, distribute_yield) to verify that the three
    // core pool invariants hold.  Soroban's atomic transaction semantics mean
    // that any panic here rolls back the entire state change before it is
    // committed to the ledger.
    //
    // Three invariants are checked:
    //
    //   INV-1 (non-decreasing share price): After non-withdrawal operations
    //     the new share price must be ≥ the previous share price.  Encoded
    //     as cross-multiplication to avoid fp:
    //       new_managed  / (new_shares  + V_S) ≥
    //       prev_managed / (prev_shares + V_S)
    //     ⟺  new_managed  * (prev_shares + V_S) ≥
    //         prev_managed * (new_shares  + V_S)
    //
    //   INV-2 (no dilution): total_shares * share_price ≥ total_deposits.
    //     Encoded as:
    //       total_managed * (total_shares + V_S) ≥
    //       total_deposits * (total_shares + V_S)
    //     which simplifies to total_managed ≥ total_deposits (they differ
    //     only in that total_managed also includes distributed yield, while
    //     total_deposits tracks principal; yield can only add, never remove).
    //
    //   INV-3 (conservation): pool_balance + total_outstanding ≤
    //     total_managed_assets.  Outstanding loans reduce the idle balance
    //     but are still tracked in total_managed, so the sum of idle tokens
    //     and deployed tokens must not exceed the managed pool.  (Equality
    //     is expected when there are no loans.)
    //
    // `is_withdrawal` relaxes INV-1: withdrawals legitimately reduce both
    // managed assets and shares; whether the price moves up or stays flat
    // depends on rounding, so we skip the monotonicity check for them.
    fn assert_invariants(
        env: &Env,
        token: &Address,
        prev_managed: i128,
        prev_shares: i128,
        is_withdrawal: bool,
    ) -> Result<(), PoolError> {
        let new_managed = Self::total_managed_assets(env, token);
        let new_shares = Self::total_shares(env, token);
        let total_deps = Self::total_deposits(env, token);
        let outstanding = Self::read_total_outstanding(env, token);
        let pool_bal = Self::read_pool_balance(env, token);

        let v = Self::VIRTUAL_SHARES; // same constant used for shares and assets

        // INV-1: share price non-decreasing (deposit and distribute_yield only).
        if !is_withdrawal {
            // Cross-multiply to avoid division:
            //   new_managed / (new_shares + V) >= prev_managed / (prev_shares + V)
            //   <=> new_managed * (prev_shares + V) >= prev_managed * (new_shares + V)
            let lhs = new_managed.saturating_mul(prev_shares.saturating_add(v));
            let rhs = prev_managed.saturating_mul(new_shares.saturating_add(v));
            if lhs < rhs {
                return Err(PoolError::InvariantViolation);
            }
        }

        // INV-2: no dilution — total_managed >= total_deposits.
        // (Yield pushes managed above deposits; it never goes below.)
        if new_managed < total_deps {
            return Err(PoolError::InvariantViolation);
        }

        // INV-3: conservation — pool_balance + total_outstanding <= total_managed.
        // (All assets are either idle in the pool or deployed in loans.)
        let deployed = pool_bal.saturating_add(outstanding);
        if deployed > new_managed {
            return Err(PoolError::InvariantViolation);
        }

        Ok(())
    }

    /// Uses the virtual shares/assets offset (`VIRTUAL_SHARES`,
    /// `VIRTUAL_ASSETS`) so that the formula is well-defined (and correctly
    /// gives a 1-for-1 allocation) even when the pool is empty, without a
    /// special-cased first-depositor branch. The offset also means a
    /// donation-inflated `total_managed_assets_before` can no longer round a
    /// victim's minted shares down to zero — see #1380. Rounds down, in the
    /// pool's favor.
    fn calc_shares_to_mint(
        amount: i128,
        total_managed_assets_before: i128,
        cur_total_shares: i128,
    ) -> i128 {
        let shares_num = cur_total_shares
            .checked_add(Self::VIRTUAL_SHARES)
            .expect("virtual shares overflow");
        let assets_den = total_managed_assets_before
            .checked_add(Self::VIRTUAL_ASSETS)
            .expect("virtual assets overflow");
        let numerator = amount.checked_mul(shares_num).expect("share mint overflow");
        // Floor: minting fewer shares than the exact exchange rate would
        // imply protects existing holders from dilution by rounding in
        // the protocol's favor, matching `money::round_div`'s Floor mode
        // used identically for withdrawal-side redemption below.
        money::round_div(numerator, assets_den, money::RoundingMode::Floor)
            .expect("share mint overflow")
    }

    /// Underlying assets redeemable for `shares` given current pool state.
    ///
    /// Returns `shares * (total_managed_assets + VIRTUAL_ASSETS) /
    /// (total_shares + VIRTUAL_SHARES)`, rounded down, in the pool's favor.
    /// `total_managed_assets` automatically includes any yield realized via
    /// `distribute_yield` since the shares were minted.
    fn calc_assets_to_redeem(
        shares: i128,
        total_managed_assets: i128,
        cur_total_shares: i128,
    ) -> i128 {
        let assets_num = total_managed_assets
            .checked_add(Self::VIRTUAL_ASSETS)
            .expect("virtual assets overflow");
        let shares_den = cur_total_shares
            .checked_add(Self::VIRTUAL_SHARES)
            .expect("virtual shares overflow");
        let numerator = shares
            .checked_mul(assets_num)
            .expect("share redeem overflow");
        // Floor: redeeming slightly fewer assets than the exact exchange
        // rate implies leaves the residual in the pool for remaining
        // depositors rather than paying it out from thin air.
        money::round_div(numerator, shares_den, money::RoundingMode::Floor)
            .expect("share redeem overflow")
    }

    fn assert_withdrawal_cooldown_elapsed(env: &Env, provider: &Address, token: &Address) {
        let cooldown = Self::withdrawal_cooldown(env);
        if cooldown == 0 {
            return;
        }

        let Some(deposit_ledger) = Self::read_deposit_timestamp(env, provider, token) else {
            return;
        };

        let current_ledger = env.ledger().sequence();
        if current_ledger < deposit_ledger.saturating_add(cooldown) {
            panic!("withdrawal_cooldown_active");
        }
    }

    fn redeem_shares(
        env: &Env,
        provider: &Address,
        token: &Address,
        shares: i128,
        min_assets_out: i128,
    ) -> Result<i128, PoolError> {
        if shares <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        if min_assets_out < 0 {
            return Err(PoolError::InvalidAmount);
        }

        let cur_shares = Self::read_shares(env, provider, token);
        if cur_shares < shares {
            return Err(PoolError::InsufficientBalance);
        }

        let cur_total_shares = Self::total_shares(env, token);
        // Pricing is derived from internally tracked accounting, never from
        // the live token balance — see `total_managed_assets`.
        let total_managed_before = Self::total_managed_assets(env, token);
        let assets_to_return =
            Self::calc_assets_to_redeem(shares, total_managed_before, cur_total_shares);

        if assets_to_return <= 0 {
            return Err(PoolError::ZeroShares);
        }
        if assets_to_return < min_assets_out {
            return Err(PoolError::MinAssetsNotMet);
        }

        // Liquidity is still checked against the *live* balance: this is a
        // safety upper-bound on how much the pool can actually pay out right
        // now, not a pricing input, so an inflated live balance can only
        // ever relax this check, never tighten it or move the price.
        let idle_balance = Self::read_pool_balance(env, token);
        if assets_to_return > idle_balance {
            return Err(PoolError::InsufficientLiquidity);
        }

        TokenClient::new(env, token).transfer(
            &env.current_contract_address(),
            provider,
            &assets_to_return,
        );

        let share_key = DataKey::Shares(provider.clone(), token.clone());
        let deposit_key = DataKey::DepositTimestamp(provider.clone(), token.clone());
        let remaining = cur_shares.checked_sub(shares).expect("share underflow");
        if remaining == 0 {
            env.storage().persistent().remove(&share_key);
            env.storage().persistent().remove(&deposit_key);
            let count = Self::read_depositor_count(env, token);
            env.storage().instance().set(
                &DataKey::DepositorCount(token.clone()),
                &count.saturating_sub(1),
            );
        } else {
            env.storage().persistent().set(&share_key, &remaining);
            Self::bump_persistent_ttl(env, &share_key);
            Self::bump_persistent_ttl(env, &deposit_key);
        }

        let new_total_shares = cur_total_shares
            .checked_sub(shares)
            .expect("total shares underflow");
        env.storage()
            .instance()
            .set(&DataKey::TotalShares(token.clone()), &new_total_shares);

        let new_total_deposits = Self::total_deposits(env, token).saturating_sub(assets_to_return);
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits(token.clone()), &new_total_deposits);

        let new_total_managed = total_managed_before
            .checked_sub(assets_to_return)
            .expect("total managed assets underflow");
        Self::set_total_managed_assets(env, token, new_total_managed);

        Self::bump_instance_ttl(env);
        // Emitted before the Withdraw event so existing event-order
        // assumptions (Withdraw/Deposit as the last emitted event) hold.
        price_updated(
            env,
            token.clone(),
            env.ledger().sequence(),
            new_total_managed,
            new_total_shares,
        );
        withdraw(
            env,
            provider.clone(),
            token.clone(),
            assets_to_return,
            shares,
        );
        // Post-withdraw invariant check (issue #807). is_withdrawal=true so
        // the share-price monotonicity check is skipped (withdrawals reduce
        // both numerator and denominator; exact movement depends on rounding).
        Self::assert_invariants(env, token, total_managed_before, cur_total_shares, true)?;
        Ok(assets_to_return)
    }

    // ── Admin / lifecycle ─────────────────────────────────────────────────

    pub fn initialize(env: Env, admin: Address) -> Result<(), PoolError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(PoolError::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(
            &DataKey::WithdrawalCooldown,
            &Self::DEFAULT_WITHDRAWAL_COOLDOWN,
        );
        env.storage()
            .instance()
            .set(&DataKey::Version, &Self::CURRENT_VERSION);
        Self::bump_instance_ttl(&env);
        Ok(())
    }

    pub fn version(env: Env) -> u32 {
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::Version).unwrap_or(0)
    }

    pub fn get_admin(env: Env) -> Address {
        Self::admin(&env)
    }

    pub fn get_proposed_admin(env: Env) -> Option<Address> {
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::ProposedAdmin)
    }

    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        Self::admin(&env).require_auth();
        let old_version = Self::version(env.clone());
        let new_version = old_version.saturating_add(1);
        env.storage()
            .instance()
            .set(&DataKey::Version, &new_version);
        env.events().publish(
            (Symbol::new(&env, "ContractUpgraded"),),
            (old_version, new_version),
        );
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    pub fn set_max_pool_size(env: Env, token: Address, max: i128) -> Result<(), PoolError> {
        Self::admin(&env).require_auth();
        if max < 0 {
            return Err(PoolError::InvalidMaxPoolSize);
        }

        let old_max = Self::get_max_pool_size(env.clone(), token.clone());

        env.storage()
            .instance()
            .set(&DataKey::MaxPoolSize(token.clone()), &max);
        Self::bump_instance_ttl(&env);

        deposit_cap_updated(&env, token, old_max, max);
        Ok(())
    }

    // ── Utilization ceiling (#740) ────────────────────────────────────────

    fn read_max_utilization_bps(env: &Env, token: &Address) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxUtilizationBps(token.clone()))
            .unwrap_or(Self::DEFAULT_MAX_UTILIZATION_BPS)
    }

    /// Set the maximum utilization ceiling for `token` in basis points.
    ///
    /// Must be in `1..=10_000`. Setting to 10_000 (100%) effectively disables
    /// the ceiling. Changes to this value should go through the loan_manager
    /// timelock before this setter is called (#740).
    pub fn set_max_utilization_bps(env: Env, token: Address, bps: u32) -> Result<(), PoolError> {
        Self::admin(&env).require_auth();
        if bps == 0 || bps > Self::MAX_UTILIZATION_BPS_CEIL {
            return Err(PoolError::InvalidAmount);
        }
        env.storage()
            .instance()
            .set(&DataKey::MaxUtilizationBps(token.clone()), &bps);
        Self::bump_instance_ttl(&env);
        Ok(())
    }

    /// Current utilization of the `token` pool in basis points.
    ///
    /// Returns `total_outstanding * 10_000 / total_deposits`, floored to
    /// the nearest BPS. Returns 0 when total_deposits is zero.
    pub fn get_utilization(env: Env, token: Address) -> u32 {
        let total_deposits = Self::total_deposits(&env, &token);
        if total_deposits <= 0 {
            return 0;
        }
        let outstanding = Self::read_total_outstanding(&env, &token);
        if outstanding <= 0 {
            return 0;
        }
        let numerator = outstanding
            .checked_mul(10_000)
            .expect("utilization overflow");
        money::round_div(numerator, total_deposits, money::RoundingMode::Floor)
            .expect("utilization overflow") as u32
    }

    /// Check whether disbursing `loan_amount` would push utilization above the
    /// ceiling. Returns `PoolError::UtilizationExceeded` if it would.
    ///
    /// Called by `loan_manager::approve_loan` before disbursement (#740).
    pub fn check_utilization_ceiling(
        env: Env,
        token: Address,
        loan_amount: i128,
    ) -> Result<(), PoolError> {
        let total_deposits = Self::total_deposits(&env, &token);
        if total_deposits <= 0 {
            return Err(PoolError::UtilizationExceeded);
        }
        let outstanding = Self::read_total_outstanding(&env, &token);
        let new_outstanding = outstanding
            .checked_add(loan_amount)
            .expect("outstanding overflow");
        let max_bps = Self::read_max_utilization_bps(&env, &token) as i128;
        // Exceeds ceiling iff new_outstanding * 10_000 > max_bps * total_deposits
        let lhs = new_outstanding
            .checked_mul(10_000)
            .expect("utilization overflow");
        let rhs = max_bps
            .checked_mul(total_deposits)
            .expect("utilization overflow");
        if lhs > rhs {
            Err(PoolError::UtilizationExceeded)
        } else {
            Ok(())
        }
    }

    /// Bool variant of `check_utilization_ceiling` for cross-contract calls
    /// from loan_manager, which cannot depend on `PoolError` at runtime (#740).
    pub fn is_utilization_ok(env: Env, token: Address, loan_amount: i128) -> bool {
        Self::check_utilization_ceiling(env, token, loan_amount).is_ok()
    }

    pub fn set_withdrawal_cooldown(env: Env, ledgers: u32) -> Result<(), PoolError> {
        Self::admin(&env).require_auth();
        if ledgers > Self::MAX_WITHDRAWAL_COOLDOWN_LEDGERS {
            return Err(PoolError::CooldownTooLong);
        }

        let old_cooldown = Self::get_withdrawal_cooldown(env.clone());

        env.storage()
            .instance()
            .set(&DataKey::WithdrawalCooldown, &ledgers);
        Self::bump_instance_ttl(&env);

        withdrawal_cooldown_updated(&env, old_cooldown, ledgers);
        Ok(())
    }

    pub fn get_max_pool_size(env: Env, token: Address) -> i128 {
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .get(&DataKey::MaxPoolSize(token))
            .unwrap_or(0)
    }

    pub fn get_total_deposits(env: Env, token: Address) -> i128 {
        Self::total_deposits(&env, &token)
    }

    pub fn get_total_shares(env: Env, token: Address) -> i128 {
        Self::total_shares(&env, &token)
    }

    pub fn get_depositor_count(env: Env, token: Address) -> u32 {
        Self::read_depositor_count(&env, &token)
    }

    pub fn get_total_yield_distributed(env: Env, token: Address) -> i128 {
        Self::total_yield_distributed(&env, &token)
    }

    pub fn get_withdrawal_cooldown(env: Env) -> u32 {
        Self::withdrawal_cooldown(&env)
    }

    // ── Bounded yield authorization queries ─────────────────────────────

    /// Returns all authorized distributors for `token`.
    pub fn get_authorized_distributors(env: Env, token: Address) -> soroban_sdk::Vec<Address> {
        let key = DataKey::YieldDistributorsSet(token);
        env.storage()
            .instance()
            .get(&key)
            .unwrap_or_else(|| soroban_sdk::Vec::new(&env))
    }

    /// Returns `(per_distribution_limit, cumulative_limit, period_ledgers)` for `token`.
    pub fn get_yield_limits(env: Env, token: Address) -> (i128, i128, u32) {
        (
            Self::per_distribution_yield_limit(&env, &token),
            Self::cumulative_yield_limit(&env, &token),
            Self::yield_distribution_period(&env, &token),
        )
    }

    /// Returns cumulative yield distributed by `distributor` for `token` in the current period.
    pub fn get_distributor_yield_used(env: Env, distributor: Address, token: Address) -> i128 {
        Self::distributor_cumulative_yield(&env, &distributor, &token)
    }

    // ── Core pool operations ──────────────────────────────────────────────

    /// Deposit `amount` of `token` and receive LP shares in return.
    ///
    /// Shares are minted proportional to the current exchange rate so that
    /// existing depositors are not diluted.  Any yield already present in the
    /// pool is captured in the share price at the point of deposit, not
    /// credited to the new depositor.
    ///
    /// `min_shares_out` is the caller's slippage bound: if the computed
    /// `shares_to_mint` would be less than `min_shares_out`, the call
    /// reverts with `PoolError::MinSharesNotMet` instead of settling at a
    /// worse price than the caller expected (#1380).
    pub fn deposit(
        env: Env,
        provider: Address,
        token: Address,
        amount: i128,
        min_shares_out: i128,
    ) -> Result<(), PoolError> {
        provider.require_auth();
        Self::assert_not_paused(&env)?;
        Self::assert_deposits_not_paused(&env)?;

        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        if min_shares_out < 0 {
            return Err(PoolError::InvalidAmount);
        }

        // Issue #709 / #714: if an asset is managed by the on-chain onboarding
        // lifecycle, only `Enabled` assets may accept new deposits.
        if let Some(lifecycle) = env
            .storage()
            .persistent()
            .get::<_, AssetLifecycleRecord>(&DataKey::AssetLifecycle(token.clone()))
        {
            if lifecycle.state != AssetLifecycleState::Enabled {
                return Err(PoolError::AssetNotEnabled);
            }
        }

        // MaxPoolSize cap uses tracked principal, not pool balance.
        let max: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MaxPoolSize(token.clone()))
            .unwrap_or(0);
        if max > 0 {
            let total = Self::total_deposits(&env, &token);
            if total.checked_add(amount).expect("overflow") > max {
                return Err(PoolError::PoolSizeExceeded);
            }
        }

        // Snapshot pool state *before* the transfer so the share price
        // reflects internally tracked accounting, never the live token
        // balance — see `total_managed_assets`.
        let total_managed_before = Self::total_managed_assets(&env, &token);
        let cur_total_shares = Self::total_shares(&env, &token);

        let shares_to_mint =
            Self::calc_shares_to_mint(amount, total_managed_before, cur_total_shares);
        if shares_to_mint <= 0 {
            return Err(PoolError::ZeroShares);
        }
        if shares_to_mint < min_shares_out {
            return Err(PoolError::MinSharesNotMet);
        }

        TokenClient::new(&env, &token).transfer(
            &provider,
            &env.current_contract_address(),
            &amount,
        );

        // Track new depositors.
        let existing_shares = Self::read_shares(&env, &provider, &token);
        if existing_shares == 0 {
            let count = Self::read_depositor_count(&env, &token);
            env.storage()
                .instance()
                .set(&DataKey::DepositorCount(token.clone()), &(count + 1));
        }

        // Issue #710: append provider to stable depositor index once for deterministic
        // paginated portfolio snapshots.
        let indexed_key = DataKey::TokenDepositorIndexed(token.clone(), provider.clone());
        if !env.storage().persistent().has(&indexed_key) {
            let count_key = DataKey::TokenDepositorCount(token.clone());
            let idx: u32 = env.storage().persistent().get(&count_key).unwrap_or(0);
            let slot_key = DataKey::TokenDepositorAt(token.clone(), idx);
            env.storage().persistent().set(&slot_key, &provider);
            Self::bump_persistent_ttl(&env, &slot_key);
            env.storage().persistent().set(&count_key, &(idx + 1));
            Self::bump_persistent_ttl(&env, &count_key);
            env.storage().persistent().set(&indexed_key, &true);
            Self::bump_persistent_ttl(&env, &indexed_key);
        }

        let new_shares = existing_shares
            .checked_add(shares_to_mint)
            .expect("shares overflow");
        let share_key = DataKey::Shares(provider.clone(), token.clone());
        env.storage().persistent().set(&share_key, &new_shares);
        Self::bump_persistent_ttl(&env, &share_key);
        let deposit_key = DataKey::DepositTimestamp(provider.clone(), token.clone());
        let current_ledger = env.ledger().sequence();
        env.storage()
            .persistent()
            .set(&deposit_key, &current_ledger);
        Self::bump_persistent_ttl(&env, &deposit_key);

        let new_total_shares = cur_total_shares
            .checked_add(shares_to_mint)
            .expect("total shares overflow");
        env.storage()
            .instance()
            .set(&DataKey::TotalShares(token.clone()), &new_total_shares);

        let new_total_deposits = Self::total_deposits(&env, &token)
            .checked_add(amount)
            .expect("total deposits overflow");
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits(token.clone()), &new_total_deposits);

        let new_total_managed = total_managed_before
            .checked_add(amount)
            .expect("total managed assets overflow");
        Self::set_total_managed_assets(&env, &token, new_total_managed);

        Self::bump_instance_ttl(&env);
        // Emitted before the Deposit event so existing event-order
        // assumptions (Deposit as the last emitted event) hold.
        price_updated(
            &env,
            token.clone(),
            env.ledger().sequence(),
            new_total_managed,
            new_total_shares,
        );
        deposit(
            &env,
            provider.clone(),
            token.clone(),
            amount,
            shares_to_mint,
        );
        // Post-deposit invariant check (issue #807). Soroban atomicity
        // guarantees a panic here rolls back the entire deposit.
        Self::assert_invariants(&env, &token, total_managed_before, cur_total_shares, false)?;
        Ok(())
    }

    /// Read-only preview of the shares `deposit` would mint for `amount`,
    /// given the pool's current state. Performs no state change and no
    /// authentication. Callers (e.g. `backend/poolQuoter`) use this to
    /// derive `min_shares_out` off-chain before submitting a bounded
    /// `deposit`.
    pub fn preview_deposit(env: Env, token: Address, amount: i128) -> i128 {
        if amount <= 0 {
            return 0;
        }
        let total_managed = Self::total_managed_assets(&env, &token);
        let cur_total_shares = Self::total_shares(&env, &token);
        Self::calc_shares_to_mint(amount, total_managed, cur_total_shares)
    }

    /// Read-only preview of the assets `redeem`/`withdraw` would return for
    /// `shares`, given the pool's current state. Performs no state change
    /// and no authentication.
    pub fn preview_redeem(env: Env, token: Address, shares: i128) -> i128 {
        if shares <= 0 {
            return 0;
        }
        let cur_total_shares = Self::total_shares(&env, &token);
        if cur_total_shares == 0 {
            return 0;
        }
        let total_managed = Self::total_managed_assets(&env, &token);
        Self::calc_assets_to_redeem(shares, total_managed, cur_total_shares)
    }

    /// Recognize `amount` of `token` already transferred by `from` into the
    /// pool as realized yield: the sole "accrual path" that legitimately
    /// grows `total_managed_assets` (and therefore the share price) without
    /// Recognize `amount` of `token` already transferred by `from` into the
    /// pool as realized yield: the sole "accrual path" that legitimately
    /// grows `total_managed_assets` (and therefore the share price) without
    /// minting shares.
    ///
    /// **Bounded authorization (v4+):** Requires `from` to be either:
    /// - The pool admin (no per-distribution limit), or
    /// - An authorized distributor (subject to per-distribution and cumulative limits)
    ///
    /// Unlike a bare token transfer to the pool's address, which is deliberately
    /// ignored for pricing, this performs the real transfer itself and requires
    /// `from`'s authorization, so it cannot be used to move the price at
    /// someone else's expense (#1380).
    pub fn distribute_yield(
        env: Env,
        from: Address,
        token: Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        from.require_auth();
        Self::assert_not_paused(&env)?;
        Self::assert_yield_not_paused(&env)?;

        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }

        // Check authorization and per-distribution limit
        Self::check_yield_authorization(&env, &from, &token, amount)?;

        // Check and update cumulative yield limit
        Self::check_and_update_cumulative_yield(&env, &from, &token, amount)?;

        TokenClient::new(&env, &token).transfer(&from, &env.current_contract_address(), &amount);

        let total_managed = Self::total_managed_assets(&env, &token);
        let updated = total_managed
            .checked_add(amount)
            .expect("total managed assets overflow");
        Self::set_total_managed_assets(&env, &token, updated);
        Self::bump_instance_ttl(&env);

        let total_shares_after = Self::total_shares(&env, &token);
        yield_distributed(&env, token.clone(), amount);
        price_updated(
            &env,
            token.clone(),
            env.ledger().sequence(),
            updated,
            total_shares_after,
        );
        // Post-distribution invariant check (issue #807).  Yield only ever
        // increases managed assets without minting shares, so the share price
        // must be non-decreasing and the accounting must still conserve.
        Self::assert_invariants(&env, &token, total_managed, total_shares_after, false)?;
        Ok(())
    }

    // ── Bounded yield authorization management ──────────────────────────

    /// Authorizes `distributor` to distribute yield for `token`.
    /// Admin-only. Idempotent: authorizing an already-authorized distributor is a no-op.
    pub fn authorize_yield_distributor(
        env: Env,
        admin: Address,
        token: Address,
        distributor: Address,
    ) -> Result<(), PoolError> {
        admin.require_auth();

        let actual_admin = Self::admin(&env);
        if admin != actual_admin {
            return Err(PoolError::UnauthorizedYieldPath);
        }

        let key = DataKey::YieldDistributorsSet(token.clone());
        let mut distributors: soroban_sdk::Vec<Address> = env
            .storage()
            .instance()
            .get(&key)
            .unwrap_or_else(|| soroban_sdk::Vec::new(&env));

        // Check if already authorized
        for d in distributors.iter() {
            if d == distributor {
                return Ok(()); // Already authorized, idempotent
            }
        }

        // Add new distributor
        distributors.push_back(distributor.clone());
        env.storage().instance().set(&key, &distributors);

        yield_distributor_authorized(&env, token, distributor);
        Ok(())
    }

    /// Revokes authorization for `distributor` to distribute yield for `token`.
    /// Admin-only. Idempotent: revoking a non-authorized distributor is a no-op.
    pub fn revoke_yield_distributor(
        env: Env,
        admin: Address,
        token: Address,
        distributor: Address,
    ) -> Result<(), PoolError> {
        admin.require_auth();

        let actual_admin = Self::admin(&env);
        if admin != actual_admin {
            return Err(PoolError::UnauthorizedYieldPath);
        }

        let key = DataKey::YieldDistributorsSet(token.clone());
        let distributors: soroban_sdk::Vec<Address> = env
            .storage()
            .instance()
            .get(&key)
            .unwrap_or_else(|| soroban_sdk::Vec::new(&env));

        // Find and remove distributor
        let mut found = false;
        let mut new_distributors = soroban_sdk::Vec::new(&env);
        for d in distributors.iter() {
            if d != distributor {
                new_distributors.push_back(d);
            } else {
                found = true;
            }
        }

        if found {
            env.storage().instance().set(&key, &new_distributors);
            yield_distributor_revoked(&env, token, distributor);
        }

        Ok(())
    }

    /// Sets the per-distribution yield limit for `token`.
    /// Admin-only. 0 = no limit (unlimited).
    pub fn set_per_distribution_yield_limit(
        env: Env,
        admin: Address,
        token: Address,
        limit: i128,
    ) -> Result<(), PoolError> {
        admin.require_auth();

        let actual_admin = Self::admin(&env);
        if admin != actual_admin {
            return Err(PoolError::UnauthorizedYieldPath);
        }

        if limit < 0 {
            return Err(PoolError::InvalidAmount);
        }

        env.storage()
            .instance()
            .set(&DataKey::PerDistributionYieldLimit(token.clone()), &limit);

        per_distribution_limit_updated(&env, token, limit);
        Ok(())
    }

    /// Sets the cumulative yield limit for `token`.
    /// Admin-only. 0 = no limit (unlimited).
    pub fn set_cumulative_yield_limit(
        env: Env,
        admin: Address,
        token: Address,
        limit: i128,
    ) -> Result<(), PoolError> {
        admin.require_auth();

        let actual_admin = Self::admin(&env);
        if admin != actual_admin {
            return Err(PoolError::UnauthorizedYieldPath);
        }

        if limit < 0 {
            return Err(PoolError::InvalidAmount);
        }

        env.storage()
            .instance()
            .set(&DataKey::CumulativeYieldLimit(token.clone()), &limit);

        cumulative_yield_limit_updated(&env, token, limit);
        Ok(())
    }

    /// Sets the yield distribution period length (ledgers) for cumulative reset.
    /// Admin-only. 0 = cumulative never resets.
    pub fn set_yield_distribution_period(
        env: Env,
        admin: Address,
        token: Address,
        period_ledgers: u32,
    ) -> Result<(), PoolError> {
        admin.require_auth();

        let actual_admin = Self::admin(&env);
        if admin != actual_admin {
            return Err(PoolError::UnauthorizedYieldPath);
        }

        // Allow 0 (no resets) or reasonable period lengths
        const MAX_PERIOD_LEDGERS: u32 = 17_280 * 365; // ~1 year
        if period_ledgers > MAX_PERIOD_LEDGERS {
            return Err(PoolError::InvalidAmount);
        }

        env.storage().instance().set(
            &DataKey::YieldDistributionPeriod(token.clone()),
            &period_ledgers,
        );

        // Initialize or reset the period reset timestamp
        let current_ledger = env.ledger().sequence();
        env.storage().instance().set(
            &DataKey::YieldDistributionPeriodReset(token.clone()),
            &current_ledger,
        );

        yield_distribution_period_updated(&env, token, period_ledgers);
        Ok(())
    }

    /// Returns `(shares, current_asset_value)` for `provider` in the `token` pool.
    ///
    /// Net yield = `current_asset_value - original_deposit`.  Since original
    /// deposit amounts are not stored per-depositor, callers derive yield by
    /// comparing `current_asset_value` against their own recorded cost basis.
    /// Current asset value includes proportional share of outstanding loans.
    pub fn get_depositor_yield(env: Env, provider: Address, token: Address) -> (i128, i128) {
        let shares = Self::read_shares(&env, &provider, &token);
        if shares == 0 {
            return (0, 0);
        }
        let cur_total_shares = Self::total_shares(&env, &token);
        if cur_total_shares == 0 {
            return (shares, 0);
        }
        let asset_value = Self::calc_assets_to_redeem(
            shares,
            Self::total_managed_assets(&env, &token),
            cur_total_shares,
        );
        (shares, asset_value)
    }

    /// Underlying asset value of `provider`'s LP shares (principal + yield).
    /// Includes proportional share of outstanding loans.
    pub fn get_deposit(env: Env, provider: Address, token: Address) -> i128 {
        let shares = Self::read_shares(&env, &provider, &token);
        if shares == 0 {
            return 0;
        }
        let cur_total_shares = Self::total_shares(&env, &token);
        if cur_total_shares == 0 {
            return 0;
        }
        Self::calc_assets_to_redeem(
            shares,
            Self::total_managed_assets(&env, &token),
            cur_total_shares,
        )
    }

    /// Raw LP share balance for `provider` in the `token` pool.
    pub fn get_shares(env: Env, provider: Address, token: Address) -> i128 {
        Self::read_shares(&env, &provider, &token)
    }

    /// Current LP share price scaled by `SHARE_PRICE_SCALE`.
    /// `1_000_000` means 1.0 underlying asset per share.
    /// Price includes proportional value of outstanding loans and applies
    /// the same virtual shares/assets offset as `deposit`/`redeem`, so this
    /// view is always consistent with actual settlement.
    pub fn get_share_price(env: Env, token: Address) -> i128 {
        let total_shares = Self::total_shares(&env, &token);
        if total_shares <= 0 {
            return Self::SHARE_PRICE_SCALE;
        }

        let assets_num = Self::total_managed_assets(&env, &token)
            .checked_add(Self::VIRTUAL_ASSETS)
            .expect("virtual assets overflow");
        let shares_den = total_shares
            .checked_add(Self::VIRTUAL_SHARES)
            .expect("virtual shares overflow");
        let numerator = assets_num
            .checked_mul(Self::SHARE_PRICE_SCALE)
            .expect("share price overflow");
        money::round_div(numerator, shares_den, money::RoundingMode::Floor)
            .expect("share price overflow")
    }

    /// Burn `shares` LP tokens and receive the proportional underlying assets.
    ///
    /// The redemption value is derived from internally tracked accounting
    /// (`total_managed_assets`), which automatically includes any yield
    /// realized via `distribute_yield` since the shares were minted — no
    /// separate claim step is required.
    ///
    /// `min_assets_out` is the caller's slippage bound: if the computed
    /// `assets_to_return` would be less than `min_assets_out`, the call
    /// reverts with `PoolError::MinAssetsNotMet` instead of settling at a
    /// worse price than the caller expected (#1380).
    pub fn withdraw(
        env: Env,
        provider: Address,
        token: Address,
        shares: i128,
        min_assets_out: i128,
    ) -> Result<(), PoolError> {
        provider.require_auth();
        Self::assert_not_paused(&env)?;
        Self::assert_withdrawals_not_paused(&env)?;
        Self::assert_withdrawal_cooldown_elapsed(&env, &provider, &token);
        Self::redeem_shares(&env, &provider, &token, shares, min_assets_out).map(|_| ())
    }

    /// Same as `withdraw` but bypasses the pause flag and cooldown. Still
    /// enforces `min_assets_out`.
    ///
    /// Emits an `EmergencySolvencyProof` event with the live idle balance
    /// before and after the payout and the post-payout managed assets, so
    /// off-chain monitors can verify the pool stayed solvent on every
    /// emergency exit.
    pub fn emergency_withdraw(
        env: Env,
        provider: Address,
        token: Address,
        shares: i128,
        min_assets_out: i128,
    ) -> Result<(), PoolError> {
        provider.require_auth();
        let idle_before = Self::read_pool_balance(&env, &token);
        let assets_paid = Self::redeem_shares(&env, &provider, &token, shares, min_assets_out)?;
        let idle_after = Self::read_pool_balance(&env, &token);
        let managed_after = Self::total_managed_assets(&env, &token);
        // Solvency invariant: the payout was drawn from idle liquidity and
        // neither the live balance nor the tracked assets went negative.
        if idle_after < 0 || managed_after < 0 || idle_before - idle_after != assets_paid {
            return Err(PoolError::InsufficientLiquidity);
        }
        emergency_solvency_proof(
            &env,
            provider,
            token,
            (assets_paid, idle_before, idle_after, managed_after),
        );
        Ok(())
    }

    // ── Cooldown views ────────────────────────────────────────────────────

    /// Ledger sequence at which the provider may withdraw from `token`.
    ///
    /// Returns 0 when the cooldown is disabled, the provider has no deposit
    /// timestamp, or the cooldown has already elapsed.
    pub fn get_withdrawal_available_at(env: Env, provider: Address, token: Address) -> u32 {
        let cooldown = Self::withdrawal_cooldown(&env);
        if cooldown == 0 {
            return 0;
        }

        let Some(deposit_ledger) = Self::read_deposit_timestamp(&env, &provider, &token) else {
            return 0;
        };

        deposit_ledger.saturating_add(cooldown)
    }

    /// Number of ledgers remaining before the provider may withdraw from `token`.
    ///
    /// Returns 0 when no cooldown is active, the cooldown has already expired,
    /// or the provider has no deposit timestamp.
    pub fn get_withdraw_cooldown_left(env: Env, provider: Address, token: Address) -> u32 {
        let available_at =
            Self::get_withdrawal_available_at(env.clone(), provider.clone(), token.clone());
        if available_at == 0 {
            return 0;
        }

        let current = env.ledger().sequence();
        if current >= available_at {
            return 0;
        }
        available_at - current
    }

    // ── Queries ───────────────────────────────────────────────────────────

    pub fn get_pool_stats(env: Env, token: Address) -> PoolStats {
        let total_deposits = Self::total_deposits(&env, &token);
        let total_shares = Self::total_shares(&env, &token);
        let pool_token_balance = Self::read_pool_balance(&env, &token);

        // Utilisation: portion of tracked principal currently out on loan.
        let utilization_bps = if total_deposits > 0 && pool_token_balance < total_deposits {
            let borrowed = total_deposits - pool_token_balance;
            let numerator = borrowed.checked_mul(10_000).expect("utilisation overflow");
            money::round_div(numerator, total_deposits, money::RoundingMode::Floor)
                .expect("utilisation overflow") as u32
        } else {
            0
        };

        PoolStats {
            total_deposits,
            total_shares,
            pool_token_balance,
            depositor_count: Self::read_depositor_count(&env, &token),
            total_yield_distributed: Self::total_yield_distributed(&env, &token),
            utilization_bps,
            total_managed_assets: Self::total_managed_assets(&env, &token),
        }
    }

    // ── Admin governance ──────────────────────────────────────────────────

    pub fn propose_admin(env: Env, new_admin: Address) {
        let current_admin = Self::admin(&env);
        current_admin.require_auth();

        env.storage()
            .instance()
            .set(&DataKey::ProposedAdmin, &new_admin);
        Self::bump_instance_ttl(&env);

        admin_proposed(&env, current_admin.clone(), new_admin.clone());
    }

    pub fn accept_admin(env: Env) -> Result<(), PoolError> {
        let previous_admin = Self::admin(&env);
        let proposed_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::ProposedAdmin)
            .ok_or(PoolError::NoProposedAdmin)?;
        proposed_admin.require_auth();

        env.storage()
            .instance()
            .set(&DataKey::Admin, &proposed_admin);
        env.storage().instance().remove(&DataKey::ProposedAdmin);
        Self::bump_instance_ttl(&env);

        admin_transferred(
            &env,
            previous_admin,
            proposed_admin.clone(),
            Symbol::new(&env, "accept"),
        );
        Ok(())
    }

    pub fn set_admin(env: Env, new_admin: Address) {
        let current_admin = Self::admin(&env);
        current_admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &new_admin);
        env.storage().instance().remove(&DataKey::ProposedAdmin);
        Self::bump_instance_ttl(&env);

        admin_transferred(&env, current_admin, new_admin, Symbol::new(&env, "govern"));
    }

    pub fn pause(env: Env) {
        Self::admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Paused, &true);
        Self::bump_instance_ttl(&env);

        pool_paused(&env);
    }

    pub fn unpause(env: Env) {
        Self::admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Paused, &false);
        Self::bump_instance_ttl(&env);

        pool_unpaused(&env);
    }

    pub fn is_paused(env: Env) -> bool {
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Set granular pause flags for deposits, withdrawals, and yield distribution.
    /// Each boolean parameter indicates whether to pause (true) or allow (false) that operation.
    pub fn set_pause_flags(
        env: Env,
        pause_deposits: bool,
        pause_withdrawals: bool,
        pause_yield: bool,
    ) {
        Self::admin(&env).require_auth();
        let flags = PauseFlags::new(pause_deposits, pause_withdrawals, pause_yield);
        env.storage().instance().set(&DataKey::PauseFlags, &flags);
        Self::bump_instance_ttl(&env);
        pause_flags_updated(&env, flags);
    }

    /// Pause only deposits while allowing withdrawals and yield distribution.
    pub fn pause_deposits_only(env: Env) {
        Self::admin(&env).require_auth();
        let mut flags = Self::read_pause_flags(&env);
        flags.pause_deposits();
        env.storage().instance().set(&DataKey::PauseFlags, &flags);
        Self::bump_instance_ttl(&env);
        pause_flags_updated(&env, flags);
    }

    /// Pause only withdrawals while allowing deposits and yield distribution.
    pub fn pause_withdrawals_only(env: Env) {
        Self::admin(&env).require_auth();
        let mut flags = Self::read_pause_flags(&env);
        flags.pause_withdrawals();
        env.storage().instance().set(&DataKey::PauseFlags, &flags);
        Self::bump_instance_ttl(&env);
        pause_flags_updated(&env, flags);
    }

    /// Pause only yield distribution while allowing deposits and withdrawals.
    pub fn pause_yield_only(env: Env) {
        Self::admin(&env).require_auth();
        let mut flags = Self::read_pause_flags(&env);
        flags.pause_yield();
        env.storage().instance().set(&DataKey::PauseFlags, &flags);
        Self::bump_instance_ttl(&env);
        pause_flags_updated(&env, flags);
    }

    /// Unpause deposits (does not affect withdrawals or yield distribution).
    pub fn unpause_deposits(env: Env) {
        Self::admin(&env).require_auth();
        let mut flags = Self::read_pause_flags(&env);
        flags.unpause_deposits();
        env.storage().instance().set(&DataKey::PauseFlags, &flags);
        Self::bump_instance_ttl(&env);
        pause_flags_updated(&env, flags);
    }

    /// Unpause withdrawals (does not affect deposits or yield distribution).
    pub fn unpause_withdrawals(env: Env) {
        Self::admin(&env).require_auth();
        let mut flags = Self::read_pause_flags(&env);
        flags.unpause_withdrawals();
        env.storage().instance().set(&DataKey::PauseFlags, &flags);
        Self::bump_instance_ttl(&env);
        pause_flags_updated(&env, flags);
    }

    /// Unpause yield distribution (does not affect deposits or withdrawals).
    pub fn unpause_yield(env: Env) {
        Self::admin(&env).require_auth();
        let mut flags = Self::read_pause_flags(&env);
        flags.unpause_yield();
        env.storage().instance().set(&DataKey::PauseFlags, &flags);
        Self::bump_instance_ttl(&env);
        pause_flags_updated(&env, flags);
    }

    /// Unpause all operations.
    pub fn unpause_all(env: Env) {
        Self::admin(&env).require_auth();
        let flags = PauseFlags::none();
        env.storage().instance().set(&DataKey::PauseFlags, &flags);
        Self::bump_instance_ttl(&env);
        pause_flags_updated(&env, flags);
    }

    /// Get the current granular pause flags as a raw u32.
    /// Bit 0: deposits paused, Bit 1: withdrawals paused, Bit 2: yield distribution paused.
    pub fn get_pause_flags_raw(env: Env) -> u32 {
        let flags = Self::read_pause_flags(&env);
        flags.flags
    }

    /// Check if deposits are currently paused.
    pub fn is_deposits_paused(env: Env) -> bool {
        let flags = Self::read_pause_flags(&env);
        flags.is_deposits_paused()
    }

    /// Check if withdrawals are currently paused.
    pub fn is_withdrawals_paused(env: Env) -> bool {
        let flags = Self::read_pause_flags(&env);
        flags.is_withdrawals_paused()
    }

    /// Check if yield distribution is currently paused.
    pub fn is_yield_paused(env: Env) -> bool {
        let flags = Self::read_pause_flags(&env);
        flags.is_yield_paused()
    }

    /// Check if any operation is paused.
    pub fn is_any_paused(env: Env) -> bool {
        let flags = Self::read_pause_flags(&env);
        flags.is_any_paused()
    }

    pub fn get_total_outstanding(env: Env, token: Address) -> i128 {
        Self::read_total_outstanding(&env, &token)
    }

    pub fn adjust_outstanding(env: Env, token: Address, delta: i128) {
        let lending_pool = Self::admin(&env);
        lending_pool.require_auth();

        if delta == 0 {
            return;
        }

        // #1356: delta must be added, not subtracted — a positive delta means
        // outstanding debt grew (e.g. a new disbursement), a negative delta
        // means it shrank (e.g. a repayment). Subtracting inverted both cases.
        let key = DataKey::TotalOutstanding(token.clone());
        let current = Self::read_total_outstanding(&env, &token);
        let updated = current
            .checked_add(delta)
            .expect("total outstanding overflow");

        if updated < 0 {
            panic!("total outstanding underflow");
        }

        env.storage().instance().set(&key, &updated);
        Self::bump_instance_ttl(&env);
    }

    pub fn pool_balance(env: Env, token: Address) -> i128 {
        Self::read_pool_balance(&env, &token)
    }

    // ── Versioned Asset Onboarding & Hardened Retirement (#709, #714) ───

    fn append_asset_history(
        env: &Env,
        token: &Address,
        version: u32,
        from_state: AssetLifecycleState,
        to_state: AssetLifecycleState,
        actor: &Address,
        reason: &Symbol,
    ) {
        let count_key = DataKey::AssetHistoryCount(token.clone());
        let idx: u32 = env.storage().persistent().get(&count_key).unwrap_or(0);
        let entry = AssetTransitionRecord {
            version,
            from_state,
            to_state,
            actor: actor.clone(),
            ledger: env.ledger().sequence(),
            reason: reason.clone(),
        };
        let entry_key = DataKey::AssetHistoryEntry(token.clone(), idx);
        env.storage().persistent().set(&entry_key, &entry);
        Self::bump_persistent_ttl(env, &entry_key);
        env.storage().persistent().set(&count_key, &(idx + 1));
        Self::bump_persistent_ttl(env, &count_key);
        asset_lifecycle_transition(
            env,
            token.clone(),
            version,
            from_state,
            to_state,
            actor.clone(),
            reason.clone(),
        );
    }

    /// Propose a new asset for onboarding (`Proposed` state). Admin-only (#709).
    pub fn propose_asset(
        env: Env,
        token: Address,
        decimals: u32,
        max_pool_size: i128,
        reason: Symbol,
    ) -> Result<AssetLifecycleRecord, PoolError> {
        let admin = Self::admin(&env);
        admin.require_auth();
        if decimals > MAX_ASSET_DECIMALS || max_pool_size < 0 {
            return Err(PoolError::InvalidAssetConfig);
        }
        let key = DataKey::AssetLifecycle(token.clone());
        if env.storage().persistent().has(&key) {
            return Err(PoolError::AssetAlreadyExists);
        }
        let now = env.ledger().sequence();
        let record = AssetLifecycleRecord {
            token: token.clone(),
            version: 1,
            state: AssetLifecycleState::Proposed,
            decimals,
            max_pool_size,
            proposed_at_ledger: now,
            updated_at_ledger: now,
            wind_down_since_ledger: 0,
            updated_by: admin.clone(),
            reason: reason.clone(),
        };
        env.storage().persistent().set(&key, &record);
        Self::bump_persistent_ttl(&env, &key);
        Self::append_asset_history(
            &env,
            &token,
            1,
            AssetLifecycleState::Proposed,
            AssetLifecycleState::Proposed,
            &admin,
            &reason,
        );
        Ok(record)
    }

    /// Mark a `Proposed` asset as `Reviewed` after compatibility validation (#709).
    pub fn review_asset(
        env: Env,
        token: Address,
        reason: Symbol,
    ) -> Result<AssetLifecycleRecord, PoolError> {
        let admin = Self::admin(&env);
        admin.require_auth();
        let key = DataKey::AssetLifecycle(token.clone());
        let mut record: AssetLifecycleRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(PoolError::AssetNotFound)?;
        if record.state != AssetLifecycleState::Proposed {
            return Err(PoolError::InvalidAssetTransition);
        }
        let from = record.state;
        record.version = record.version.checked_add(1).expect("version overflow");
        record.state = AssetLifecycleState::Reviewed;
        record.updated_at_ledger = env.ledger().sequence();
        record.updated_by = admin.clone();
        record.reason = reason.clone();
        env.storage().persistent().set(&key, &record);
        Self::bump_persistent_ttl(&env, &key);
        Self::append_asset_history(
            &env,
            &token,
            record.version,
            from,
            record.state,
            &admin,
            &reason,
        );
        Ok(record)
    }

    /// Enable a `Reviewed` asset (or recover a `Restricted` wind-down asset back to `Enabled`) (#709, #714).
    pub fn enable_asset(
        env: Env,
        token: Address,
        reason: Symbol,
    ) -> Result<AssetLifecycleRecord, PoolError> {
        let admin = Self::admin(&env);
        admin.require_auth();
        let key = DataKey::AssetLifecycle(token.clone());
        let mut record: AssetLifecycleRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(PoolError::AssetNotFound)?;
        if record.state != AssetLifecycleState::Reviewed
            && record.state != AssetLifecycleState::Restricted
        {
            return Err(PoolError::InvalidAssetTransition);
        }
        let from = record.state;
        record.version = record.version.checked_add(1).expect("version overflow");
        record.state = AssetLifecycleState::Enabled;
        record.updated_at_ledger = env.ledger().sequence();
        record.wind_down_since_ledger = 0;
        record.updated_by = admin.clone();
        record.reason = reason.clone();
        env.storage().persistent().set(&key, &record);
        Self::bump_persistent_ttl(&env, &key);
        if record.max_pool_size > 0 {
            env.storage()
                .instance()
                .set(&DataKey::MaxPoolSize(token.clone()), &record.max_pool_size);
        }
        Self::append_asset_history(
            &env,
            &token,
            record.version,
            from,
            record.state,
            &admin,
            &reason,
        );
        Ok(record)
    }

    /// Enter recoverable `Restricted` wind-down state: blocks new deposits while
    /// keeping withdrawals and loan repayments open (#709, #714).
    pub fn restrict_asset(
        env: Env,
        token: Address,
        reason: Symbol,
    ) -> Result<AssetLifecycleRecord, PoolError> {
        let admin = Self::admin(&env);
        admin.require_auth();
        let key = DataKey::AssetLifecycle(token.clone());
        let mut record: AssetLifecycleRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(PoolError::AssetNotFound)?;
        if record.state != AssetLifecycleState::Enabled {
            return Err(PoolError::InvalidAssetTransition);
        }
        let from = record.state;
        let now = env.ledger().sequence();
        record.version = record.version.checked_add(1).expect("version overflow");
        record.state = AssetLifecycleState::Restricted;
        record.updated_at_ledger = now;
        record.wind_down_since_ledger = now;
        record.updated_by = admin.clone();
        record.reason = reason.clone();
        env.storage().persistent().set(&key, &record);
        Self::bump_persistent_ttl(&env, &key);
        Self::append_asset_history(
            &env,
            &token,
            record.version,
            from,
            record.state,
            &admin,
            &reason,
        );
        Ok(record)
    }

    /// Preflight check for asset retirement preconditions (#714).
    pub fn check_asset_retirement_readiness(
        env: Env,
        token: Address,
        pending_withdrawals: i128,
    ) -> Result<AssetRetirementPreconditions, PoolError> {
        if pending_withdrawals < 0 {
            return Err(PoolError::InvalidAmount);
        }
        let record: AssetLifecycleRecord = env
            .storage()
            .persistent()
            .get(&DataKey::AssetLifecycle(token.clone()))
            .ok_or(PoolError::AssetNotFound)?;
        let total_shares = Self::total_shares(&env, &token);
        let total_managed_assets = Self::total_managed_assets(&env, &token);
        let total_outstanding = Self::read_total_outstanding(&env, &token);
        let can_retire = record.state == AssetLifecycleState::Restricted
            && total_shares == 0
            && total_managed_assets == 0
            && total_outstanding == 0
            && pending_withdrawals == 0;
        Ok(AssetRetirementPreconditions {
            state: record.state,
            total_shares,
            total_managed_assets,
            total_outstanding,
            pending_withdrawals,
            can_retire,
        })
    }

    /// Retire a `Restricted` asset once all open loans, LP shares, managed liquidity,
    /// and pending withdrawal claims are zero (#709, #714).
    pub fn retire_asset(
        env: Env,
        token: Address,
        pending_withdrawals: i128,
        reason: Symbol,
    ) -> Result<AssetLifecycleRecord, PoolError> {
        let admin = Self::admin(&env);
        admin.require_auth();
        if pending_withdrawals < 0 {
            return Err(PoolError::InvalidAmount);
        }
        let key = DataKey::AssetLifecycle(token.clone());
        let mut record: AssetLifecycleRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(PoolError::AssetNotFound)?;
        if record.state == AssetLifecycleState::Retired {
            return Err(PoolError::AssetAlreadyRetired);
        }
        if record.state != AssetLifecycleState::Restricted {
            return Err(PoolError::InvalidAssetTransition);
        }
        let total_shares = Self::total_shares(&env, &token);
        let total_managed_assets = Self::total_managed_assets(&env, &token);
        let total_outstanding = Self::read_total_outstanding(&env, &token);
        if total_shares > 0
            || total_managed_assets > 0
            || total_outstanding > 0
            || pending_withdrawals > 0
        {
            return Err(PoolError::AssetHasOutstandingLiabilities);
        }
        let from = record.state;
        record.version = record.version.checked_add(1).expect("version overflow");
        record.state = AssetLifecycleState::Retired;
        record.updated_at_ledger = env.ledger().sequence();
        record.updated_by = admin.clone();
        record.reason = reason.clone();
        env.storage().persistent().set(&key, &record);
        Self::bump_persistent_ttl(&env, &key);
        Self::append_asset_history(
            &env,
            &token,
            record.version,
            from,
            record.state,
            &admin,
            &reason,
        );
        Ok(record)
    }

    /// Read the current versioned asset lifecycle state (#709).
    pub fn get_asset_lifecycle(env: Env, token: Address) -> Option<AssetLifecycleRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::AssetLifecycle(token))
    }

    /// Read bounded paginated lifecycle history for an asset (#709, #710).
    pub fn get_asset_lifecycle_history(
        env: Env,
        token: Address,
        cursor: u32,
        limit: u32,
    ) -> Result<AssetHistoryPage, PoolError> {
        if limit == 0 || limit > MAX_SNAPSHOT_PAGE_SIZE {
            return Err(PoolError::InvalidPageLimit);
        }
        let total: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::AssetHistoryCount(token.clone()))
            .unwrap_or(0);
        let start = cursor.min(total);
        let end = start.saturating_add(limit).min(total);
        let mut items: Vec<AssetTransitionRecord> = Vec::new(&env);
        for idx in start..end {
            if let Some(entry) = env
                .storage()
                .persistent()
                .get::<_, AssetTransitionRecord>(&DataKey::AssetHistoryEntry(token.clone(), idx))
            {
                items.push_back(entry);
            }
        }
        let next_cursor = if end < total { Some(end) } else { None };
        Ok(AssetHistoryPage {
            snapshot_ledger: env.ledger().sequence(),
            token,
            total_entries: total,
            next_cursor,
            items,
        })
    }

    // ── Bounded Read-Only Portfolio Snapshots for Indexers (#710) ───────

    /// Paginated read-only snapshot of LP positions for `token` using a stable
    /// append-only depositor cursor and enforcing `1 <= limit <= MAX_SNAPSHOT_PAGE_SIZE`.
    pub fn get_pool_positions_snapshot(
        env: Env,
        token: Address,
        cursor: u32,
        limit: u32,
    ) -> Result<PoolPositionsSnapshotPage, PoolError> {
        if limit == 0 || limit > MAX_SNAPSHOT_PAGE_SIZE {
            return Err(PoolError::InvalidPageLimit);
        }
        let total_entries: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::TokenDepositorCount(token.clone()))
            .unwrap_or(0);
        let total_managed = Self::total_managed_assets(&env, &token);
        let total_shares = Self::total_shares(&env, &token);
        let start = cursor.min(total_entries);
        let end = start.saturating_add(limit).min(total_entries);

        let mut items: Vec<LenderPositionSnapshot> = Vec::new(&env);
        for idx in start..end {
            if let Some(provider) = env
                .storage()
                .persistent()
                .get::<_, Address>(&DataKey::TokenDepositorAt(token.clone(), idx))
            {
                let shares = Self::read_shares(&env, &provider, &token);
                let estimated_assets = if shares > 0 {
                    Self::calc_assets_to_redeem(shares, total_managed, total_shares)
                } else {
                    0
                };
                let deposit_ledger: u32 = env
                    .storage()
                    .persistent()
                    .get(&DataKey::DepositTimestamp(provider.clone(), token.clone()))
                    .unwrap_or(0);
                items.push_back(LenderPositionSnapshot {
                    provider,
                    shares,
                    estimated_assets,
                    deposit_ledger,
                });
            }
        }
        let next_cursor = if end < total_entries { Some(end) } else { None };
        Ok(PoolPositionsSnapshotPage {
            snapshot_ledger: env.ledger().sequence(),
            token,
            total_managed_assets: total_managed,
            total_shares,
            total_entries,
            next_cursor,
            items,
        })
    }

    /// Return the standardized contract event schema version (#711).
    pub fn get_event_schema_version(_env: Env) -> EventSchemaMeta {
        EventSchemaMeta {
            major: EVENT_SCHEMA_MAJOR,
            minor: EVENT_SCHEMA_MINOR,
        }
    }
}

#[cfg(test)]
mod test;

// Security issue #356: commission invariant-based economic attack review.
// Covers share-price inflation, donation attacks, late-join yield extraction,
// granular pause gates, and slippage guard correctness.
#[cfg(test)]
mod commission_invariants;
