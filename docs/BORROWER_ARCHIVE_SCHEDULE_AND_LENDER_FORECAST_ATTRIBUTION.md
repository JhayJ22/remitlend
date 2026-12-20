# Borrower Archive, Repayment Schedule Previews, Liquidity Forecasting & Yield Attribution

This document specifies the domain contracts, invariants, authorization rules, and canonical money-policy guarantees for `#680`, `#681`, `#689`, and `#692`.

## 1. Searchable Borrower Archive of Completed & Closed Loans (`#680`)

- **Service:** `backend/src/services/borrowerLoanArchiveService.ts`
- **Endpoint:** `GET /api/v1/loans/borrower/:borrower/archive`
- **UI:** `frontend/src/app/components/borrower/LoanArchivePanel.tsx` (integrated in `LoansPageClient.tsx`)
- **Supported terminal states:** `repaid`, `defaulted`, `liquidated`, `cancelled`. Non-terminal status filters (e.g. `active`) are rejected with `400 INVALID_TERMINAL_STATUS`.
- **Ownership & access control:** Requires JWT authentication (`read:loans`) and exact wallet ownership (`actorAddress === borrowerAddress`); mismatched callers fail with `403 OWNERSHIP_VIOLATION`.
- **Pagination & settlement reference:** Uses stable base64url keyset cursors (`closedAt`, `seq`) and returns exact integer stroop amounts (`principalStroops`, `interestStroops`, `totalRepaidStroops`) alongside the authoritative `settlementReference` (`txHash`, `ledger`, `settledAt`, `eventType`).
- **Compatibility:** Additive read-only endpoint; no database schema migration required.

## 2. Borrower-Requested Repayment Schedule Previews (`#681`)

- **Service:** `backend/src/services/repaymentSchedulePreviewService.ts`
- **Endpoints:**
  - `POST /api/v1/loans/:loanId/schedule-previews`
  - `POST /api/v1/loans/:loanId/schedule-previews/accept`
- **UI:** `frontend/src/app/components/borrower/RepaymentSchedulePreviewPanel.tsx` (integrated in `LoanDetailsPageClient.tsx`)
- **Canonical money policy:** All installments are computed in exact `bigint` stroops using `roundDiv(..., RoundingMode.HalfEven)` and `splitProRata` (`largest_remainder`) from `backend/src/money/decimal.ts`.
- **Supported alternatives:** `STANDARD_MONTHLY`, `BIWEEKLY_ACCELERATED`, `EXTENDED_TERM`, each with explicit `minTermDays`, `maxTermDays`, `minInstallmentStroops`, `rateAdjustmentBps`, and `modificationFeeStroops`.
- **Explicit acceptance & idempotency:** Previews set `contractModified: false` and `requiresExplicitAcceptance: true` with a 15-minute TTL and SHA-256 `termsDigest`. Acceptance requires `explicitlyAccepted: true`, unexpired preview, matching `termsDigest`, and is idempotent per `(borrowerAddress, idempotencyKey)`.

## 3. Pool Maturity & Liquidity Forecasting (`#689`)

- **Service:** `backend/src/services/lenderLiquidityForecastService.ts`
- **Endpoints:**
  - `GET /api/pool/depositor/:address/liquidity-forecast`
  - `POST /api/pool/depositor/:address/liquidity-forecast/compare`
- **UI:** `frontend/src/app/components/lender/LiquidityForecastPanel.tsx` (integrated in `LendPageClient.tsx`)
- **Non-guaranteed labeling:** Every forecast sets `isGuaranteed: false`, `forecastLabel: 'NON_GUARANTEED_ESTIMATE'`, an explicit `disclaimer`, and `assumptions[]`.
- **Freshness & monitoring:** Rejects stale pool snapshots (`STALE_POOL_SNAPSHOT`) and supports idempotent comparison against actual redemption outcomes (`amountVarianceStroops`, `varianceBps`, `timingDeltaSeconds`, `monitoringStatus`).

## 4. Realized Yield Attribution by Source Event (`#692`)

- **Service:** `backend/src/services/lenderYieldAttributionService.ts`
- **Endpoint:** `GET /api/pool/depositor/:address/yield-attribution`
- **UI:** `frontend/src/app/components/lender/YieldAttributionPanel.tsx` (integrated in `LendPageClient.tsx`)
- **Allocation & reconciliation:** Attributes deduplicated source events (`InterestAccrued`, `FeeCollected`, `IncentiveDistributed`, `YieldDistributed`, `LoanRepaid`) to `interestStroops`, `feeStroops`, `incentiveStroops`, and `roundingStroops` via `splitProRata` (`largest_remainder`), and reconciles `totalRealizedYieldStroops` against `poolAccountingTotalStroops` and `eventHistoryTotalStroops` (`RECONCILED` vs `DISCREPANCY_DETECTED`).
