/**
 * Testing utilities for RemitLend frontend (#742).
 *
 * Import from this barrel in test files:
 *
 * ```ts
 * import {
 *   WalletTestDouble,
 *   RpcTestDouble,
 *   createBorrowerWallet,
 *   createRpcTestDouble,
 *   TEST_BORROWER_ADDRESS,
 *   createDeterministicSignedXdr,
 * } from "@/testing";
 * ```
 *
 * See docs/frontend/TEST_DOUBLES.md for a full usage guide.
 */

// Wallet test double
export {
  WalletTestDouble,
  createBorrowerWallet,
  createLenderWallet,
  createAdminWallet,
  type WalletTestDoubleOptions,
  type WalletCallRecord,
} from "./walletTestDouble";

// RPC / Horizon test double
export {
  RpcTestDouble,
  createRpcTestDouble,
  type RpcCallRecord,
} from "./rpcTestDouble";

// Fixture helpers — deterministic keypairs, XDR builders, raw fixture data
export {
  createDeterministicKeypair,
  createDeterministicSignedXdr,
  cloneFixture,
  TEST_BORROWER_KEYPAIR,
  TEST_LENDER_KEYPAIR,
  TEST_ADMIN_KEYPAIR,
  TEST_BORROWER_ADDRESS,
  TEST_LENDER_ADDRESS,
  TEST_ADMIN_ADDRESS,
  DEFAULT_WALLET_FIXTURES,
  DEFAULT_RPC_FIXTURES,
  DEFAULT_HORIZON_FIXTURES,
  type NetworkFixture,
  type WalletAccountFixture,
  type WalletFixtures,
} from "./fixtures/index";
