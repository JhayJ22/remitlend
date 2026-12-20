"use client";

import { CheckCircle2, PieChart } from "lucide-react";
import {
  formatStroopsDisplay,
  useYieldAttribution,
} from "../../hooks/useBorrowerAndLenderFeatures";

interface YieldAttributionPanelProps {
  depositorAddress: string | undefined;
}

export function YieldAttributionPanel({ depositorAddress }: YieldAttributionPanelProps) {
  const { data, isLoading, isError } = useYieldAttribution(depositorAddress);

  return (
    <section
      aria-label="Realized yield attribution"
      className="space-y-4 rounded-3xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-950"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <PieChart className="h-5 w-5 text-indigo-600" />
          <div>
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
              Realized Yield Attribution
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Source-event breakdown using canonical largest-remainder allocation.
            </p>
          </div>
        </div>
        {data && (
          <span
            className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold ${
              data.reconciliation.status === "RECONCILED"
                ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300"
                : "bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300"
            }`}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            {data.reconciliation.status}
          </span>
        )}
      </div>

      {isLoading ? (
        <p className="text-sm text-zinc-500">Loading yield attribution...</p>
      ) : isError || !data ? (
        <p className="text-sm text-zinc-500">Connect your lender wallet to view yield attribution.</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="rounded-2xl border border-zinc-200 p-3 dark:border-zinc-800">
            <p className="text-xs text-zinc-500">Interest</p>
            <p className="mt-1 text-base font-bold text-zinc-900 dark:text-zinc-50">
              {formatStroopsDisplay(data.breakdown.interestStroops)}
            </p>
          </div>
          <div className="rounded-2xl border border-zinc-200 p-3 dark:border-zinc-800">
            <p className="text-xs text-zinc-500">Fees</p>
            <p className="mt-1 text-base font-bold text-zinc-900 dark:text-zinc-50">
              {formatStroopsDisplay(data.breakdown.feeStroops)}
            </p>
          </div>
          <div className="rounded-2xl border border-zinc-200 p-3 dark:border-zinc-800">
            <p className="text-xs text-zinc-500">Incentives</p>
            <p className="mt-1 text-base font-bold text-zinc-900 dark:text-zinc-50">
              {formatStroopsDisplay(data.breakdown.incentiveStroops)}
            </p>
          </div>
          <div className="rounded-2xl border border-zinc-200 p-3 dark:border-zinc-800">
            <p className="text-xs text-zinc-500">Rounding</p>
            <p className="mt-1 text-base font-bold text-zinc-900 dark:text-zinc-50">
              {formatStroopsDisplay(data.breakdown.roundingStroops)}
            </p>
          </div>
          <div className="rounded-2xl border border-indigo-200 bg-indigo-50/50 p-3 dark:border-indigo-900 dark:bg-indigo-950/30">
            <p className="text-xs text-indigo-700 dark:text-indigo-300">Total Realized</p>
            <p className="mt-1 text-base font-bold text-indigo-900 dark:text-indigo-100">
              {formatStroopsDisplay(data.breakdown.totalRealizedYieldStroops)}
            </p>
          </div>
        </div>
      )}
    </section>
  );
}
