/**
 * utils/transactionPreviewVerifier.ts
 *
 * Decodes Stellar/Soroban unsigned XDR transactions into plain-language fields
 * and verifies that the decoded transaction matches the user-facing preview
 * before wallet confirmation is allowed.
 */

import { Address, scValToNative, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { DEFAULT_TESTNET_PASSPHRASE } from "./stellarNetwork";

export interface DecodedTransactionSummary {
  network: string;
  networkPassphrase: string;
  contractAddress: string | null;
  action: string | null;
  actionLabel: string;
  amountStroops: string | null;
  feeStroops: string;
  feeXlm: string;
  recipient: string | null;
  expiresAtUnix: number | null;
  expiresAtIso: string | null;
}

export interface PreviewMismatch {
  field: "xdr" | "network" | "contract" | "action" | "amount" | "fee" | "recipient" | "expiry";
  label: string;
  previewValue: string;
  decodedValue: string;
}

export interface PreviewVerificationInput {
  network?: string;
  contractAddress?: string;
  action?: string;
  amount?: string;
  amountStroops?: string;
  estimatedGasFee?: string;
  feeStroops?: string;
  recipient?: string;
  expiresAt?: string;
  expiresAtUnix?: number;
}

export interface PreviewVerificationResult {
  ok: boolean;
  decoded: DecodedTransactionSummary | null;
  mismatches: PreviewMismatch[];
  reason?: string;
}

const ACTION_LABELS: Record<string, string> = {
  request_loan: "Request Loan",
  repay_loan: "Repay Loan",
  cancel_loan: "Cancel Loan",
  deposit: "Deposit to Pool",
  withdraw: "Withdraw from Pool",
};

export function resolveNetworkLabel(networkPassphrase: string): string {
  switch (networkPassphrase) {
    case "Test SDF Network ; September 2015":
      return "Stellar Testnet";
    case "Public Global Stellar Network ; September 2015":
      return "Stellar Mainnet";
    case "Test SDF Future Network ; October 2022":
      return "Stellar Futurenet";
    default:
      return networkPassphrase;
  }
}

export function formatStroopsToXlm(stroops: string): string {
  const raw = BigInt(stroops);
  const whole = raw / 10_000_000n;
  const frac = (raw % 10_000_000n).toString().padStart(7, "0");
  return `${whole}.${frac}`.replace(/\.?0+$/, (m) => (m.startsWith(".") ? ".0" : ""));
}

function normalizeXlmFeeToStroops(feeXlm: string): string | null {
  const trimmed = feeXlm.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const [wholePart, fracPart = ""] = trimmed.split(".");
  if (fracPart.length > 7) return null;
  const paddedFrac = fracPart.padEnd(7, "0");
  return (BigInt(wholePart) * 10_000_000n + BigInt(paddedFrac)).toString();
}

function normalizeAction(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function decodeScValSafely(val: xdr.ScVal): unknown {
  try {
    return scValToNative(val);
  } catch {
    return null;
  }
}

function extractInvokeContractDetails(tx: Transaction): {
  contractAddress: string | null;
  action: string | null;
  amountStroops: string | null;
  recipient: string | null;
} {
  for (const op of tx.operations) {
    if (op.type === "invokeHostFunction" && op.func) {
      const switchName = op.func.switch().name;
      if (switchName === "hostFunctionTypeInvokeContract") {
        const args = op.func.invokeContract();
        const contractAddress = Address.fromScAddress(args.contractAddress()).toString();
        const action = args.functionName().toString();
        const rawArgs = args.args().map(decodeScValSafely);

        let recipient: string | null = null;
        let amountStroops: string | null = null;

        // Heuristic aligned with RemitLend Soroban ABI:
        // request_loan(borrower, amount, term) -> recipient=borrower, amount=args[1]
        // repay_loan(borrower, loan_id, amount) -> recipient=contractAddress (pool/manager), amount=args[2]
        // generic -> first G.../C... string as recipient, last integer/bigint > 0 as amount
        if (action === "request_loan") {
          if (typeof rawArgs[0] === "string") recipient = rawArgs[0];
          if (typeof rawArgs[1] === "bigint" || typeof rawArgs[1] === "number") {
            amountStroops = BigInt(rawArgs[1]).toString();
          }
        } else if (action === "repay_loan") {
          recipient = contractAddress;
          if (typeof rawArgs[2] === "bigint" || typeof rawArgs[2] === "number") {
            amountStroops = BigInt(rawArgs[2]).toString();
          }
        } else {
          for (const arg of rawArgs) {
            if (!recipient && typeof arg === "string" && /^[GC][A-Z0-9]{55}$/.test(arg)) {
              recipient = arg;
            }
            if (typeof arg === "bigint" || typeof arg === "number") {
              amountStroops = BigInt(arg).toString();
            }
          }
        }

        return { contractAddress, action, amountStroops, recipient };
      }
    }
  }

  return { contractAddress: null, action: null, amountStroops: null, recipient: null };
}

export function decodeUnsignedTransactionXdr(
  unsignedXdr: string,
  networkPassphrase: string = DEFAULT_TESTNET_PASSPHRASE,
): DecodedTransactionSummary {
  const parsed = TransactionBuilder.fromXDR(unsignedXdr, networkPassphrase);
  if (!(parsed instanceof Transaction)) {
    throw new Error("Expected a standard Stellar Transaction envelope");
  }

  const feeStroops = parsed.fee.toString();
  const feeXlm = formatStroopsToXlm(feeStroops);
  const maxTimeRaw = parsed.timeBounds?.maxTime;
  const maxTimeNum = maxTimeRaw !== undefined ? Number(maxTimeRaw) : 0;
  const expiresAtUnix = Number.isFinite(maxTimeNum) && maxTimeNum > 0 ? maxTimeNum : null;
  const expiresAtIso = expiresAtUnix !== null ? new Date(expiresAtUnix * 1000).toISOString() : null;

  const invoke = extractInvokeContractDetails(parsed);
  const actionLabel = invoke.action
    ? (ACTION_LABELS[invoke.action] ?? invoke.action)
    : "Contract Interaction";

  return {
    network: resolveNetworkLabel(networkPassphrase),
    networkPassphrase,
    contractAddress: invoke.contractAddress,
    action: invoke.action,
    actionLabel,
    amountStroops: invoke.amountStroops,
    feeStroops,
    feeXlm,
    recipient: invoke.recipient,
    expiresAtUnix,
    expiresAtIso,
  };
}

export function reconcilePreviewWithDecodedXdr(
  preview: PreviewVerificationInput,
  unsignedXdr: string,
  networkPassphrase: string = DEFAULT_TESTNET_PASSPHRASE,
  nowMs: number = Date.now(),
): PreviewVerificationResult {
  let decoded: DecodedTransactionSummary;
  try {
    decoded = decodeUnsignedTransactionXdr(unsignedXdr, networkPassphrase);
  } catch (err) {
    return {
      ok: false,
      decoded: null,
      mismatches: [
        {
          field: "xdr",
          label: "Transaction Envelope",
          previewValue: "Valid Stellar XDR",
          decodedValue: err instanceof Error ? err.message : "Invalid XDR",
        },
      ],
      reason: "Unable to decode transaction XDR",
    };
  }

  const mismatches: PreviewMismatch[] = [];

  // 1. Network check
  if (preview.network && preview.network.toLowerCase() !== decoded.network.toLowerCase()) {
    mismatches.push({
      field: "network",
      label: "Network",
      previewValue: preview.network,
      decodedValue: decoded.network,
    });
  }

  // 2. Contract check
  if (preview.contractAddress && decoded.contractAddress) {
    if (preview.contractAddress !== decoded.contractAddress) {
      mismatches.push({
        field: "contract",
        label: "Contract",
        previewValue: preview.contractAddress,
        decodedValue: decoded.contractAddress,
      });
    }
  } else if (preview.contractAddress && !decoded.contractAddress) {
    mismatches.push({
      field: "contract",
      label: "Contract",
      previewValue: preview.contractAddress,
      decodedValue: "None in decoded transaction",
    });
  }

  // 3. Action check
  if (preview.action && decoded.action) {
    const previewNorm = normalizeAction(preview.action);
    const decodedNorm = normalizeAction(decoded.action);
    const decodedLabelNorm = normalizeAction(decoded.actionLabel);
    if (previewNorm !== decodedNorm && previewNorm !== decodedLabelNorm) {
      mismatches.push({
        field: "action",
        label: "Action",
        previewValue: preview.action,
        decodedValue: `${decoded.actionLabel} (${decoded.action})`,
      });
    }
  }

  // 4. Amount check (exact integer stroops when available, or numeric match)
  if (preview.amountStroops && decoded.amountStroops) {
    if (BigInt(preview.amountStroops) !== BigInt(decoded.amountStroops)) {
      mismatches.push({
        field: "amount",
        label: "Amount (stroops)",
        previewValue: preview.amountStroops,
        decodedValue: decoded.amountStroops,
      });
    }
  } else if (preview.amount && decoded.amountStroops) {
    const previewNum = Number(preview.amount);
    const decodedNum = Number(decoded.amountStroops);
    if (Number.isFinite(previewNum) && Math.floor(previewNum) !== decodedNum) {
      mismatches.push({
        field: "amount",
        label: "Amount",
        previewValue: preview.amount,
        decodedValue: decoded.amountStroops,
      });
    }
  }

  // 5. Fee check
  if (preview.feeStroops) {
    if (BigInt(preview.feeStroops) !== BigInt(decoded.feeStroops)) {
      mismatches.push({
        field: "fee",
        label: "Network Fee (stroops)",
        previewValue: preview.feeStroops,
        decodedValue: decoded.feeStroops,
      });
    }
  } else if (preview.estimatedGasFee) {
    const expectedStroops = normalizeXlmFeeToStroops(preview.estimatedGasFee);
    if (expectedStroops !== null && BigInt(expectedStroops) !== BigInt(decoded.feeStroops)) {
      mismatches.push({
        field: "fee",
        label: "Network Fee",
        previewValue: `${preview.estimatedGasFee} XLM (${expectedStroops} stroops)`,
        decodedValue: `${decoded.feeXlm} XLM (${decoded.feeStroops} stroops)`,
      });
    }
  }

  // 6. Recipient check
  if (preview.recipient && decoded.recipient && preview.recipient !== decoded.recipient) {
    mismatches.push({
      field: "recipient",
      label: "Recipient",
      previewValue: preview.recipient,
      decodedValue: decoded.recipient,
    });
  }

  // 7. Expiry check (mismatch or already expired)
  if (preview.expiresAtUnix !== undefined && decoded.expiresAtUnix !== null) {
    if (preview.expiresAtUnix !== decoded.expiresAtUnix) {
      mismatches.push({
        field: "expiry",
        label: "Expiry",
        previewValue: new Date(preview.expiresAtUnix * 1000).toISOString(),
        decodedValue: decoded.expiresAtIso ?? "None",
      });
    }
  }

  if (decoded.expiresAtUnix !== null && decoded.expiresAtUnix * 1000 <= nowMs) {
    return {
      ok: false,
      decoded,
      mismatches,
      reason: "Transaction signature request has expired",
    };
  }

  if (mismatches.length > 0) {
    return {
      ok: false,
      decoded,
      mismatches,
      reason: "Decoded transaction data differs from preview",
    };
  }

  return { ok: true, decoded, mismatches: [] };
}
