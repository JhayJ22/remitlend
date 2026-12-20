import { z } from "zod";
import { isValidStellarAddress } from "../../app/utils/stellar";
import { getPrecisionError, parseAmount } from "../../app/utils/amount";
import type { CorridorCatalogEntry } from "../../types/remittance";

/**
 * Issue #113 — shared Zod schema for the remittance form.
 * Issue #660 — versioned cross-border corridor catalog validation.
 */
export const REMITTANCE_TOKENS = ["USDC", "EURC", "PHP"] as const;
export type RemittanceToken = (typeof REMITTANCE_TOKENS)[number];

export const DEFAULT_CORRIDOR_CATALOG: CorridorCatalogEntry[] = [
  {
    corridorId: "US-PH-USDC-PHP",
    version: 1,
    originCountry: "US",
    destinationCountry: "PH",
    sendCurrency: "USDC",
    payoutCurrency: "PHP",
    minAmountMinor: "10000000",
    maxAmountMinor: "1000000000000",
    kycTierRequired: "basic",
    settlementMinSeconds: 5,
    settlementMaxSeconds: 300,
    settlementWindowLabel: "Instant - 5 mins",
    providerId: "stellar-anchor-ph",
    providerStatus: "available",
    status: "active",
  },
  {
    corridorId: "US-PH-USDC-USDC",
    version: 1,
    originCountry: "US",
    destinationCountry: "PH",
    sendCurrency: "USDC",
    payoutCurrency: "USDC",
    minAmountMinor: "10000000",
    maxAmountMinor: "1000000000000",
    kycTierRequired: "basic",
    settlementMinSeconds: 3,
    settlementMaxSeconds: 15,
    settlementWindowLabel: "3 - 15 secs",
    providerId: "stellar-dex",
    providerStatus: "available",
    status: "active",
  },
  {
    corridorId: "EU-PH-EURC-PHP",
    version: 1,
    originCountry: "EU",
    destinationCountry: "PH",
    sendCurrency: "EURC",
    payoutCurrency: "PHP",
    minAmountMinor: "10000000",
    maxAmountMinor: "1000000000000",
    kycTierRequired: "standard",
    settlementMinSeconds: 5,
    settlementMaxSeconds: 600,
    settlementWindowLabel: "Instant - 10 mins",
    providerId: "stellar-anchor-eu-ph",
    providerStatus: "available",
    status: "active",
  },
  {
    corridorId: "EU-EU-EURC-EURC",
    version: 1,
    originCountry: "EU",
    destinationCountry: "EU",
    sendCurrency: "EURC",
    payoutCurrency: "EURC",
    minAmountMinor: "10000000",
    maxAmountMinor: "1000000000000",
    kycTierRequired: "basic",
    settlementMinSeconds: 3,
    settlementMaxSeconds: 15,
    settlementWindowLabel: "3 - 15 secs",
    providerId: "stellar-dex",
    providerStatus: "available",
    status: "active",
  },
];

export function validateCorridorSelectionClient(
  corridor: CorridorCatalogEntry | undefined,
  params: {
    selectedVersion?: number;
    sendCurrency: string;
    amountDecimal: string;
  },
): string | null {
  if (!corridor) {
    return "Selected corridor is unsupported";
  }
  if (corridor.status !== "active") {
    return `Corridor ${corridor.corridorId} is ${corridor.status} and cannot be used`;
  }
  if (params.selectedVersion !== undefined && params.selectedVersion !== corridor.version) {
    return `Corridor ${corridor.corridorId} version ${params.selectedVersion} is stale (latest is v${corridor.version}). Refresh and retry.`;
  }
  if (corridor.providerStatus === "unavailable") {
    return `Provider ${corridor.providerId} is currently unavailable for ${corridor.corridorId}`;
  }
  if (corridor.sendCurrency !== params.sendCurrency.toUpperCase()) {
    return `Token ${params.sendCurrency} is not supported for corridor ${corridor.corridorId} (requires ${corridor.sendCurrency})`;
  }
  if (/^\d+(\.\d+)?$/.test(params.amountDecimal.trim())) {
    const [whole, frac = ""] = params.amountDecimal.trim().split(".");
    if (frac.length <= 7) {
      const amountMinor = BigInt(`${whole}${frac.padEnd(7, "0")}`);
      if (
        amountMinor < BigInt(corridor.minAmountMinor) ||
        amountMinor > BigInt(corridor.maxAmountMinor)
      ) {
        return `Amount is outside corridor ${corridor.corridorId} limits`;
      }
    }
  }
  return null;
}

export const MEMO_MAX_LENGTH = 28;

export const remittanceSchema = z
  .object({
    recipientAddress: z
      .string()
      .trim()
      .min(1, "Recipient address is required")
      .refine(
        isValidStellarAddress,
        "Invalid Stellar address (check the address and its checksum)",
      ),
    token: z.enum(REMITTANCE_TOKENS, { message: "Select a valid token" }),
    amount: z
      .string()
      .min(1, "Amount is required")
      .refine((value) => {
        const parsed = parseAmount(value);
        return !Number.isNaN(parsed) && parsed > 0;
      }, "Amount must be greater than 0"),
    memo: z
      .string()
      .max(MEMO_MAX_LENGTH, `Memo must be ${MEMO_MAX_LENGTH} characters or less`)
      .optional()
      .or(z.literal("")),
  })
  .superRefine((values, ctx) => {
    const precisionError = getPrecisionError(values.amount, values.token);
    if (precisionError) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["amount"],
        message: precisionError,
      });
    }
  });

export type RemittanceFormValues = z.infer<typeof remittanceSchema>;

export const REMITTANCE_FORM_DEFAULTS: RemittanceFormValues = {
  recipientAddress: "",
  token: "USDC",
  amount: "",
  memo: "",
};
