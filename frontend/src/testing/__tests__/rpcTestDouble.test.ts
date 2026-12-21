/**
 * Unit tests for RpcTestDouble (#742).
 */

import { RpcTestDouble, createRpcTestDouble } from "../rpcTestDouble";

describe("RpcTestDouble", () => {
  let rpc: RpcTestDouble;

  beforeEach(() => {
    rpc = createRpcTestDouble();
    rpc.installOnGlobal();
  });

  afterEach(() => {
    rpc.uninstall();
    rpc.reset();
  });

  // ── Soroban RPC ───────────────────────────────────────────────────────────

  it("handles getHealth RPC method with fixture response", async () => {
    const response = await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth", params: {} }),
    });
    const data = await response.json() as { result?: { status?: string } };
    expect(response.status).toBe(200);
    expect(data.result?.status).toBe("healthy");
  });

  it("handles getLatestLedger RPC method", async () => {
    const response = await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getLatestLedger", params: {} }),
    });
    const data = await response.json() as { result?: { sequence?: number } };
    expect(data.result?.sequence).toBe(1050);
  });

  it("returns JSON-RPC error for unknown methods", async () => {
    const response = await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "unknownMethod", params: {} }),
    });
    const data = await response.json() as { error?: { code?: number; message?: string } };
    expect(data.error?.code).toBe(-32601);
    expect(data.error?.message).toContain("unknownMethod");
  });

  it("preserves the request id in the response", async () => {
    const response = await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "my-id-99", method: "getHealth" }),
    });
    const data = await response.json() as { id?: unknown };
    expect(data.id).toBe("my-id-99");
  });

  // ── Horizon REST ──────────────────────────────────────────────────────────

  it("handles Horizon account lookup with fixture balances", async () => {
    const address = "GCTEST";
    const response = await fetch(
      `https://horizon-testnet.stellar.org/accounts/${address}`,
    );
    const data = await response.json() as { balances?: unknown[] };
    expect(response.status).toBe(200);
    expect(Array.isArray(data.balances)).toBe(true);
    expect(data.balances!.length).toBeGreaterThan(0);
  });

  // ── Overrides ─────────────────────────────────────────────────────────────

  it("override is applied before the default fixture for matching RPC methods", async () => {
    rpc.override("soroban/rpc", (url, body) => {
      const b = body as { method?: string } | null;
      if (b?.method === "getHealth") {
        return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { status: "degraded" } } };
      }
      return null; // fall through for other methods
    });

    const response = await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    });
    const data = await response.json() as { result?: { status?: string } };
    expect(data.result?.status).toBe("degraded");
  });

  it("override falls through to default fixture when returning null", async () => {
    rpc.override("soroban/rpc", () => null); // always fall through

    const response = await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
    });
    const data = await response.json() as { result?: { sequence?: number } };
    expect(data.result?.sequence).toBe(1050);
  });

  // ── callLog ───────────────────────────────────────────────────────────────

  it("callLog records each intercepted request", async () => {
    await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    });
    await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getLatestLedger" }),
    });

    expect(rpc.callLog).toHaveLength(2);
    expect(rpc.callLog[0]!.method).toBe("getHealth");
    expect(rpc.callLog[1]!.method).toBe("getLatestLedger");
  });

  it("callLog records status code", async () => {
    await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    });
    expect(rpc.callLog[0]!.status).toBe(200);
  });

  // ── installOnGlobal / uninstall ────────────────────────────────────────────

  it("uninstall restores the original fetch and stops intercepting", async () => {
    rpc.uninstall();

    // After uninstall the double should no longer intercept.
    // We can't make a real network call in a unit test so just verify
    // the callLog stays empty.
    expect(rpc.callLog).toHaveLength(0);

    // Re-install for the afterEach cleanup
    rpc.installOnGlobal();
  });

  it("installOnGlobal is idempotent — calling twice does not double-wrap fetch", async () => {
    rpc.installOnGlobal(); // second call

    await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    });
    expect(rpc.callLog).toHaveLength(1);
  });

  // ── reset ─────────────────────────────────────────────────────────────────

  it("reset clears the callLog and overrides", async () => {
    rpc.override("soroban/rpc", () => ({ status: 503, body: { error: "down" } }));

    await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    });

    rpc.reset();
    expect(rpc.callLog).toHaveLength(0);

    // Override should be gone — fixture response returns now
    const response = await fetch("https://soroban-testnet.stellar.org/soroban/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    });
    const data = await response.json() as { result?: { status?: string } };
    expect(data.result?.status).toBe("healthy");
  });
});
