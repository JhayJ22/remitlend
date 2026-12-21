# Wallet and RPC test doubles

Issue #742. E2E tests that touch wallet interactions and Soroban RPC calls are
non-deterministic when they depend on a live Freighter extension and a running
testnet. This document describes the test double infrastructure that makes those
tests run fully offline.

## Architecture overview

```
frontend/src/testing/
  index.ts                    Public barrel export
  walletTestDouble.ts         WalletTestDouble — offline FreighterAPI implementation
  rpcTestDouble.ts            RpcTestDouble — network-layer intercept for Soroban/Horizon
  fixtures/
    index.ts                  Fixture helpers: keypairs, XDR builder, raw fixture types
    walletFixtures.json        Deterministic accounts and networks
    rpcFixtures.json           Canned Soroban JSON-RPC responses
    horizonFixtures.json       Canned Horizon REST responses
  __tests__/
    walletTestDouble.test.ts  Jest unit tests for WalletTestDouble
    rpcTestDouble.test.ts     Jest unit tests for RpcTestDouble

frontend/e2e/fixtures/
  walletFixture.ts            Playwright extended fixture (walletPage, borrowerAddress)

frontend/e2e/
  wallet-test-doubles.spec.ts Offline E2E spec using the walletFixture
```

## WalletTestDouble

`WalletTestDouble` implements the `FreighterAPI` / `WalletAdapter` interface and
returns deterministic responses without any network call or browser extension.

### Injection

The `WalletProvider` accepts an optional `walletAdapter` prop. When supplied the
provider uses that adapter for all `isConnected`, `getAddress`, `signTransaction`,
and `watchAddress` calls instead of dynamically importing `@stellar/freighter-api`.
The default adapter is the real Freighter — the prop change is non-breaking.

```tsx
// In a React component test
import { WalletTestDouble } from "@/testing";
import { WalletProvider } from "@/app/components/providers/WalletProvider";

const wallet = new WalletTestDouble({ account: "borrower" });

render(
  <WalletProvider walletAdapter={wallet}>
    <YourComponent />
  </WalletProvider>
);
```

### Factory helpers

| Helper | Account |
|--------|---------|
| `createBorrowerWallet(opts?)` | `accounts.borrower` (seedByte=1) |
| `createLenderWallet(opts?)` | `accounts.lender` (seedByte=2) |
| `createAdminWallet(opts?)` | `accounts.admin` (seedByte=3) |

### Options

```ts
interface WalletTestDoubleOptions {
  connected?: boolean;        // isConnected() result, default true
  allowed?: boolean;          // isAllowed() result, default true
  account?: "borrower" | "lender" | "admin";  // which fixture account
  network?: string;           // network name, default "TESTNET"
  networkPassphrase?: string; // override for signing
}
```

### Error injection

```ts
const wallet = createBorrowerWallet();
// Make the next signTransaction call reject
wallet.rejectNextCall("signTransaction", new Error("User declined"));
```

After one rejection the method returns to normal behaviour. This covers:
- User cancels signing in the wallet
- Extension unavailable at signing time
- Network timeout on `getAddress`

### Call log

```ts
await wallet.signTransaction(xdr);
// Inspect what was called
console.log(wallet.callLog);
// [ { method: "signTransaction", args: [xdr, undefined], result: "...", timestamp: ... } ]

// Filter by method
const signingCalls = wallet.callsTo("signTransaction");
expect(signingCalls).toHaveLength(1);
```

### Account-switch simulation

```ts
const received: string[] = [];
wallet.watchAddress((addr) => received.push(addr));
wallet.simulateAccountSwitch("GNEWADDRESS...");
expect(received).toEqual(["GNEWADDRESS..."]);
```

### Deterministic signing

`signTransaction` calls `tx.sign(keypair)` with the fixture keypair, so the
resulting XDR is byte-for-byte reproducible. You can compare it to
`createDeterministicSignedXdr()` from the fixtures:

```ts
import { createDeterministicSignedXdr, TEST_BORROWER_ADDRESS } from "@/testing";
const expected = createDeterministicSignedXdr({ seedByte: 1 });
```

## RpcTestDouble

`RpcTestDouble` intercepts Soroban RPC and Horizon HTTP calls so tests run
without a live testnet.

