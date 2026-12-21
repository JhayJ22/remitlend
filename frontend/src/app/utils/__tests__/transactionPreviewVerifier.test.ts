import {
  Account,
  Address,
  Keypair,
  nativeToScVal,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  decodeUnsignedTransactionXdr,
  reconcilePreviewWithDecodedXdr,
} from "../transactionPreviewVerifier";
import { DEFAULT_TESTNET_PASSPHRASE } from "../stellarNetwork";

const BORROWER = Keypair.random().publicKey();
const OTHER_BORROWER = Keypair.random().publicKey();
const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const OTHER_CONTRACT_ID = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBR22";

function buildTestLoanRequestXdr(overrides?: {
  borrower?: string;
  contractId?: string;
  functionName?: string;
  amountStroops?: bigint;
  feeStroops?: string;
  maxTime?: number;
  networkPassphrase?: string;
}) {
  const borrower = overrides?.borrower ?? BORROWER;
  const contractId = overrides?.contractId ?? CONTRACT_ID;
  const functionName = overrides?.functionName ?? "request_loan";
  const amountStroops = overrides?.amountStroops ?? 500_000_000n;
  const feeStroops = overrides?.feeStroops ?? "100";
  const maxTime = overrides?.maxTime ?? Math.floor(Date.now() / 1000) + 600;
  const networkPassphrase = overrides?.networkPassphrase ?? DEFAULT_TESTNET_PASSPHRASE;

  const account = new Account(borrower, "100");
  const args =
    functionName === "repay_loan"
      ? [
          new Address(borrower).toScVal(),
          nativeToScVal(1n, { type: "u64" }),
          nativeToScVal(amountStroops, { type: "i128" }),
        ]
      : [
          new Address(borrower).toScVal(),
          nativeToScVal(amountStroops, { type: "i128" }),
          nativeToScVal(30n, { type: "u32" }),
        ];

  const tx = new TransactionBuilder(account, {
    fee: feeStroops,
    networkPassphrase,
    timebounds: { minTime: 0, maxTime },
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(contractId).toScAddress(),
            functionName,
            args,
          }),
        ),
        auth: [],
      }),
    )
    .build();

  return { xdr: tx.toXDR(), maxTime };
}

describe("transactionPreviewVerifier (#684)", () => {
  it("decodes network, contract, action, amount, fee, recipient, and expiry from unsigned XDR", () => {
    const { xdr: unsignedXdr, maxTime } = buildTestLoanRequestXdr();
    const decoded = decodeUnsignedTransactionXdr(unsignedXdr, DEFAULT_TESTNET_PASSPHRASE);

    expect(decoded.network).toBe("Stellar Testnet");
    expect(decoded.contractAddress).toBe(CONTRACT_ID);
    expect(decoded.action).toBe("request_loan");
    expect(decoded.actionLabel).toBe("Request Loan");
    expect(decoded.amountStroops).toBe("500000000");
    expect(decoded.feeStroops).toBe("100");
    expect(decoded.recipient).toBe(BORROWER);
    expect(decoded.expiresAtUnix).toBe(maxTime);
    expect(decoded.expiresAtIso).toBe(new Date(maxTime * 1000).toISOString());
  });

  it("reconciles successfully when preview matches decoded XDR", () => {
    const { xdr: unsignedXdr, maxTime } = buildTestLoanRequestXdr();
    const result = reconcilePreviewWithDecodedXdr(
      {
        network: "Stellar Testnet",
        contractAddress: CONTRACT_ID,
        action: "Request Loan",
        amountStroops: "500000000",
        feeStroops: "100",
        recipient: BORROWER,
        expiresAtUnix: maxTime,
      },
      unsignedXdr,
      DEFAULT_TESTNET_PASSPHRASE,
    );

    expect(result.ok).toBe(true);
    expect(result.mismatches).toHaveLength(0);
  });

  it("blocks when contract, action, amount, fee, recipient, or expiry differs", () => {
    const { xdr: unsignedXdr, maxTime } = buildTestLoanRequestXdr();
    const result = reconcilePreviewWithDecodedXdr(
      {
        network: "Stellar Mainnet",
        contractAddress: OTHER_CONTRACT_ID,
        action: "Repay Loan",
        amountStroops: "999999999",
        feeStroops: "500",
        recipient: OTHER_BORROWER,
        expiresAtUnix: maxTime + 120,
      },
      unsignedXdr,
      DEFAULT_TESTNET_PASSPHRASE,
    );

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("Decoded transaction data differs from preview");
    expect(result.mismatches.map((m) => m.field)).toEqual([
      "network",
      "contract",
      "action",
      "amount",
      "fee",
      "recipient",
      "expiry",
    ]);
  });

  it("blocks expired transactions", () => {
    const pastTime = Math.floor(Date.now() / 1000) - 60;
    const { xdr: unsignedXdr } = buildTestLoanRequestXdr({ maxTime: pastTime });

    const result = reconcilePreviewWithDecodedXdr(
      {
        network: "Stellar Testnet",
        contractAddress: CONTRACT_ID,
        action: "Request Loan",
        amountStroops: "500000000",
        feeStroops: "100",
        recipient: BORROWER,
        expiresAtUnix: pastTime,
      },
      unsignedXdr,
      DEFAULT_TESTNET_PASSPHRASE,
    );

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("Transaction signature request has expired");
  });

  it("blocks malformed XDR", () => {
    const result = reconcilePreviewWithDecodedXdr(
      { network: "Stellar Testnet" },
      "NOT_VALID_XDR",
      DEFAULT_TESTNET_PASSPHRASE,
    );

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("Unable to decode transaction XDR");
    expect(result.mismatches[0]?.field).toBe("xdr");
  });
});
