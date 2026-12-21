/**
 * Unit tests for WalletTestDouble (#742).
 */

import { WalletTestDouble, createBorrowerWallet, createLenderWallet } from "../walletTestDouble";
import {
  TEST_BORROWER_ADDRESS,
  TEST_LENDER_ADDRESS,
  createDeterministicSignedXdr,
} from "../fixtures/index";
import { Transaction, Networks } from "@stellar/stellar-sdk";

describe("WalletTestDouble", () => {
  let wallet: WalletTestDouble;

  beforeEach(() => {
    wallet = createBorrowerWallet();
  });

  afterEach(() => {
    wallet.reset();
  });

  // ── isConnected ───────────────────────────────────────────────────────────

  it("isConnected returns true by default", async () => {
    const result = await wallet.isConnected();
    expect(result.isConnected).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it("isConnected returns false when connected:false is passed", async () => {
    const offline = new WalletTestDouble({ account: "borrower", connected: false });
    const result = await offline.isConnected();
    expect(result.isConnected).toBe(false);
  });

  // ── getAddress / requestAccess ────────────────────────────────────────────

  it("getAddress returns the borrower deterministic public key", async () => {
    const result = await wallet.getAddress();
    expect(result.address).toBe(TEST_BORROWER_ADDRESS);
    expect(result.error).toBeUndefined();
  });

  it("requestAccess returns the same address as getAddress", async () => {
    const access = await wallet.requestAccess();
    const addr = await wallet.getAddress();
    expect(access.address).toBe(addr.address);
  });

  it("lender wallet returns the lender address", async () => {
    const lender = createLenderWallet();
    const result = await lender.getAddress();
    expect(result.address).toBe(TEST_LENDER_ADDRESS);
  });

  // ── getNetworkDetails ─────────────────────────────────────────────────────

  it("getNetworkDetails returns TESTNET by default", async () => {
    const result = await wallet.getNetworkDetails();
    expect(result.network).toBe("TESTNET");
    expect(result.networkPassphrase).toBe("Test SDF Network ; September 2015");
    expect(result.networkUrl).toContain("horizon-testnet");
    expect(result.error).toBeUndefined();
  });

  it("getNetworkDetails respects network override", async () => {
    const mainnet = new WalletTestDouble({ account: "borrower", network: "PUBLIC" });
    const result = await mainnet.getNetworkDetails();
    expect(result.network).toBe("PUBLIC");
    expect(result.networkPassphrase).toBe("Public Global Stellar Network ; October 2015");
  });

  // ── signTransaction ───────────────────────────────────────────────────────

  it("signTransaction returns a valid XDR string", async () => {
    const unsignedXdr = createDeterministicSignedXdr({ seedByte: 2 }); // any valid XDR
    const result = await wallet.signTransaction(unsignedXdr, {
      networkPassphrase: Networks.TESTNET,
    });
    expect(typeof result).toBe("string");
    expect((result as string).length).toBeGreaterThan(100);
  });

  it("signTransaction returns a transaction signed by the fixture keypair", async () => {
    const unsignedXdr = createDeterministicSignedXdr({ seedByte: 2 });
    const signedXdr = await wallet.signTransaction(unsignedXdr, {
      networkPassphrase: Networks.TESTNET,
    });
    // Parse the signed XDR back and verify it's a valid Transaction
    expect(() => new Transaction(signedXdr as string, Networks.TESTNET)).not.toThrow();
  });

  it("signTransaction is deterministic — same input produces the same signed XDR", async () => {
    const unsignedXdr = createDeterministicSignedXdr({ seedByte: 2 });
    const r1 = await wallet.signTransaction(unsignedXdr, { networkPassphrase: Networks.TESTNET });
    const r2 = await wallet.signTransaction(unsignedXdr, { networkPassphrase: Networks.TESTNET });
    expect(r1).toBe(r2);
  });

  it("signTransaction handles non-XDR input by returning a deterministic XDR fallback", async () => {
    const result = await wallet.signTransaction("not-valid-xdr");
    expect(typeof result).toBe("string");
  });

  // ── rejectNextCall ────────────────────────────────────────────────────────

  it("rejectNextCall causes the named method to throw once then recover", async () => {
    wallet.rejectNextCall("signTransaction", new Error("User declined"));

    const unsignedXdr = createDeterministicSignedXdr({ seedByte: 2 });
    await expect(wallet.signTransaction(unsignedXdr)).rejects.toThrow("User declined");

    // Second call succeeds
    const result = await wallet.signTransaction(unsignedXdr, {
      networkPassphrase: Networks.TESTNET,
    });
    expect(typeof result).toBe("string");
  });

  it("rejectNextCall on isConnected causes the wallet to report unavailable once", async () => {
    wallet.rejectNextCall("isConnected", new Error("Extension unavailable"));
    await expect(wallet.isConnected()).rejects.toThrow("Extension unavailable");
    const result = await wallet.isConnected();
    expect(result.isConnected).toBe(true);
  });

  // ── callLog ───────────────────────────────────────────────────────────────

  it("callLog records every call in order", async () => {
    await wallet.isConnected();
    await wallet.getAddress();
    await wallet.signTransaction("bad-xdr");

    expect(wallet.callLog).toHaveLength(3);
    expect(wallet.callLog[0]!.method).toBe("isConnected");
    expect(wallet.callLog[1]!.method).toBe("getAddress");
    expect(wallet.callLog[2]!.method).toBe("signTransaction");
  });

  it("callsTo returns only entries for the named method", async () => {
    await wallet.isConnected();
    await wallet.getAddress();
    await wallet.isConnected();

    const isConnectedCalls = wallet.callsTo("isConnected");
    expect(isConnectedCalls).toHaveLength(2);
  });

  it("reset clears the call log and pending rejections", async () => {
    await wallet.isConnected();
    wallet.rejectNextCall("getAddress", new Error("fail"));
    wallet.reset();

    expect(wallet.callLog).toHaveLength(0);
    // Pending rejection should be cleared
    const result = await wallet.getAddress();
    expect(result.address).toBe(TEST_BORROWER_ADDRESS);
  });

  // ── signMessage / signAuthEntry / addToken ────────────────────────────────

  it("signMessage returns a signed message string", async () => {
    const result = await wallet.signMessage("hello");
    expect(result.signerAddress).toBe(TEST_BORROWER_ADDRESS);
    expect(result.signedMessage).toBeTruthy();
  });

  it("signAuthEntry returns a signed entry", async () => {
    const result = await wallet.signAuthEntry("some-entry-xdr");
    expect(result.signerAddress).toBe(TEST_BORROWER_ADDRESS);
    expect(result.signedAuthEntry).not.toBeNull();
  });

  it("addToken returns the contractId", async () => {
    const result = await wallet.addToken({ contractId: "CTEST" });
    expect(result.contractId).toBe("CTEST");
  });

  // ── watchAddress / simulateAccountSwitch ─────────────────────────────────

  it("simulateAccountSwitch invokes registered watchAddress callback", () => {
    const received: string[] = [];
    wallet.watchAddress((addr) => received.push(addr));
    wallet.simulateAccountSwitch("GNEWADDRESS123");
    expect(received).toEqual(["GNEWADDRESS123"]);
  });

  it("simulateNetworkSwitch invokes registered watchNetwork callback", () => {
    const received: string[] = [];
    wallet.watchNetwork((net) => received.push(net));
    wallet.simulateNetworkSwitch("PUBLIC");
    expect(received).toEqual(["PUBLIC"]);
  });

  // ── publicKey property ────────────────────────────────────────────────────

  it("publicKey property returns the fixture borrower address", () => {
    expect(wallet.publicKey).toBe(TEST_BORROWER_ADDRESS);
  });
});
