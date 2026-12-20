"use client";

import { FileText, Download, Info } from "lucide-react";

export interface AnnualBorrowerLineItem {
  eventId: string;
  loanId: string;
  eventType: string;
  occurredAtIso: string;
  ledgerSequence: number;
  txHash: string;
  assetCode: string;
  principalStroops: string;
  interestStroops: string;
  feeStroops: string;
  totalAmountStroops: string;
}

export interface AnnualBorrowerSummary {
  classification: "INFORMATIONAL_ONLY";
  summaryLabel: string;
  borrowerAddress: string;
  taxYear: number;
  periodStartIso: string;
  periodEndIso: string;
  jurisdictionalDisclosure: string;
  assumptions: string[];
  totals: {
    loansCount: number;
    eventCount: number;
    totalPrincipalBorrowedStroops: string;
    totalPrincipalRepaidStroops: string;
    totalInterestPaidStroops: string;
    totalFeesPaidStroops: string;
    netPrincipalBalanceChangeStroops: string;
  };
  lineItems: AnnualBorrowerLineItem[];
  sha256Digest: string;
}

interface AnnualSummaryPanelProps {
  summary: AnnualBorrowerSummary;
  onExportCsv?: () => void;
  onExportJson?: () => void;
}

export function AnnualSummaryPanel({
  summary,
  onExportCsv,
  onExportJson,
}: AnnualSummaryPanelProps) {
  return (
    <section
      aria-labelledby="annual-summary-heading"
      className="rounded-xl border border-gray-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950 space-y-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <FileText className="h-5 w-5 text-blue-600 dark:text-blue-400" />
          <div>
            <h3
              id="annual-summary-heading"
              className="text-lg font-semibold text-gray-900 dark:text-zinc-100"
            >
              {summary.taxYear} Borrower Activity &amp; Interest Summary
            </h3>
            <p className="text-xs font-medium text-blue-700 dark:text-blue-300">
              {summary.summaryLabel}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {onExportCsv && (
            <button
              type="button"
              onClick={onExportCsv}
              className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-xs font-medium hover:bg-gray-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
            >
              <Download className="h-3.5 w-3.5" />
              Export CSV
            </button>
          )}
          {onExportJson && (
            <button
              type="button"
              onClick={onExportJson}
              className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-xs font-medium hover:bg-gray-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
            >
              <Download className="h-3.5 w-3.5" />
              Export JSON
            </button>
          )}
        </div>
      </div>

      {/* Jurisdictional Limitations Disclosure */}
      <div
        role="note"
        aria-label="Jurisdictional Limitations"
        className="rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-900/50 dark:bg-amber-950/20 flex gap-3"
      >
        <Info className="h-4 w-4 text-amber-600 dark:text-amber-400 mt-0.5 flex-shrink-0" />
        <p className="text-xs text-amber-900 dark:text-amber-200">
          {summary.jurisdictionalDisclosure}
        </p>
      </div>

      {/* Summary Totals (exact integer stroops) */}
      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
        <div>
          <dt className="text-gray-500 dark:text-zinc-400">Principal Borrowed (stroops)</dt>
          <dd className="font-mono font-semibold text-gray-900 dark:text-zinc-100">
            {summary.totals.totalPrincipalBorrowedStroops}
          </dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-zinc-400">Principal Repaid (stroops)</dt>
          <dd className="font-mono font-semibold text-gray-900 dark:text-zinc-100">
            {summary.totals.totalPrincipalRepaidStroops}
          </dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-zinc-400">Interest Paid (stroops)</dt>
          <dd className="font-mono font-semibold text-gray-900 dark:text-zinc-100">
            {summary.totals.totalInterestPaidStroops}
          </dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-zinc-400">Fees Paid (stroops)</dt>
          <dd className="font-mono font-semibold text-gray-900 dark:text-zinc-100">
            {summary.totals.totalFeesPaidStroops}
          </dd>
        </div>
      </dl>

      {/* Finalized Line Items */}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-gray-200 dark:border-zinc-800 text-gray-500 dark:text-zinc-400">
            <tr>
              <th className="py-2 pr-3">Date (UTC)</th>
              <th className="py-2 pr-3">Loan</th>
              <th className="py-2 pr-3">Event</th>
              <th className="py-2 pr-3">Asset</th>
              <th className="py-2 pr-3 text-right">Principal (stroops)</th>
              <th className="py-2 pr-3 text-right">Interest (stroops)</th>
              <th className="py-2 text-right">Fee (stroops)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-zinc-900">
            {summary.lineItems.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-4 text-center text-gray-500 dark:text-zinc-400">
                  No finalized loan events recorded for {summary.taxYear}.
                </td>
              </tr>
            ) : (
              summary.lineItems.map((item) => (
                <tr key={item.eventId}>
                  <td className="py-2 pr-3 font-mono">{item.occurredAtIso}</td>
                  <td className="py-2 pr-3 font-mono">#{item.loanId}</td>
                  <td className="py-2 pr-3">{item.eventType}</td>
                  <td className="py-2 pr-3">{item.assetCode}</td>
                  <td className="py-2 pr-3 text-right font-mono">{item.principalStroops}</td>
                  <td className="py-2 pr-3 text-right font-mono">{item.interestStroops}</td>
                  <td className="py-2 text-right font-mono">{item.feeStroops}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
