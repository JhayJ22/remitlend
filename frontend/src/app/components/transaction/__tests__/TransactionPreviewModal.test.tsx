import { render, screen, fireEvent } from "@testing-library/react";
import {
  Account,
  Address,
  Keypair,
  nativeToScVal,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { TransactionPreviewModal } from "../TransactionPreviewModal";
import { DEFAULT_TESTNET_PASSPHRASE } from "../../../utils/stellarNetwork";

const BORROWER = Keypair.random().publicKey();
const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

function buildXdr(amountStroops = 500_000_000n) {
  const account = new Account(BORROWER, "1");
  const maxTime = Math.floor(Date.now() / 1000) + 600;
  const tx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: DEFAULT_TESTNET_PASSPHRASE,
    timebounds: { minTime: 0, maxTime },
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(CONTRACT_ID).toScAddress(),
            functionName: "request_loan",
            args: [
              new Address(BORROWER).toScVal(),
              nativeToScVal(amountStroops, { type: "i128" }),
              nativeToScVal(30n, { type: "u32" }),
            ],
          }),
        ),
        auth: [],
      }),
    )
    .build();
  return { unsignedXdr: tx.toXDR(), maxTime };
}

describe("TransactionPreviewModal (#684)", () => {
  it("displays network, contract, action, amount, fee, recipient, and expiry and allows signing when XDR matches", () => {
    const { unsignedXdr, maxTime } = buildXdr(500_000_000n);
    const onConfirm = jest.fn();

    render(
      <TransactionPreviewModal
        isOpen={true}
        onClose={jest.fn()}
        onConfirm={onConfirm}
        data={{
          network: "Stellar Testnet",
          networkPassphrase: DEFAULT_TESTNET_PASSPHRASE,
          contractAddress: CONTRACT_ID,
          action: "Request Loan",
          operations: [
            {
              type: "request_loan",
              description: "Request 50 USDC loan",
              amount: "50",
              token: "USDC",
            },
          ],
          amountStroops: "500000000",
          balanceChanges: [{ token: "USDC", change: "50", isPositive: true }],
          estimatedGasFee: "0.00001",
          recipient: BORROWER,
          expiresAtUnix: maxTime,
          expiresAt: new Date(maxTime * 1000).toISOString(),
          unsignedXdr,
        }}
      />,
    );

    expect(screen.getByText("Plain-Language Signature Summary")).toBeInTheDocument();
    expect(screen.getByText("Stellar Testnet")).toBeInTheDocument();
    expect(screen.getByText(CONTRACT_ID)).toBeInTheDocument();
    expect(screen.getByText("Request Loan")).toBeInTheDocument();
    expect(screen.getByText("50 USDC")).toBeInTheDocument();
    expect(screen.getByText("0.00001 XLM")).toBeInTheDocument();
    expect(screen.getByText(BORROWER)).toBeInTheDocument();
    expect(screen.getByText(new Date(maxTime * 1000).toISOString())).toBeInTheDocument();

    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);

    const signBtn = screen.getByRole("button", { name: /Sign Transaction/i });
    expect(signBtn).toBeEnabled();
    fireEvent.click(signBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("blocks confirmation when decoded transaction data differs from the preview", () => {
    const { unsignedXdr, maxTime } = buildXdr(900_000_000n);
    const onConfirm = jest.fn();

    render(
      <TransactionPreviewModal
        isOpen={true}
        onClose={jest.fn()}
        onConfirm={onConfirm}
        data={{
          network: "Stellar Testnet",
          networkPassphrase: DEFAULT_TESTNET_PASSPHRASE,
          contractAddress: CONTRACT_ID,
          action: "Request Loan",
          operations: [
            {
              type: "request_loan",
              description: "Request 50 USDC loan",
              amount: "50",
              token: "USDC",
            },
          ],
          amountStroops: "500000000",
          balanceChanges: [{ token: "USDC", change: "50", isPositive: true }],
          estimatedGasFee: "0.00001",
          recipient: BORROWER,
          expiresAtUnix: maxTime,
          expiresAt: new Date(maxTime * 1000).toISOString(),
          unsignedXdr,
        }}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      /Signature Blocked: Decoded transaction data differs from preview/i,
    );

    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);

    const blockedBtn = screen.getByRole("button", { name: /Confirmation Blocked/i });
    expect(blockedBtn).toBeDisabled();
    fireEvent.click(blockedBtn);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
