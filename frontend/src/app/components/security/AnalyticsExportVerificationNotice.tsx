"use client";

import { ShieldCheck } from "lucide-react";

export const ANALYTICS_EXPORT_VERIFICATION_NOTICE =
  "Each analytics export includes a signed manifest.json. The manifest records the payload SHA-256 digest, schema version, resolved filters, source checkpoints, money units, redaction policy, row count, and signing key ID. No private signing material, wallet address, or raw subject reference is included.";

export const ANALYTICS_EXPORT_VERIFICATION_ASSUMPTIONS = [
  "The signature proves the exact downloaded report bytes were sealed by RemitLend; it does not re-derive the aggregates from the ledger at verification time.",
  "Source checkpoints identify the indexed projection state used at generation time. The Stellar ledger remains the ultimate authority for money and settlement.",
  "Money amounts are exported as exact integer stroop strings (scale 7); the manifest declares the unit and rounding policy, and the export applies no currency conversion.",
  "Subject-level identifiers are replaced by daily rotating salted hashes where the report redaction policy requires it; aggregate-only reports carry no subject rows.",
];

export function AnalyticsExportVerificationNotice() {
  return (
    <div
      data-testid="analytics-export-verification-notice"
      className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 text-xs text-indigo-900 dark:border-indigo-900/60 dark:bg-indigo-950/20 dark:text-indigo-200"
    >
      <div className="flex items-center gap-2 font-semibold">
        <ShieldCheck className="h-4 w-4" aria-hidden="true" />
        Verifiable analytics export
      </div>
      <p className="mt-1" data-testid="analytics-export-verification-summary">
        {ANALYTICS_EXPORT_VERIFICATION_NOTICE}
      </p>
      <ul
        className="mt-2 list-disc space-y-1 pl-5"
        data-testid="analytics-export-verification-assumptions"
      >
        {ANALYTICS_EXPORT_VERIFICATION_ASSUMPTIONS.map((assumption) => (
          <li key={assumption}>{assumption}</li>
        ))}
      </ul>
    </div>
  );
}
