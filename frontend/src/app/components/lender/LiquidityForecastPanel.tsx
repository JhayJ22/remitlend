"use client";

import { AlertTriangle, Clock } from "lucide-react";
import {
  formatStroopsDisplay,
  useLiquidityForecast,
} from "../../hooks/useBorrowerAndLenderFeatures";

interface LiquidityForecastPanelProps {
  depositorAddress: string | undefined;
}

export function LiquidityForecastPanel({ depositorAddress }: LiquidityForecastPanelProps) {
  const { data, isLoading, isError } = useLiquidityForecast(depositorAddress);

  return (
    <section
      aria-label="Pool maturity and liquidity forecast"
      className="space-y-4 rounded-3xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-950"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Clock className="h-5 w-5 text-indigo-600" />
          <div>
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
              Maturity &amp; Liquidity Forecast
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Expected availability from published pool rules and outstanding commitments.
            </p>
          </div>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5" />
          Non-Guaranteed Estimate
        </span>
      </div>

      {isLoading ? (
        <p className="text-sm text-zinc-500">Computing liquidity forecast...</p>
      ) : isError || !data ? (
        <p className="text-sm text-zinc-500">Connect your lender wallet to view liquidity forecasts.</p>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {data.horizons.map((h) => (
              <div
                key={h.horizonLabel}
                className="rounded-2xl border border-zinc-200 p-3 dark:border-zinc-800"
              >
                <p className="text-xs font-semibold text-zinc-500">{h.horizonLabel}</p>
                <p className="mt-1 text-base font-bold text-zinc-900 dark:text-zinc-50">
                  {formatStroopsDisplay(h.estimatedAvailableStroops)}
                </p>
                <p className="text-xs text-zinc-500">
                  {(h.expectedShareOfPositionBps / 100).toFixed(1)}% of position
                </p>
              </div>
            ))}
          </div>

          <div className="rounded-2xl bg-zinc-50 p-3 text-xs text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
            <p className="font-medium text-zinc-800 dark:text-zinc-200">{data.disclaimer}</p>
            <ul className="mt-1 list-disc pl-4">
              {data.assumptions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
