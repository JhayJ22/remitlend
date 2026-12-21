"use client";

import { useState } from "react";
import { CalendarClock, CheckCircle2 } from "lucide-react";
import {
  formatStroopsDisplay,
  useAcceptRepaymentSchedule,
  usePreviewRepaymentSchedules,
  type ScheduleAlternativeId,
} from "../../hooks/useBorrowerAndLenderFeatures";

interface RepaymentSchedulePreviewPanelProps {
  loanId: string;
  isActive: boolean;
}

export function RepaymentSchedulePreviewPanel({
  loanId,
  isActive,
}: RepaymentSchedulePreviewPanelProps) {
  const previewMutation = usePreviewRepaymentSchedules(loanId);
  const acceptMutation = useAcceptRepaymentSchedule(loanId);
  const [selectedAlt, setSelectedAlt] = useState<ScheduleAlternativeId>("STANDARD_MONTHLY");
  const [explicitlyAccepted, setExplicitlyAccepted] = useState(false);

  if (!isActive) {
    return null;
  }

  const preview = previewMutation.data;

  const handleGenerate = () => {
    setExplicitlyAccepted(false);
    previewMutation.mutate({});
  };

  const handleAccept = () => {
    if (!preview || !explicitlyAccepted) return;
    acceptMutation.mutate({
      previewId: preview.previewId,
      selectedAlternative: selectedAlt,
      termsDigest: preview.termsDigest,
      explicitlyAccepted: true,
    });
  };

  return (
    <section
      aria-label="Repayment schedule previews"
      className="space-y-4 rounded-3xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-950"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <CalendarClock className="h-5 w-5 text-indigo-600" />
          <div>
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
              Repayment Schedule Previews
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Compare canonical schedule alternatives. No contract modification occurs without explicit acceptance.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleGenerate}
          disabled={previewMutation.isPending}
          className="rounded-full bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {previewMutation.isPending ? "Calculating..." : "Preview Alternatives"}
        </button>
      </div>

      {preview && (
        <div className="space-y-4">
          <div className="grid gap-3 md:grid-cols-3">
            {preview.alternatives.map((alt) => (
              <button
                key={alt.alternativeId}
                type="button"
                onClick={() => setSelectedAlt(alt.alternativeId)}
                className={`rounded-2xl border p-4 text-left transition ${
                  selectedAlt === alt.alternativeId
                    ? "border-indigo-600 bg-indigo-50/60 dark:bg-indigo-950/30"
                    : "border-zinc-200 dark:border-zinc-800"
                }`}
              >
                <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">{alt.label}</p>
                <p className="mt-1 text-xs text-zinc-500">
                  {alt.installmentCount} installment(s) · {alt.termDays} days ·{" "}
                  {(alt.effectiveRateBps / 100).toFixed(2)}% APR
                </p>
                <p className="mt-2 text-base font-bold text-zinc-900 dark:text-zinc-50">
                  Total Due: {formatStroopsDisplay(alt.totalDueStroops)}
                </p>
                <p className="text-xs text-zinc-500">
                  Interest {formatStroopsDisplay(alt.totalInterestStroops)} · Fee{" "}
                  {formatStroopsDisplay(alt.totalFeeStroops)}
                </p>
              </button>
            ))}
          </div>

          <label className="flex items-start gap-2 rounded-2xl border border-zinc-200 p-3 text-xs text-zinc-700 dark:border-zinc-800 dark:text-zinc-300">
            <input
              type="checkbox"
              checked={explicitlyAccepted}
              onChange={(e) => setExplicitlyAccepted(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              I explicitly accept the selected repayment schedule alternative and its canonical fee/rate terms before submission (Digest: {preview.termsDigest.slice(0, 12)}...).
            </span>
          </label>

          <div className="flex items-center justify-between">
            {acceptMutation.isSuccess && (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600">
                <CheckCircle2 className="h-4 w-4" />
                Acceptance recorded ({acceptMutation.data.acceptanceId})
              </span>
            )}
            <button
              type="button"
              onClick={handleAccept}
              disabled={!explicitlyAccepted || acceptMutation.isPending}
              className="ml-auto rounded-full bg-zinc-900 px-4 py-2 text-xs font-semibold text-white disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
            >
              {acceptMutation.isPending ? "Recording..." : "Confirm Schedule Acceptance"}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
