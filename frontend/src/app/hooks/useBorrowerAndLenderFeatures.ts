"use client";

import { useMutation, useQuery } from "@tanstack/react-query";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

export type TerminalLoanStatus = "repaid" | "defaulted" | "liquidated" | "cancelled";

export interface ArchivedLoanItem {
  loanId: number;
  borrowerAddress: string;
  authoritativeStatus: TerminalLoanStatus;
  principalStroops: string;
  interestStroops: string;
  totalRepaidStroops: string;
  settlementReference: {
    txHash: string;
    ledger: number;
    settledAt: string;
    eventType: string;
  };
  approvedAt: string | null;
  closedAt: string;
}

export interface BorrowerLoanArchiveResponse {
  success: boolean;
  data: {
    borrower: string;
    items: ArchivedLoanItem[];
  };
  pageInfo: {
    hasNext: boolean;
    nextCursor: string | null;
    limit: number;
  };
}

export type ScheduleAlternativeId =
  | "STANDARD_MONTHLY"
  | "BIWEEKLY_ACCELERATED"
  | "EXTENDED_TERM";

export interface ScheduleAlternativePreviewDto {
  alternativeId: ScheduleAlternativeId;
  label: string;
  termDays: number;
  installmentCount: number;
  effectiveRateBps: number;
  totalPrincipalStroops: string;
  totalInterestStroops: string;
  totalFeeStroops: string;
  totalDueStroops: string;
  constraints: {
    minTermDays: number;
    maxTermDays: number;
    minInstallmentStroops: string;
    rateAdjustmentBps: number;
    modificationFeeStroops: string;
    roundingMode: string;
    allocationRule: string;
  };
}

export interface RepaymentSchedulePreviewDto {
  previewId: string;
  loanId: number;
  borrowerAddress: string;
  contractModified: false;
  requiresExplicitAcceptance: true;
  createdAt: string;
  expiresAt: string;
  termsDigest: string;
  alternatives: ScheduleAlternativePreviewDto[];
}

export interface LiquidityForecastDto {
  forecastId: string;
  poolId: string;
  depositorAddress: string;
  positionStroops: string;
  isGuaranteed: false;
  forecastLabel: "NON_GUARANTEED_ESTIMATE";
  disclaimer: string;
  assumptions: string[];
  snapshotAt: string;
  generatedAt: string;
  horizons: Array<{
    horizonLabel: "IMMEDIATE" | "7D" | "30D" | "90D" | "FULL_MATURITY";
    horizonDays: number;
    estimatedAvailableStroops: string;
    expectedShareOfPositionBps: number;
    blockedByCooldownStroops: string;
    blockedByQueueOrLoansStroops: string;
    expectedAvailableAt: string;
  }>;
}

export interface YieldAttributionDto {
  depositorAddress: string;
  allocationRule: "largest_remainder";
  breakdown: {
    interestStroops: string;
    feeStroops: string;
    incentiveStroops: string;
    roundingStroops: string;
    totalRealizedYieldStroops: string;
  };
  reconciliation: {
    status: "RECONCILED" | "DISCREPANCY_DETECTED";
    reportedTotalStroops: string;
    poolAccountingTotalStroops: string;
    eventHistoryTotalStroops: string;
    accountingDeltaStroops: string;
    eventHistoryDeltaStroops: string;
    allocationRule: "largest_remainder";
  };
  events: Array<{
    eventId: string;
    txHash: string;
    ledger: number;
    ledgerClosedAt: string;
    eventType: string;
    category: "INTEREST" | "FEES" | "INCENTIVES" | "ROUNDING";
    poolGrossAmountStroops: string;
    attributedStroops: string;
    roundingAdjustmentStroops: string;
  }>;
  deduplicatedEventCount: number;
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  if (!res.ok) {
    throw new Error(`Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export function formatStroopsDisplay(stroopsStr: string): string {
  try {
    const val = BigInt(stroopsStr);
    const neg = val < 0n;
    const abs = neg ? -val : val;
    const whole = abs / 10_000_000n;
    const frac = ((abs % 10_000_000n) / 100_000n).toString().padStart(2, "0");
    return `${neg ? "-" : ""}$${whole.toString()}.${frac}`;
  } catch {
    return "$0.00";
  }
}

export function useBorrowerLoanArchive(
  borrowerAddress: string | undefined,
  params: { status?: TerminalLoanStatus | "all"; q?: string; cursor?: string | null; limit?: number },
) {
  const qs = new URLSearchParams();
  if (params.status && params.status !== "all") qs.set("status", params.status);
  if (params.q?.trim()) qs.set("q", params.q.trim());
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.limit) qs.set("limit", String(params.limit));

  return useQuery<BorrowerLoanArchiveResponse>({
    queryKey: ["loans", "archive", borrowerAddress ?? "", qs.toString()],
    queryFn: () =>
      fetchJson<BorrowerLoanArchiveResponse>(
        `/api/v1/loans/borrower/${borrowerAddress}/archive?${qs.toString()}`,
      ),
    enabled: Boolean(borrowerAddress),
  });
}

export function usePreviewRepaymentSchedules(loanId: string) {
  return useMutation<RepaymentSchedulePreviewDto, Error, { alternatives?: ScheduleAlternativeId[] }>({
    mutationFn: async (body) => {
      const res = await fetchJson<{ success: boolean; data: RepaymentSchedulePreviewDto }>(
        `/api/v1/loans/${loanId}/schedule-previews`,
        { method: "POST", body: JSON.stringify(body) },
      );
      return res.data;
    },
  });
}

export function useAcceptRepaymentSchedule(loanId: string) {
  return useMutation<
    { acceptanceId: string; submissionReady: boolean; contractModified: false },
    Error,
    {
      previewId: string;
      selectedAlternative: ScheduleAlternativeId;
      termsDigest: string;
      explicitlyAccepted: boolean;
    }
  >({
    mutationFn: async (body) => {
      const res = await fetchJson<{
        success: boolean;
        data: { acceptanceId: string; submissionReady: boolean; contractModified: false };
      }>(`/api/v1/loans/${loanId}/schedule-previews/accept`, {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify(body),
      });
      return res.data;
    },
  });
}

export function useLiquidityForecast(address: string | undefined) {
  return useQuery<LiquidityForecastDto>({
    queryKey: ["pool", "liquidity-forecast", address ?? ""],
    queryFn: async () => {
      const res = await fetchJson<{ success: boolean; data: LiquidityForecastDto }>(
        `/api/pool/depositor/${address}/liquidity-forecast`,
      );
      return res.data;
    },
    enabled: Boolean(address),
  });
}

export function useYieldAttribution(address: string | undefined) {
  return useQuery<YieldAttributionDto>({
    queryKey: ["pool", "yield-attribution", address ?? ""],
    queryFn: async () => {
      const res = await fetchJson<{ success: boolean; data: YieldAttributionDto }>(
        `/api/pool/depositor/${address}/yield-attribution`,
      );
      return res.data;
    },
    enabled: Boolean(address),
  });
}
