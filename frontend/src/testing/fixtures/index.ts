import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import type { TokenBalance } from "../../app/stores/useWalletStore";
import walletFixturesJson from "./walletFixtures.json";
import rpcFixturesJson from "./rpcFixtures.json";
import horizonFixturesJson from "./horizonFixtures.json";

export interface NetworkFixture {
  network: string;
  networkUrl: string;
  networkPassphrase: string;
  sorobanRpcUrl: string;
}

export interface WalletAccountFixture {
  seedByte: number;
  balances: TokenBalance[];
}

export interface WalletFixtures {
  defaultNetwork: string;
  networks: Record<string, NetworkFixture>;
  accounts: Record<string, WalletAccountFixture>;
  preSignedTransactions: Record<string, { txHash: string }>;
}

export type RpcFixtures = typeof rpcFixturesJson;
export type HorizonFixtures = typeof horizonFixturesJson;

export const DEFAULT_WALLET_FIXTURES: WalletFixtures = walletFixturesJson;
export const DEFAULT_RPC_FIXTURES: RpcFixtures = rpcFixturesJson;
export const DEFAULT_HORIZON_FIXTURES: HorizonFixtures = horizonFixturesJson;

/**
 * Derive a deterministic Ed25519 Stellar Keypair from a single byte seed.
 * Avoids embedding raw secret key literals in source files.
 */
export function createDeterministicKeypair(seedByte = 1): Keypair {
  const seed = new Uint8Array(32);
  seed.fill(seedByte & 0xff);
  return Keypair.fromRawEd25519Seed(seed);
}

export const TEST_BORROWER_KEYPAIR = createDeterministicKeypair(
  DEFAULT_WALLET_FIXTURES.accounts.borrower.seedByte,
);
export const TEST_LENDER_KEYPAIR = createDeterministicKeypair(
  DEFAULT_WALLET_FIXTURES.accounts.lender.seedByte,
);
export const TEST_ADMIN_KEYPAIR = createDeterministicKeypair(
  DEFAULT_WALLET_FIXTURES.accounts.admin.seedByte,
);

export const TEST_BORROWER_ADDRESS = TEST_BORROWER_KEYPAIR.publicKey();
export const TEST_LENDER_ADDRESS = TEST_LENDER_KEYPAIR.publicKey();
export const TEST_ADMIN_ADDRESS = TEST_ADMIN_KEYPAIR.publicKey();

/**
 * Build a deterministic, pre-signed Stellar transaction XDR using a fixed
 * sequence number and zero timeout (no wall-clock dependency).
 */
export function createDeterministicSignedXdr(options?: {
  seedByte?: number;
  sequence?: string;
  networkPassphrase?: string;
  bumpTo?: string;
}): string {
  const keypair = createDeterministicKeypair(options?.seedByte ?? 1);
  const account = new Account(keypair.publicKey(), options?.sequence ?? "1000");
  const tx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: options?.networkPassphrase ?? Networks.TESTNET,
  })
    .addOperation(
      Operation.bumpSequence({
        bumpTo: options?.bumpTo ?? "1001",
      }),
    )
    .setTimeout(0)
    .build();

  tx.sign(keypair);
  return tx.toXDR();
}

export function cloneFixture<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
