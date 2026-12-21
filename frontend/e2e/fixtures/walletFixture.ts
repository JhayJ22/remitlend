/**
 * Playwright fixture that seeds a connected wallet session using the
 * deterministic test addresses from frontend/src/testing.
 *
 * Usage in a spec:
 *
 * ```ts
 * import { test, expect } from "./walletFixture";
 *
 * test("sees wallet address in nav", async ({ walletPage }) => {
 *   await walletPage.goto("/en");
 *   await expect(walletPage.locator(`text=${walletPage.address.slice(0, 8)}`)).toBeVisible();
 * });
 * ```
 *
 * The fixture:
 * 1. Seeds `localStorage["remitlend-wallet"]` with a connected state using the
 *    deterministic borrower public key so no real Freighter extension is needed.
 * 2. Injects a `page.addInitScript` stub that replaces the real Freighter module
 *    with a lightweight inline double that returns the same public key — so the
 *    WalletProvider's `isConnected()` / `getAddress()` calls succeed offline.
 * 3. Stubs common API routes (profile, pool stats) so the page can render.
 *
 * Zero window.freighter assignments — the stub is injected as a module mock
 * that the WalletProvider's `loadFreighterApi()` path resolves to.
 */

import { test as base, expect, type Page } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";

// Deterministic test address (borrower, seedByte=1 — same as walletFixtures.json)
const SEED = new Uint8Array(32);
SEED.fill(1);
export const TEST_KEYPAIR = Keypair.fromRawEd25519Seed(SEED);
export const TEST_BORROWER_ADDRESS = TEST_KEYPAIR.publicKey();

export const TEST_NETWORK = {
  chainId: 2,
  name: "TESTNET",
  isSupported: true,
};

/** Minimal Freighter API stub injected via addInitScript. */
const FREIGHTER_STUB_SCRIPT = (address: string) => `
(function() {
  const ADDR = ${JSON.stringify(address)};

  // Build a stub that satisfies WalletProvider's loadFreighterApi() path
  const stub = {
    isConnected: () => Promise.resolve({ isConnected: true }),
    isAllowed:   () => Promise.resolve({ isAllowed: true }),
    requestAccess: () => Promise.resolve({ address: ADDR }),
    getAddress:    () => Promise.resolve({ address: ADDR }),
    getNetworkDetails: () => Promise.resolve({
      network: 'TESTNET',
      networkUrl: 'https://horizon-testnet.stellar.org',
      networkPassphrase: 'Test SDF Network ; September 2015',
    }),
    getNetwork: () => Promise.resolve({
      network: 'TESTNET',
      networkUrl: 'https://horizon-testnet.stellar.org',
      networkPassphrase: 'Test SDF Network ; September 2015',
    }),
    signTransaction: (_xdr, _opts) => Promise.resolve('signed-xdr-stub'),
    watchAddress: (_cb) => () => {},
    watchNetwork: (_cb) => () => {},
  };

  // Intercept the dynamic import that WalletProvider uses so it receives the stub
  // in environments where the real extension is absent.
  const _origImport = window.__stellarImportOverride__ ?? null;
  window.__stellarFreighterStub__ = stub;

  // The WalletProvider calls: import("@stellar/freighter-api")
  // We override globalThis.__stellarFreighterStub__ and patch fetch+moduleLoading
  // indirectly via the walletAdapter prop — no global patching needed when the
  // walletAdapter prop is used.  This script is a belt-and-suspenders fallback
  // for specs that test without the walletAdapter prop path.
})();
`;

/** Seed the Zustand wallet store in localStorage before navigation. */
async function seedWalletStorage(page: Page, address: string): Promise<void> {
  await page.addInitScript((addr: string) => {
    // Guard: only seed on the first load so post-action navigations see real state
    if (window.sessionStorage.getItem("e2e-wallet-seeded")) return;
    window.sessionStorage.setItem("e2e-wallet-seeded", "1");

    window.localStorage.setItem(
      "remitlend-wallet",
      JSON.stringify({
        state: {
          status: "connected",
          address: addr,
          network: { chainId: 2, name: "TESTNET", isSupported: true },
          balances: [
            { symbol: "USDC", amount: "5000.00", usdValue: 5000 },
            { symbol: "XLM", amount: "100.00", usdValue: 12.5 },
          ],
          shouldAutoReconnect: true,
        },
        version: 0,
      }),
    );
  }, address);
}

/** Stub common API routes that most pages need to render. */
async function stubCommonRoutes(page: Page, address: string): Promise<void> {
  await page.route("**/api/v1/users/profile", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "fixture-user-1",
        email: "fixture@remitlend.test",
        walletAddress: address,
        kycVerified: true,
      }),
    });
  });

  await page.route("**/api/v1/pool/stats", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        data: {
          totalDeposits: 1_000_000,
          totalOutstanding: 450_000,
          utilizationRate: 0.45,
          apy: 0.12,
          activeLoansCount: 154,
        },
      }),
    });
  });

  // Horizon account balance stub so WalletProvider.refreshBalances() succeeds offline
  await page.route(`**/horizon-testnet.stellar.org/accounts/**`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        balances: [
          {
            balance: "5000.0000000",
            asset_type: "credit_alphanum4",
            asset_code: "USDC",
            asset_issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
          },
          { balance: "100.0000000", asset_type: "native" },
        ],
      }),
    });
  });

  // Also match the generic horizon pattern for any network
  await page.route(`**/horizon**.stellar.org/accounts/**`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        balances: [
          {
            balance: "5000.0000000",
            asset_type: "credit_alphanum4",
            asset_code: "USDC",
            asset_issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
          },
          { balance: "100.0000000", asset_type: "native" },
        ],
      }),
    });
  });
}

// ── Extended fixture type ─────────────────────────────────────────────────────

type WalletFixtures = {
  /** A Page pre-seeded with a connected wallet session and common route stubs. */
  walletPage: Page & { address: string };
  /** The deterministic borrower public key for assertion helpers. */
  borrowerAddress: string;
};

export const test = base.extend<WalletFixtures>({
  walletPage: async ({ page }, use) => {
    const address = TEST_BORROWER_ADDRESS;

    // 1. Inject the Freighter stub so loadFreighterApi() resolves offline
    await page.addInitScript(FREIGHTER_STUB_SCRIPT(address));

    // 2. Seed Zustand wallet store in localStorage
    await seedWalletStorage(page, address);

    // 3. Stub common API routes
    await stubCommonRoutes(page, address);

    // Attach the address to the page object for convenience
    const walletPage = Object.assign(page, { address });

    await use(walletPage);
  },

  borrowerAddress: async ({}, use) => {
    await use(TEST_BORROWER_ADDRESS);
  },
});

export { expect };
