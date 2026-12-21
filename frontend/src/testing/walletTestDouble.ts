/**
 * WalletTestDouble (#742)
 *
 * A deterministic, fully-offline implementation of the FreighterAPI / WalletAdapter
 * interface. Tests inject this via the WalletProvider's optional `walletAdapter`
 * prop instead of monkey-patching globals or relying on a live browser extension.
 *
 * Key design decisions:
 *   - All signing uses the @stellar/stellar-sdk directly with a seeded keypair so
 *     the resulting XDR is byte-for-byte deterministic and reproducible without any
 *     network call.
 *   - `isConnected` returns `{ isConnected: true }` by default; override via
 *     `WalletTestDoubleOptions.connected`.
 *   - `requestAccess` / `getAddress` resolve to the keypair's public key.
 *   - `signTransaction` calls `tx.sign(keypair)` and returns the signed XDR as a
 *     plain string — the same shape the real Freighter API returns on success.
 *   - Every call is logged to `callLog` so tests can assert behaviour without
 *     relying on UI-level side effects.
 *   - `rejectNextCall(method, error)` lets a test exercise a single error path
 *     without constructing a whole new double.
 */

import { Account, Keypair, Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import type { WalletAdapter } from "../types/wallet";
import {
  createDeterministicKeypair,
  createDeterministicSignedXdr,
  DEFAULT_WALLET_FIXTURES,
} from "./fixtures/index";

// ── Option types ──────────────────────────────────────────────────────────────

export interface WalletTestDoubleOptions {
  /**
   * Whether isConnected() reports the extension as available.
   * Defaults to true.
   */
  connected?: boolean;
  /**
   * Whether requestAccess() / getAddress() reports the wallet as allowed.
   * Defaults to true.
   */
  allowed?: boolean;
  /**
   * Which fixture account to use. Defaults to "borrower".
   * Corresponds to keys in walletFixtures.accounts.
   */
  account?: "borrower" | "lender" | "admin";
  /**
   * Override the network name reported by getNetworkDetails / getNetwork.
   * Defaults to the walletFixtures.defaultNetwork ("TESTNET").
   */
  network?: string;
  /**
   * Override the network passphrase used for signing. If omitted it is
   * derived from the network name via the fixtures.
   */
  networkPassphrase?: string;
}

export interface WalletCallRecord {
  method: string;
  args: unknown[];
  result: unknown;
  error?: Error;
  timestamp: number;
}

// ── Implementation ────────────────────────────────────────────────────────────

export class WalletTestDouble implements WalletAdapter {
  private readonly keypair: Keypair;
  private readonly networkName: string;
  private readonly networkPassphrase: string;
  private readonly isConnectedValue: boolean;
  private readonly isAllowedValue: boolean;

  /**
   * Ordered log of every method call made on this double.
   * Inspect this in tests to assert that the wallet was called correctly.
   */
  readonly callLog: WalletCallRecord[] = [];

  /**
   * Per-method queue of one-shot errors. Calling `rejectNextCall("signTransaction",
   * new Error("User declined"))` causes the next signTransaction call to reject with
   * that error; subsequent calls resume normal behaviour.
   */
  private pendingRejections = new Map<string, Error>();

  constructor(options: WalletTestDoubleOptions = {}) {
    const account = options.account ?? "borrower";
    const fixture = DEFAULT_WALLET_FIXTURES.accounts[account];
    if (!fixture) {
      throw new Error(`WalletTestDouble: unknown fixture account "${account}"`);
    }
    this.keypair = createDeterministicKeypair(fixture.seedByte);

    const networkName = options.network ?? DEFAULT_WALLET_FIXTURES.defaultNetwork;
    this.networkName = networkName;

    const networkFixture = DEFAULT_WALLET_FIXTURES.networks[networkName];
    this.networkPassphrase =
      options.networkPassphrase ??
      networkFixture?.networkPassphrase ??
      Networks.TESTNET;

    this.isConnectedValue = options.connected ?? true;
    this.isAllowedValue = options.allowed ?? true;
  }

  // ── FreighterAPI surface ──────────────────────────────────────────────────

  async isConnected(): Promise<{ isConnected: boolean; error?: unknown }> {
    return this._call("isConnected", [], () => ({
      isConnected: this.isConnectedValue,
    }));
  }

  async isAllowed(): Promise<{ isAllowed: boolean; error?: unknown }> {
    return this._call("isAllowed", [], () => ({
      isAllowed: this.isAllowedValue,
    }));
  }

  async setAllowed(): Promise<{ isAllowed: boolean; error?: unknown }> {
    return this._call("setAllowed", [], () => ({ isAllowed: true }));
  }

  async requestAccess(): Promise<{ address?: string; error?: unknown }> {
    return this._call("requestAccess", [], () => ({
      address: this.keypair.publicKey(),
    }));
  }

  async getAddress(): Promise<{ address?: string; error?: unknown }> {
    return this._call("getAddress", [], () => ({
      address: this.keypair.publicKey(),
    }));
  }

  async getNetworkDetails(): Promise<{
    network?: string;
    networkUrl?: string;
    networkPassphrase?: string;
    sorobanRpcUrl?: string;
    error?: unknown;
  }> {
    return this._call("getNetworkDetails", [], () => {
      const fixture = DEFAULT_WALLET_FIXTURES.networks[this.networkName];
      return {
        network: this.networkName,
        networkUrl: fixture?.networkUrl,
        networkPassphrase: this.networkPassphrase,
        sorobanRpcUrl: fixture?.sorobanRpcUrl,
      };
    });
  }

  async getNetwork(): Promise<{
    network?: string;
    networkUrl?: string;
    networkPassphrase?: string;
    sorobanRpcUrl?: string;
    error?: unknown;
  }> {
    return this._call("getNetwork", [], () => this._networkResult());
  }

  /**
   * Signs the provided XDR transaction deterministically.
   *
   * Returns a plain string (the signed XDR) on success, matching the shape
   * the real Freighter API returns.  Tests that need to verify the submitted
   * XDR can compare it to `createDeterministicSignedXdr()` from the fixtures.
   */
  async signTransaction(
    transactionXdr: string,
    opts?: { network?: string; networkPassphrase?: string; address?: string },
  ): Promise<string | { signedTxXdr?: string; signerAddress?: string; error?: unknown }> {
    return this._call("signTransaction", [transactionXdr, opts], () => {
      const passphrase = opts?.networkPassphrase ?? this.networkPassphrase;
      let tx: Transaction;
      try {
        tx = new Transaction(transactionXdr, passphrase);
      } catch {
        // If the input isn't a valid XDR, return a deterministic signed XDR
        // so tests that only care about the downstream submission path still work.
        return createDeterministicSignedXdr({
          seedByte: this.keypair.publicKey().charCodeAt(0) & 0xff,
          networkPassphrase: passphrase,
        });
      }
      tx.sign(this.keypair);
      return tx.toXDR();
    });
  }

  async signMessage(
    message: string,
    opts?: { networkPassphrase?: string; address?: string },
  ): Promise<{ signedMessage: string | Uint8Array | null; signerAddress: string; error?: unknown }> {
    return this._call("signMessage", [message, opts], () => ({
      signedMessage: `signed:${message}`,
      signerAddress: this.keypair.publicKey(),
    }));
  }

  async signAuthEntry(
    entryXdr: string,
    opts?: { networkPassphrase?: string; address?: string },
  ): Promise<{ signedAuthEntry: string | null; signerAddress: string; error?: unknown }> {
    return this._call("signAuthEntry", [entryXdr, opts], () => ({
      signedAuthEntry: `${entryXdr}:signed`,
      signerAddress: this.keypair.publicKey(),
    }));
  }

  async addToken(args: {
    contractId: string;
    networkPassphrase?: string;
  }): Promise<{ contractId: string; error?: unknown }> {
    return this._call("addToken", [args], () => ({
      contractId: args.contractId,
    }));
  }

  watchAddress(callback: (address: string) => void): () => void {
    this._recordCall("watchAddress", [callback], "(watcher registered)");
    // No-op unsubscribe; tests that need account-switch behaviour can call
    // `simulateAccountSwitch()` directly.
    return () => {};
  }

  watchNetwork(callback: (network: string) => void): () => void {
    this._recordCall("watchNetwork", [callback], "(watcher registered)");
    return () => {};
  }

  // ── Test helpers ──────────────────────────────────────────────────────────

  /** The public key of the active test account. */
  get publicKey(): string {
    return this.keypair.publicKey();
  }

  /**
   * Causes the next call to the named method to reject with the given error,
   * then revert to normal behaviour.
   *
   * Example:
   *   double.rejectNextCall("signTransaction", new Error("User declined"))
   */
  rejectNextCall(method: string, error: Error): void {
    this.pendingRejections.set(method, error);
  }

  /**
   * Reset the call log and all pending rejections.
   * Useful in `beforeEach` to get a clean slate.
   */
  reset(): void {
    this.callLog.length = 0;
    this.pendingRejections.clear();
  }

  /**
   * Returns every call log entry for the named method.
   */
  callsTo(method: string): WalletCallRecord[] {
    return this.callLog.filter((r) => r.method === method);
  }

  /**
   * Simulate an account switch (triggers any registered `watchAddress` callbacks).
   * Not wired up automatically because the WalletProvider manages that lifecycle.
   */
  simulateAccountSwitch(newAddress: string): void {
    for (const record of this.callLog) {
      if (record.method === "watchAddress" && typeof record.args[0] === "function") {
        (record.args[0] as (a: string) => void)(newAddress);
      }
    }
  }

  /**
   * Simulate a network switch (triggers any registered `watchNetwork` callbacks).
   */
  simulateNetworkSwitch(newNetwork: string): void {
    for (const record of this.callLog) {
      if (record.method === "watchNetwork" && typeof record.args[0] === "function") {
        (record.args[0] as (n: string) => void)(newNetwork);
      }
    }
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private _networkResult() {
    const fixture = DEFAULT_WALLET_FIXTURES.networks[this.networkName];
    return {
      network: this.networkName,
      networkUrl: fixture?.networkUrl,
      networkPassphrase: this.networkPassphrase,
      sorobanRpcUrl: fixture?.sorobanRpcUrl,
    };
  }

  private async _call<T>(method: string, args: unknown[], fn: () => T): Promise<T> {
    const pending = this.pendingRejections.get(method);
    if (pending) {
      this.pendingRejections.delete(method);
      this._recordCall(method, args, undefined, pending);
      throw pending;
    }
    const result = fn();
    this._recordCall(method, args, result);
    return result;
  }

  private _recordCall(method: string, args: unknown[], result: unknown, error?: Error): void {
    this.callLog.push({ method, args, result, error, timestamp: Date.now() });
  }
}

// ── Factory helpers ───────────────────────────────────────────────────────────

/** Create a WalletTestDouble for the borrower fixture account. */
export function createBorrowerWallet(opts?: Omit<WalletTestDoubleOptions, "account">) {
  return new WalletTestDouble({ ...opts, account: "borrower" });
}

/** Create a WalletTestDouble for the lender fixture account. */
export function createLenderWallet(opts?: Omit<WalletTestDoubleOptions, "account">) {
  return new WalletTestDouble({ ...opts, account: "lender" });
}

/** Create a WalletTestDouble for the admin fixture account. */
export function createAdminWallet(opts?: Omit<WalletTestDoubleOptions, "account">) {
  return new WalletTestDouble({ ...opts, account: "admin" });
}
