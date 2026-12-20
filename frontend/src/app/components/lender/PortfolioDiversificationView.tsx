"use client";

import { PieChart, AlertTriangle } from "lucide-react";

export interface DiversificationBucket {
  key: string;
  label: string;
  exposureStroops: string;
  shareBps: number;
  positionCount: number;
  status: "ok" | "zero_exposure" | "missing_data";
  thresholdBps: number | null;
  exceedsThreshold: boolean;
  headroomBps: number | null;
}

export interface ConcentrationAlert {
  dimension: "asset" | "pool" | "borrowerRiskBand" | "maturity";
  key: string;
  kind: "THRESHOLD_EXCEEDED" | "MISSING_DATA";
  message: string;
}

export interface PortfolioDiversificationReport {
  lenderAddress: string;
  totalExposureStroops: string;
  positionCount: number;
  byAsset: DiversificationBucket[];
  byPool: DiversificationBucket[];
  byBorrowerRiskBand: DiversificationBucket[];
  byMaturity: DiversificationBucket[];
  concentrationAlerts: ConcentrationAlert[];
  assumptions: string[];
}

function BucketGroup({ title, buckets }: { title: string; buckets: DiversificationBucket[] }) {
  return (
    <div className="space-y-2">
      <h4 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
        {title}
      </h4>
      <div className="space-y-2">
        {buckets.length === 0 ? (
          <p className="text-xs text-gray-500 dark:text-zinc-400">No positions recorded.</p>
        ) : (
          buckets.map((bucket) => (
            <div
              key={bucket.key}
              className="rounded-lg border border-gray-100 p-3 text-xs dark:border-zinc-800 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-gray-900 dark:text-zinc-100">
                    {bucket.label}
                  </span>
                  {bucket.status === "missing_data" && (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                      Missing Data
                    </span>
                  )}
                  {bucket.status === "zero_exposure" && (
                    <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-600 dark:bg-zinc-800 dark:text-zinc-400">
                      Zero Exposure (0)
                    </span>
                  )}
                  {bucket.exceedsThreshold && (
                    <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-800 dark:bg-red-900/40 dark:text-red-300">
                      Threshold Exceeded
                    </span>
                  )}
                </div>
                <span className="font-mono text-gray-700 dark:text-zinc-300">
                  {bucket.exposureStroops} stroops ({(bucket.shareBps / 100).toFixed(2)}%)
                </span>
              </div>
              {bucket.thresholdBps !== null && (
                <div className="flex justify-between text-[11px] text-gray-500 dark:text-zinc-400">
                  <span>Threshold: {(bucket.thresholdBps / 100).toFixed(2)}%</span>
                  <span>
                    Headroom:{" "}
                    {bucket.headroomBps !== null
                      ? `${(bucket.headroomBps / 100).toFixed(2)}%`
                      : "—"}
                  </span>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export function PortfolioDiversificationView({
  report,
}: {
  report: PortfolioDiversificationReport;
}) {
  return (
    <section
      aria-labelledby="portfolio-diversification-heading"
      className="rounded-xl border border-gray-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950 space-y-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <PieChart className="h-5 w-5 text-blue-600 dark:text-blue-400" />
          <h3
            id="portfolio-diversification-heading"
            className="text-lg font-semibold text-gray-900 dark:text-zinc-100"
          >
            Portfolio Diversification &amp; Concentration
          </h3>
        </div>
        <span className="text-xs font-mono text-gray-600 dark:text-zinc-400">
          Total Exposure: {report.totalExposureStroops} stroops
        </span>
      </div>

      {report.concentrationAlerts.length > 0 && (
        <div
          role="alert"
          className="rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-900/50 dark:bg-amber-950/20 space-y-1.5"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
            <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
            Concentration &amp; Data Quality Alerts
          </div>
          <ul className="space-y-1 text-xs text-amber-800 dark:text-amber-300">
            {report.concentrationAlerts.map((alert, idx) => (
              <li key={idx}>• {alert.message}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <BucketGroup title="By Asset" buckets={report.byAsset} />
        <BucketGroup title="By Pool" buckets={report.byPool} />
        <BucketGroup title="By Borrower Risk Band" buckets={report.byBorrowerRiskBand} />
        <BucketGroup title="By Maturity" buckets={report.byMaturity} />
      </div>
    </section>
  );
}
