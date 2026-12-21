"use client";

import { useState } from "react";
import { ShieldCheck, AlertTriangle, CheckCircle2 } from "lucide-react";

export interface LenderMandatePolicy {
  permittedAssets: string[];
  maxExposureStroops: string;
  minLiquidityStroops: string;
  maxSinglePoolShareBps: number;
  maxSingleAssetShareBps: number;
  minLiquidReserveBps: number;
  maxLockupSeconds: number;
  maxPoolUtilizationBps: number;
  minReserveCoverageBps: number;
  allowedRiskTiers: Array<"low" | "medium" | "high">;
}

export interface LenderMandateRecord {
  id: string;
  lenderAddress: string;
  version: number;
  status: "pending_approval" | "active" | "superseded" | "rejected";
  policy: LenderMandatePolicy;
  approvalDigest: string;
  proposedAt: string;
  approvedAt: string | null;
}

interface LenderMandatePanelProps {
  activeMandate: LenderMandateRecord | null;
  pendingMandate: LenderMandateRecord | null;
  onPropose?: (policy: LenderMandatePolicy, expectedActiveVersion?: number) => Promise<void>;
  onApprove?: (version: number, approvalDigest: string) => Promise<void>;
}

export function LenderMandatePanel({
  activeMandate,
  pendingMandate,
  onPropose,
  onApprove,
}: LenderMandatePanelProps) {
  const [permittedAssetsInput, setPermittedAssetsInput] = useState(
    activeMandate?.policy.permittedAssets.join(", ") ?? "USDC, XLM",
  );
  const [maxExposureStroops, setMaxExposureStroops] = useState(
    activeMandate?.policy.maxExposureStroops ?? "10000000000",
  );
  const [minLiquidityStroops, setMinLiquidityStroops] = useState(
    activeMandate?.policy.minLiquidityStroops ?? "1000000000",
  );
  const [allowedRiskTiers, setAllowedRiskTiers] = useState<Array<"low" | "medium" | "high">>(
    activeMandate?.policy.allowedRiskTiers ?? ["low", "medium"],
  );
  const [explicitApproveChecked, setExplicitApproveChecked] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const toggleTier = (tier: "low" | "medium" | "high") => {
    setAllowedRiskTiers((prev) =>
      prev.includes(tier) ? prev.filter((t) => t !== tier) : [...prev, tier],
    );
  };

  const handlePropose = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onPropose) return;
    setIsSubmitting(true);
    setStatusMessage(null);
    try {
      const permittedAssets = permittedAssetsInput
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      await onPropose(
        {
          permittedAssets,
          maxExposureStroops,
          minLiquidityStroops,
          maxSinglePoolShareBps: activeMandate?.policy.maxSinglePoolShareBps ?? 4000,
          maxSingleAssetShareBps: activeMandate?.policy.maxSingleAssetShareBps ?? 5000,
          minLiquidReserveBps: activeMandate?.policy.minLiquidReserveBps ?? 1500,
          maxLockupSeconds: activeMandate?.policy.maxLockupSeconds ?? 7776000,
          maxPoolUtilizationBps: activeMandate?.policy.maxPoolUtilizationBps ?? 8500,
          minReserveCoverageBps: activeMandate?.policy.minReserveCoverageBps ?? 1000,
          allowedRiskTiers: allowedRiskTiers.length > 0 ? allowedRiskTiers : ["low"],
        },
        activeMandate?.version ?? 0,
      );
      setStatusMessage("Policy change proposed. Explicit approval is required before activation.");
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Failed to propose mandate");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleApprove = async () => {
    if (!pendingMandate || !onApprove || !explicitApproveChecked) return;
    setIsSubmitting(true);
    setStatusMessage(null);
    try {
      await onApprove(pendingMandate.version, pendingMandate.approvalDigest);
      setExplicitApproveChecked(false);
      setStatusMessage(`Mandate v${pendingMandate.version} approved and activated.`);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Failed to approve mandate");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <section
      aria-labelledby="lender-mandate-heading"
      className="rounded-xl border border-gray-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950 space-y-5"
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-blue-600 dark:text-blue-400" />
          <h3
            id="lender-mandate-heading"
            className="text-lg font-semibold text-gray-900 dark:text-zinc-100"
          >
            Investment Mandate
          </h3>
        </div>
        {activeMandate ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-green-100 px-2.5 py-0.5 text-xs font-medium text-green-800 dark:bg-green-900/30 dark:text-green-300">
            <CheckCircle2 className="h-3.5 w-3.5" />
            Active v{activeMandate.version}
          </span>
        ) : (
          <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-700 dark:bg-zinc-800 dark:text-zinc-300">
            No Active Mandate
          </span>
        )}
      </div>

      {activeMandate && (
        <dl className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs border-b border-gray-100 pb-4 dark:border-zinc-800">
          <div>
            <dt className="text-gray-500 dark:text-zinc-400">Permitted Assets</dt>
            <dd className="font-semibold text-gray-900 dark:text-zinc-100">
              {activeMandate.policy.permittedAssets.join(", ")}
            </dd>
          </div>
          <div>
            <dt className="text-gray-500 dark:text-zinc-400">Max Exposure (stroops)</dt>
            <dd className="font-mono font-semibold text-gray-900 dark:text-zinc-100">
              {activeMandate.policy.maxExposureStroops}
            </dd>
          </div>
          <div>
            <dt className="text-gray-500 dark:text-zinc-400">Min Liquidity (stroops)</dt>
            <dd className="font-mono font-semibold text-gray-900 dark:text-zinc-100">
              {activeMandate.policy.minLiquidityStroops}
            </dd>
          </div>
          <div>
            <dt className="text-gray-500 dark:text-zinc-400">Allowed Risk Tiers</dt>
            <dd className="font-semibold text-gray-900 dark:text-zinc-100">
              {activeMandate.policy.allowedRiskTiers.join(", ")}
            </dd>
          </div>
        </dl>
      )}

      {pendingMandate && (
        <div
          role="region"
          aria-label="Pending Mandate Approval"
          className="rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-900/50 dark:bg-amber-950/20 space-y-3"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 mt-0.5" />
            <div className="text-xs text-amber-900 dark:text-amber-200">
              <p className="font-semibold">
                Pending Policy Change (v{pendingMandate.version}) — Explicit Approval Required
              </p>
              <p className="mt-1">
                Assets: {pendingMandate.policy.permittedAssets.join(", ")} | Max Exposure:{" "}
                {pendingMandate.policy.maxExposureStroops} stroops | Min Liquidity:{" "}
                {pendingMandate.policy.minLiquidityStroops} stroops | Risk Tiers:{" "}
                {pendingMandate.policy.allowedRiskTiers.join(", ")}
              </p>
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-amber-900 dark:text-amber-200 cursor-pointer">
            <input
              type="checkbox"
              checked={explicitApproveChecked}
              onChange={(e) => setExplicitApproveChecked(e.target.checked)}
              className="h-4 w-4 rounded border-amber-400"
            />
            I explicitly approve activating mandate policy v{pendingMandate.version}
          </label>
          <button
            type="button"
            onClick={handleApprove}
            disabled={!explicitApproveChecked || isSubmitting}
            className="rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
          >
            Approve &amp; Activate Policy v{pendingMandate.version}
          </button>
        </div>
      )}

      <form onSubmit={handlePropose} className="space-y-3 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <label className="block">
            <span className="text-gray-600 dark:text-zinc-400">Permitted Assets</span>
            <input
              type="text"
              value={permittedAssetsInput}
              onChange={(e) => setPermittedAssetsInput(e.target.value)}
              className="mt-1 w-full rounded-md border border-gray-300 px-2.5 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
            />
          </label>
          <label className="block">
            <span className="text-gray-600 dark:text-zinc-400">Max Exposure (stroops)</span>
            <input
              type="text"
              value={maxExposureStroops}
              onChange={(e) => setMaxExposureStroops(e.target.value)}
              className="mt-1 w-full rounded-md border border-gray-300 px-2.5 py-1.5 font-mono dark:border-zinc-700 dark:bg-zinc-900"
            />
          </label>
          <label className="block">
            <span className="text-gray-600 dark:text-zinc-400">Min Liquidity (stroops)</span>
            <input
              type="text"
              value={minLiquidityStroops}
              onChange={(e) => setMinLiquidityStroops(e.target.value)}
              className="mt-1 w-full rounded-md border border-gray-300 px-2.5 py-1.5 font-mono dark:border-zinc-700 dark:bg-zinc-900"
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <span className="text-gray-600 dark:text-zinc-400">Risk Tiers:</span>
          {(["low", "medium", "high"] as const).map((tier) => (
            <label key={tier} className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={allowedRiskTiers.includes(tier)}
                onChange={() => toggleTier(tier)}
              />
              <span className="capitalize">{tier}</span>
            </label>
          ))}
        </div>
        <button
          type="submit"
          disabled={isSubmitting}
          className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
        >
          Propose Policy Update
        </button>
      </form>

      {statusMessage && (
        <p role="status" className="text-xs text-gray-700 dark:text-zinc-300">
          {statusMessage}
        </p>
      )}
    </section>
  );
}
