# Safe Asset Onboarding and Rollback

This document describes how a new asset is onboarded into a pool and how to roll
back safely. It complements the on-chain validation performed at pool
initialization (`Pool.sol`) and the shared asset registry used by both the
contracts and the backend configuration validation.

## Canonical asset registry

The canonical asset registry is the single source of truth for accepted assets.
Each entry binds the following fields to the pool configuration:

- **asset identifier** — the token contract address (or symbol key) used by the pool.
- **issuer** — the account/issuer that controls the token contract.
- **network** — the network (e.g. `testnet` / `mainnet`) the asset is valid on.
- **precision (decimals)** — the supported decimal configuration for the asset.

Both the on-chain initialization and the backend configuration validation read
from this same registry. If the two disagree, deployment must fail before any
funds move.

## Onboarding sequence

1. **Register the asset** in the canonical registry with its identifier, issuer,
   network, and precision. Do not reuse an identifier that is already registered
   (duplicate registration is rejected).
2. **Validate the token contract metadata** — confirm the token contract reports
   the expected identifier, issuer, and decimals. Initialization fails closed if
   metadata is missing or does not match the registry entry.
3. **Bind to the pool configuration** — the pool stores the asset identifier,
   issuer, network, and precision. Any mismatch (wrong issuer, unsupported
   precision, wrong network) causes initialization to revert.
4. **Run backend configuration validation** — the backend validates its asset
   configuration against the same canonical registry and reports mismatches
   before deployment.
5. **Deploy / initialize the pool** only after steps 1–4 pass. Unknown assets are
   rejected; the accepted asset set is explicit.

## Rollback sequence

1. **Halt onboarding** — stop any pending deployment or initialization that
   references the asset.
2. **Remove the registry entry** (or mark it inactive) so new pools fail closed on
   the asset.
3. **Revert pool configuration** to the last known-good asset set; do not leave a
   partially bound asset in place.
4. **Re-run backend configuration validation** against the restored registry to
   confirm no mismatches remain.
5. **Record the rollback** with the reason (mismatched issuer, unsupported
   precision, wrong network, or duplicate registration) for audit.

## Failure modes (fail closed)

- Mismatched issuer → initialization reverts.
- Unsupported precision → initialization reverts.
- Wrong network → initialization reverts.
- Duplicate asset registration → registration rejected.
- Unknown asset (no registry entry) → initialization reverts.

## API reference (allowlist enforcement)

### `POST /admin/assets` (admin JWT, audit-logged)

Onboards an asset onto the allowlist. Body:

| Field | Type | Notes |
|---|---|---|
| `assetCode` | string | Stellar asset code, 1–12 alphanumeric chars |
| `issuer` | string | Issuer account (`G…`) |
| `tokenAddress` | string | Soroban token contract (`C…`); the allowlist key |
| `decimals` | integer | 0–18 |
| `minLoanAmount` / `maxLoanAmount` | string | Integer strings in the asset's smallest unit; `max >= min` |

Responses: `201` with `{ success, asset }`; `400` on validation errors or if the asset is already onboarded. Documented in Swagger under the `Admin` tag.

### Enforcement

`approve_loan` (`buildApproveLoanTx`) and pool deposit (`buildDepositTx`) check the requested token against the allowlist and fail with `400 ASSET_NOT_SUPPORTED` if it is absent. The allowlist is read from `supported_assets` and cached in-process for 5 minutes; onboarding invalidates the cache on the handling instance, other instances pick up the change when their TTL expires.

## On-chain Versioned Asset Onboarding & Retirement Lifecycle (#709, #714)

`LendingPool` enforces a versioned, auditable state machine per token address:

```
Proposed -> Reviewed -> Enabled <-> Restricted (wind-down) -> Retired (terminal)
```

| State | New deposits | Withdrawals & repayments | Allowed transitions |
|---|---|---|---|
| `Proposed` | Blocked (`AssetNotEnabled`) | N/A | `review_asset` -> `Reviewed` |
| `Reviewed` | Blocked (`AssetNotEnabled`) | N/A | `enable_asset` -> `Enabled` |
| `Enabled` | Allowed | Allowed | `restrict_asset` -> `Restricted` |
| `Restricted` | Blocked (`AssetNotEnabled`) | Allowed (wind-down) | `enable_asset` (recover) or `retire_asset` -> `Retired` |
| `Retired` | Blocked (`AssetNotEnabled`) | N/A | Terminal (`AssetAlreadyRetired` on repeat calls) |

### Hardened Retirement Preconditions (#714)

`retire_asset(token, pending_withdrawals, reason)` fails closed with `PoolError::AssetHasOutstandingLiabilities` unless ALL of the following hold:
1. Asset is in `Restricted` wind-down state (`InvalidAssetTransition` otherwise; `AssetAlreadyRetired` if already `Retired`).
2. `total_shares == 0` and `total_managed_assets == 0` (no active LP balances or reserved liquidity).
3. `total_outstanding == 0` (no open loans backed by the asset).
4. `pending_withdrawals == 0` (no queued/pending withdrawal obligations).

Operators can inspect readiness via `check_asset_retirement_readiness(token, pending_withdrawals)` and audit immutable transitions via `get_asset_lifecycle_history(token, cursor, limit)`.