### Jest / JSDOM mode

```ts
import { createRpcTestDouble } from "@/testing";

let rpc: ReturnType<typeof createRpcTestDouble>;

beforeEach(() => {
  rpc = createRpcTestDouble();
  rpc.installOnGlobal();   // patches globalThis.fetch
});

afterEach(() => {
  rpc.uninstall();         // restores original fetch
  rpc.reset();
});
```

### Playwright mode

```ts
import { createRpcTestDouble } from "@/testing";

test("my test", async ({ page }) => {
  const rpc = createRpcTestDouble();
  await rpc.installOnPage(page);  // registers page.route() intercepts
  await page.goto("/en");
  // All soroban/rpc and horizon calls are now intercepted
});
```

### Extending fixture responses

Fixture files live in `frontend/src/testing/fixtures/`.

**rpcFixtures.json** — keys are JSON-RPC method names:
```json
{
  "getHealth": { "status": "healthy", ... },
  "getLatestLedger": { "id": "...", "sequence": 1050, ... },
  "simulateTransaction": { "latestLedger": "1050", ... }
}
```

To add a new fixture response:
1. Add the method name and result to `rpcFixtures.json`.
2. For the TypeScript types to update, run `npx tsc --noEmit` — the fixture
   file is imported as `const` so types are inferred from the JSON shape.

**Override at test time** (without editing the fixture file):

```ts
rpc.override("soroban/rpc", (url, body) => {
  const b = body as { method?: string };
  if (b?.method === "simulateTransaction") {
    return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { error: "TXBAD" } } };
  }
  return null; // fall through to default fixture
});
```

Overrides are tried in order of registration (most recent first). Return `null`
or `undefined` to fall through to the next override or the default fixture.

**horizonFixtures.json** — top-level keys are REST resource names:
```json
{
  "account": { "sequence": "1000", "balances": [...] },
  "payments": { "_embedded": { "records": [...] } },
  "transaction": { "id": "...", "successful": true }
}
```

## Playwright walletFixture

For E2E tests that test wallet-interaction flows, extend the base Playwright
`test` with the `walletFixture`:

```ts
import { test, expect } from "./fixtures/walletFixture";

test("address appears in nav", async ({ walletPage, borrowerAddress }) => {
  await walletPage.goto("/en");
  await expect(walletPage.locator(`text=${borrowerAddress.slice(0, 4)}`)).toBeVisible();
});
```

The fixture:
1. Injects an inline Freighter stub so `loadFreighterApi()` resolves offline.
2. Seeds `localStorage["remitlend-wallet"]` with a connected state using
   `TEST_BORROWER_ADDRESS` (deterministic keypair, seedByte=1).
3. Stubs `/api/v1/users/profile`, `/api/v1/pool/stats`, and Horizon balance
   endpoints so the page renders without a live API or testnet.

### Zero `window.freighter` assignments

The old pattern of patching `window.freighter = { ... }` in every spec is
replaced by the shared fixture. The Freighter stub is injected via
`page.addInitScript` as a module-level global (`window.__stellarFreighterStub__`)
rather than a property assignment, and the `WalletProvider.walletAdapter` prop
path is the preferred injection point for component-level tests.

## Deterministic keypairs

```ts
import { createDeterministicKeypair, TEST_BORROWER_ADDRESS } from "@/testing";

// Reproduce any fixture keypair
const borrower = createDeterministicKeypair(1);  // seedByte from walletFixtures.json
console.log(borrower.publicKey() === TEST_BORROWER_ADDRESS); // true
```

Keypairs are derived from a 32-byte seed filled with a single byte value. This
avoids embedding raw secret keys in source files while remaining fully
reproducible across environments.

## CI offline flag

The wallet-test-doubles spec runs without a live server because it only asserts
on localStorage state and network interception. Add `--offline` to Playwright
to prevent any accidental outbound requests:

```bash
# Run only the offline wallet tests
cd frontend && npx playwright test wallet-test-doubles --project=chromium

# Run all wallet-interaction specs offline
cd frontend && npx playwright test --grep "wallet" --project=chromium
```

The spec uses `page.route()` intercepts that run regardless of network
connectivity, so `--offline` is strictly belt-and-suspenders.
