# Lender Planning, Comparison, Recurring Previews & Advisor Sharing

This document specifies the domain contracts, invariants, and safety guarantees for lender portfolio workflows implemented across `#686`, `#690`, `#691`, and `#694`.

## 1. Recurring Pool Contribution Previews (`#686`)

Implemented in `backend/src/services/lenderRecurringPreviewService.ts`.

- **No auto-signing:** `autoSign` is fixed at `false` and `requiresExplicitWalletSignature` is fixed at `true`. Any request attempting `autoSign: true` fails immediately with `AUTO_SIGN_PROHIBITED`.
- **Supported states:**
  - Schedule: `ACTIVE` | `PAUSED` | `CANCELLED` (`CANCELLED` is terminal).
  - Cycle: `SCHEDULED` | `PREVIEW_READY` | `AWAITING_SIGNATURE` | `EXECUTED` | `SKIPPED` | `FAILED`.
- **Fresh per-cycle wallet authorization:** `generateDueTimePreview` issues a bounded-TTL preview with a unique `authorizationNonce` and `unsignedIntentHash` without reserving or mutating funds. `authorizeAndRecordCycle` rejects expired previews, replayed nonces, and reused `walletSignatureRef` values.
- **Explicit skipped/failed visibility:** Skipped or failed cycles (e.g. `INSUFFICIENT_BALANCE`, `POOL_CAP_EXCEEDED`, `RPC_UNAVAILABLE`) are persisted with structured reason codes and returned in `getCycleSummary`.

## 2. Multi-Dimensional Pool Comparison (`#690`)

Implemented in `backend/src/services/lenderPoolComparisonService.ts`.

- **Consistent dimensions:** Every comparison evaluates asset tier, utilization (`bps`), reserve policy coverage, 30d/90d historical realized performance and default losses, liquidity restrictions (lockup, cooldown, queue depth, instant withdrawal cap), and full fee drag (management, performance, withdrawal).
- **No projected-yield-only ranking:** `PROJECTED_YIELD_ONLY` sort mode and weight vectors exceeding `3000 bps` on projected yield (or setting zero weight on risk, liquidity, or cost) are rejected with `YIELD_ONLY_RANKING_PROHIBITED`.
- **Freshness guard:** Stale pool snapshots exceeding `maxSnapshotAgeSeconds` fail atomically (`STALE_POOL_SNAPSHOT`).
- **Exact arithmetic:** All financial balances are `BigInt` stroops and all ratios are deterministic integer basis points (`0..10000`).

## 3. Controlled Read-Only Advisor Sharing (`#691`)

Implemented in `backend/src/services/lenderAdvisorSharingService.ts`.

- **Strict read-only scopes:** Grants only accept `READ_PORTFOLIO_SUMMARY`, `READ_POOL_POSITIONS`, `READ_YIELD_HISTORY`, and `READ_RISK_METRICS`. Any signing or mutation scope is rejected (`FORBIDDEN_CAPABILITY`).
- **Bounded expiry & immediate revocation:** Every link requires a bounded `ttlSeconds` (60 seconds to 30 days) and optional `maxViews`, stores only the SHA-256 hash of the opaque share token, and can be revoked immediately by the owning lender.
- **Redaction guarantees:** `resolveSharedPortfolio` enforces pool-level allowlists (`allowedPoolIds`), blocks non-read actions (`READ_ONLY_VIOLATION`), and strips wallet keys, session tokens, API secrets, lender contact PII, and all borrower PII/loan identities.
- **Auditability:** Creation, views, blocked write attempts, access denials, and revocations are recorded per grant.

## 4. Policy-Constrained Pool Allocation Planner (`#694`)

Implemented in `backend/src/services/lenderAllocationPlannerService.ts`.

- **Pure simulation mode:** Every report asserts `simulationMode: true`, `transactionSigned: false`, and `balancesMutated: false`. Passing `execute: true` is rejected (`EXECUTION_PROHIBITED_IN_SIMULATION`).
- **Hard policy constraints:** Enforces `maxSinglePoolShareBps`, `maxSingleAssetShareBps`, `minLiquidReserveBps`, `maxLockupSeconds`, `maxPoolUtilizationBps`, `minReserveCoverageBps`, `allowedRiskTiers`, `excludedPoolIds`, and `excludedAssets` using exact `BigInt` stroops.
- **Atomic rejection:** When an evaluated proposal violates any hard constraint, `feasible` is `false`, `slices` is empty, `totalAllocatedStroops` is `0n`, and all policy violations are returned without partial commitment.
