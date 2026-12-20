import { useUserStore } from "../stores/useUserStore";

/**
 * Lineage-aware signed exports for regulated analytics reports (#737).
 *
 * The backend generates the canonical report bytes server-side and returns a
 * signed manifest binding those bytes to the schema version, resolved filters,
 * source checkpoints, money units, and redaction policy. Before saving, the
 * client recomputes the payload digest and refuses to persist an export whose
 * bytes do not match the sealed manifest.
 */

export type AnalyticsExportReportType =
  | "protocol_stats"
  | "settlement_exceptions"
  | "discrepancy_ledger";

export type AnalyticsExportFormat = "csv" | "json";

export interface AnalyticsExportFilters {
  from: string;
  to: string;
  bucket?: "day" | "week" | "month";
  status?: "open" | "resolved";
  severity?: "info" | "warning" | "critical";
}

export interface AnalyticsExportManifest {
  schema: string;
  manifestId: string;
  report: {
    type: AnalyticsExportReportType;
    format: AnalyticsExportFormat;
    filters: AnalyticsExportFilters;
    sha256: string;
    rowCount: number;
    generatedAt: string;
  };
  lineage: {
    sourceCheckpoints: Array<{
      source: string;
      checkpoint: string;
      status: "verified" | "suspect" | "unavailable";
    }>;
    moneyUnits: {
      unit: string;
      representation: string;
      scale: number;
      roundingMode: string;
      displayDp: number;
      amountFields: string[];
    };
    redactionPolicy: {
      policyId: string;
      subjectPseudonyms: string;
      redactedFields: string[];
      notes: string;
    };
  };
  requesterHash: string;
  issuedAt: string;
  verification: {
    algorithm: string;
    keyId: string;
    instructions: string;
  };
  signature: string;
}

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function downloadTextFile(filename: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export interface SignedAnalyticsExportInput {
  reportType: AnalyticsExportReportType;
  format?: AnalyticsExportFormat;
  filters: AnalyticsExportFilters;
}

/**
 * Requests a signed analytics export and saves two files: the canonical
 * report payload and its signed manifest. Fails without saving anything when
 * the payload digest does not match the manifest.
 */
export async function downloadSignedAnalyticsExport(
  input: SignedAnalyticsExportInput,
): Promise<AnalyticsExportManifest> {
  const token = useUserStore.getState().authToken;
  if (!token) {
    throw new Error("Sign in to export a verified analytics report.");
  }

  const response = await fetch(`${API_URL}/api/v1/analytics/reports/exports`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      reportType: input.reportType,
      format: input.format ?? "csv",
      filters: input.filters,
    }),
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message ?? `Analytics export failed (${response.status}).`);
  }

  const payload = (await response.json()) as {
    success: boolean;
    data: {
      manifest: AnalyticsExportManifest;
      payload: string;
      contentType: string;
      filename: string;
    };
  };

  const digest = await sha256Hex(payload.data.payload);
  if (digest !== payload.data.manifest.report.sha256) {
    throw new Error(
      "Analytics export digest mismatch: the downloaded bytes do not match the signed manifest.",
    );
  }

  downloadTextFile(
    `${payload.data.filename}.manifest.json`,
    JSON.stringify(payload.data.manifest, null, 2),
    "application/json",
  );
  downloadTextFile(payload.data.filename, payload.data.payload, payload.data.contentType);
  return payload.data.manifest;
}
