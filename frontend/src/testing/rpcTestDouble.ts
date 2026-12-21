/**
 * RpcTestDouble (#742)
 *
 * Intercepts Soroban RPC and Horizon HTTP calls so E2E / integration tests
 * can run fully offline. Rather than patching `@stellar/stellar-sdk` Server
 * directly (fragile, version-sensitive), the double works at the network layer
 * via Playwright's `page.route()` or the global `fetch` mock in jest/jsdom.
 *
 * Two usage modes:
 *
 * 1. **Playwright (page.route)** — call `double.installOnPage(page)` to register
 *    intercept rules.  The double matches requests by URL pattern and returns
 *    canned fixture responses.  Add custom overrides with `override(pattern, fn)`.
 *
 * 2. **Jest / JSDOM** — call `double.installOnGlobal()` to monkey-patch
 *    `globalThis.fetch`.  Restore the original with `double.uninstall()`.
 *
 * Both modes share the same `RpcCallRecord[]` log so you can assert on the
 * exact RPC methods that were requested.
 */

import type { Page } from "@playwright/test";
import {
  DEFAULT_RPC_FIXTURES,
  DEFAULT_HORIZON_FIXTURES,
  DEFAULT_WALLET_FIXTURES,
} from "./fixtures/index";

// ── Types ──────────────────────────────────────────────────────────────────────

export interface RpcCallRecord {
  url: string;
  method: string | null;  // JSON-RPC method name, or null for REST
  status: number;
  timestamp: number;
}

type RouteOverrideFn = (
  url: string,
  body: unknown,
) => { status: number; body: unknown } | null | undefined;

// ── RpcTestDouble ──────────────────────────────────────────────────────────────

export class RpcTestDouble {
  readonly callLog: RpcCallRecord[] = [];
  private overrides: Array<{ pattern: string | RegExp; fn: RouteOverrideFn }> = [];
  private originalFetch: typeof globalThis.fetch | null = null;

  // ── Override API ──────────────────────────────────────────────────────────

  /**
   * Register a custom override for requests matching `pattern`.
   * Return `null` or `undefined` to fall through to the default fixture.
   * Overrides are tried in registration order (most recent last).
   */
  override(pattern: string | RegExp, fn: RouteOverrideFn): this {
    this.overrides.push({ pattern, fn });
    return this;
  }

  /** Reset the call log and all overrides. */
  reset(): void {
    this.callLog.length = 0;
    this.overrides = [];
  }

  // ── Playwright integration ─────────────────────────────────────────────────

  /**
   * Install intercept rules on a Playwright Page.
   * Covers Soroban RPC and Horizon REST endpoints used by the app.
   */
  async installOnPage(page: Page): Promise<void> {
    // Soroban JSON-RPC endpoint
    await page.route("**/soroban/rpc**", async (route) => {
      const url = route.request().url();
      let body: unknown = null;
      try {
        body = JSON.parse(route.request().postData() ?? "{}");
      } catch {
        // non-JSON body
      }
      const response = this._handleRpcRequest(url, body);
      this._logCall(url, this._rpcMethod(body), response.status);
      await route.fulfill({
        status: response.status,
        contentType: "application/json",
        body: JSON.stringify(response.body),
      });
    });

    // Horizon account lookup
    await page.route("**/accounts/**", async (route) => {
      const url = route.request().url();
      this._logCall(url, null, 200);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(DEFAULT_HORIZON_FIXTURES.account),
      });
    });

    // Horizon payments
    await page.route("**/payments**", async (route) => {
      const url = route.request().url();
      this._logCall(url, null, 200);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(DEFAULT_HORIZON_FIXTURES.payments),
      });
    });

    // Horizon transactions
    await page.route("**/transactions/**", async (route) => {
      const url = route.request().url();
      this._logCall(url, null, 200);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(DEFAULT_HORIZON_FIXTURES.transaction),
      });
    });
  }

  // ── Jest / JSDOM integration ───────────────────────────────────────────────

  /**
   * Monkey-patch globalThis.fetch so unit/integration tests that import the
   * WalletProvider or hooks get fixture responses without a live network.
   * Always call `uninstall()` in afterEach.
   */
  installOnGlobal(): void {
    if (this.originalFetch) return; // idempotent
    this.originalFetch = globalThis.fetch;

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    globalThis.fetch = async function patchedFetch(
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let body: unknown = null;
      try {
        body = JSON.parse((init?.body as string) ?? "{}");
      } catch {
        // non-JSON
      }

      // Check overrides first
      for (const { pattern, fn } of [...self.overrides].reverse()) {
        if (self._matches(url, pattern)) {
          const result = fn(url, body);
          if (result != null) {
            self._logCall(url, self._rpcMethod(body), result.status);
            return new Response(JSON.stringify(result.body), {
              status: result.status,
              headers: { "content-type": "application/json" },
            });
          }
        }
      }

      // Default fixture routing
      if (url.includes("soroban/rpc")) {
        const response = self._handleRpcRequest(url, body);
        self._logCall(url, self._rpcMethod(body), response.status);
        return new Response(JSON.stringify(response.body), {
          status: response.status,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.includes("/accounts/")) {
        self._logCall(url, null, 200);
        return new Response(JSON.stringify(DEFAULT_HORIZON_FIXTURES.account), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // Fall through to real fetch for anything not recognised
      return self.originalFetch!(input, init);
    } as typeof fetch;
  }

  /** Restore the original globalThis.fetch. */
  uninstall(): void {
    if (this.originalFetch) {
      globalThis.fetch = this.originalFetch;
      this.originalFetch = null;
    }
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private _handleRpcRequest(url: string, body: unknown): { status: number; body: unknown } {
    // Check overrides
    for (const { pattern, fn } of [...this.overrides].reverse()) {
      if (this._matches(url, pattern)) {
        const result = fn(url, body);
        if (result != null) return result;
      }
    }

    const rpcBody = body as { method?: string; id?: number | string } | null;
    const method = rpcBody?.method ?? "unknown";
    const id = rpcBody?.id ?? 1;

    const fixtures = DEFAULT_RPC_FIXTURES as Record<string, unknown>;
    const result = fixtures[method];

    if (result !== undefined) {
      return {
        status: 200,
        body: { jsonrpc: "2.0", id, result },
      };
    }

    // Unknown method — return a standard JSON-RPC error
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    };
  }

  private _rpcMethod(body: unknown): string | null {
    if (body && typeof body === "object" && "method" in body) {
      return String((body as { method: unknown }).method);
    }
    return null;
  }

  private _matches(url: string, pattern: string | RegExp): boolean {
    if (typeof pattern === "string") {
      return url.includes(pattern);
    }
    return pattern.test(url);
  }

  private _logCall(url: string, method: string | null, status: number): void {
    this.callLog.push({ url, method, status, timestamp: Date.now() });
  }
}

// ── Factory helper ────────────────────────────────────────────────────────────

/** Create a default RpcTestDouble with no overrides. */
export function createRpcTestDouble(): RpcTestDouble {
  return new RpcTestDouble();
}
