import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { updateGrant } from "./terminal-grant.ts";
import { createUpdatePasses, updateBridgeResponse, updateStateFromMessage } from "./update-proxy.ts";

const TOKEN = "bridge-secret";
let bridge: Server | null = null;

async function startBridge(status = 200): Promise<{ url: string; token: string; calls: string[] }> {
  const calls: string[] = [];
  bridge = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Bearer ${updateGrant(TOKEN)}`) {
      res.writeHead(401).end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: req.url === "/v1/update/download" ? "downloading" : "available", version: "1.0.53", appVersion: "1.0.52" }));
  });
  await new Promise<void>((resolve) => bridge!.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`, token: TOKEN, calls };
}

afterEach(async () => {
  await new Promise<void>((resolve) => (bridge ? bridge.close(() => resolve()) : resolve()));
  bridge = null;
});

describe("update bridge proxy", () => {
  it("reports unavailable without a desktop bridge", async () => {
    expect(await updateBridgeResponse(null, "state")).toEqual({ status: 200, body: { status: "unavailable" } });
    expect(await updateBridgeResponse(null, "install")).toEqual({ status: 200, body: { status: "unavailable" } });
  });

  it("reads state and forwards actions with the update grant", async () => {
    const access = await startBridge();
    expect(await updateBridgeResponse(access, "state")).toEqual({
      status: 200,
      body: { status: "available", version: "1.0.53", appVersion: "1.0.52" },
    });
    expect((await updateBridgeResponse(access, "download")).body.status).toBe("downloading");
    expect(access.calls).toEqual(["GET /v1/update/state", "POST /v1/update/download"]);
  });

  it("gives the desktop less time than the page waits, and never more than the press has left", async () => {
    const given: number[] = [];
    const bridgeFetch: typeof fetch = async (_, init) => {
      given.push(Number(new Headers(init?.headers).get("x-press-before")) - Date.now());
      return Response.json({ status: "downloaded" });
    };
    const access = { url: "http://127.0.0.1:1", token: TOKEN };
    await updateBridgeResponse(access, "install", bridgeFetch);
    await updateBridgeResponse(access, "install", bridgeFetch, Date.now() - 60_000);
    expect(given[0]).toBeGreaterThan(4_500);
    expect(given[0]).toBeLessThan(7_000);
    expect(given[1]).toBeLessThan(0);
  });

  it("accepts a connected desktop taking 4.5 s and gives check its full window below the proxy timeout", async () => {
    const checkGiven: number[] = [];
    let now = 1_000_000;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const access = { url: "http://127.0.0.1:1", token: TOKEN };
      const slowInstall = await updateBridgeResponse(access, "install", async (_, init) => {
        const deadline = Number(new Headers(init?.headers).get("x-press-before"));
        now += 4_500;
        if (Date.now() > deadline) return Response.json({ error: "Too late" }, { status: 409 });
        return Response.json({ status: "downloaded" });
      }, now + 25_000);
      expect(slowInstall).toEqual({ status: 200, body: { status: "downloaded" } });
      await updateBridgeResponse(access, "check", async (_, init) => {
        checkGiven.push(Number(new Headers(init?.headers).get("x-press-before")) - Date.now());
        return Response.json({ status: "idle" });
      });
      expect(checkGiven[0]).toBeGreaterThan(50_000);
      expect(checkGiven[0]).toBeLessThan(60_000);
    } finally {
      Date.now = realNow;
    }
  });

  it("does not pass a bridge denial through as state", async () => {
    const access = await startBridge();
    expect(await updateBridgeResponse({ ...access, token: "stale-secret" }, "check")).toEqual({
      status: 502,
      body: { error: "update bridge: HTTP 401" },
    });
  });

  it("reports unavailable when the bridge has no updater", async () => {
    const access = await startBridge(404);
    expect(await updateBridgeResponse(access, "state")).toEqual({ status: 200, body: { status: "unavailable" } });
  });

  it("reports an unreachable bridge", async () => {
    const access = await startBridge();
    await new Promise<void>((resolve) => bridge!.close(() => resolve()));
    bridge = null;
    expect(await updateBridgeResponse(access, "state")).toEqual({ status: 502, body: { error: "update bridge unreachable" } });
  });

  it("accepts only update-state parent port messages", () => {
    const state = { status: "downloading", percent: 40, appVersion: "1.0.52" };
    expect(updateStateFromMessage({ type: "openmausbot:update-state", state })).toEqual(state);
    expect(updateStateFromMessage({ type: "openmausbot:managed-composio", state })).toBeNull();
    expect(updateStateFromMessage({ type: "openmausbot:update-state", state: [] })).toBeNull();
    expect(updateStateFromMessage("openmausbot:shutdown")).toBeNull();
  });

  it("scopes update passes to update action routes and drops them on revocation or expiry", () => {
    let now = 1_000;
    let paired = true;
    const passes = createUpdatePasses(() => now);
    const token = passes.issue(() => paired);
    expect(passes.allows(token, "GET", "/api/update/now")).toBe(true);
    expect(passes.allows(token, "POST", "/api/update/install")).toBe(true);
    expect(passes.allows(token, "POST", "/api/update/check")).toBe(true);
    expect(passes.allows(token, "POST", "/api/update/download")).toBe(true);
    expect(passes.allows(token, "GET", "/api/update/state")).toBe(false);
    expect(passes.allows(token, "GET", "/api/bots")).toBe(false);
    expect(passes.allows(token, "POST", "/api/update/now")).toBe(false);
    expect(passes.allows(token, "GET", "/api/update/install")).toBe(false);
    expect(passes.allows("wrong", "POST", "/api/update/install")).toBe(false);
    paired = false;
    expect(passes.allows(token, "POST", "/api/update/install")).toBe(false);
    paired = true;
    expect(passes.allows(token, "POST", "/api/update/install")).toBe(false);
    const fresh = passes.issue(() => true);
    now += 24 * 60 * 60_000;
    expect(passes.allows(fresh, "POST", "/api/update/install")).toBe(false);
  });
});
