import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";

import { createAppAuthorization, readDecisionProof, waitForAppToken } from "./local-api-auth.mjs";

const origin = "http://127.0.0.1:18799";
const token = "a".repeat(48);
const app = { id: 12, isDestroyed: () => false, getURL: () => origin };
const request = { url: `${origin}/api/bots`, webContentsId: app.id, frame: { url: origin }, requestHeaders: {} };

describe("app authorization", () => {
  it.each(["bots", "events", "attachments/image.png"])("authenticates app requests to %s", (path) => {
    const auth = createAppAuthorization();
    auth.bind(origin, token);
    expect(auth.headers({ ...request, url: `${origin}/api/${path}` }, app).Authorization).toBe(`Bearer ${token}`);
  });

  it("rejects other views, origins, frames, ports, and static assets", () => {
    const auth = createAppAuthorization();
    auth.bind(origin, token);
    for (const patch of [
      { webContentsId: 13 }, { url: "http://127.0.0.1:8799/api/bots" },
      { url: "https://example.com/api/bots" }, { frame: { url: "https://example.com" } },
      { frame: null }, { url: `${origin}/assets/app.js` },
    ]) expect(auth.headers({ ...request, ...patch }, app).Authorization).toBeUndefined();
    expect(auth.headers(request, { ...app, getURL: () => "https://example.com" }).Authorization).toBeUndefined();
  });

  it("strips the token on redirects and replaces stale bindings", () => {
    const auth = createAppAuthorization();
    auth.bind(origin, token);
    const redirected = { ...request, requestHeaders: { Authorization: `Bearer ${token}` }, url: "https://example.com/api/bots" };
    expect(auth.headers(redirected, app).Authorization).toBeUndefined();
    const fresh = "b".repeat(48);
    auth.bind(origin, fresh);
    expect(auth.headers({ ...request, requestHeaders: redirected.requestHeaders }, app).Authorization).toBe(`Bearer ${fresh}`);
    auth.bind(origin, null);
    expect(auth.headers(request, app).Authorization).toBeUndefined();
    expect(auth.headers(redirected, app).Authorization).toBeUndefined();
  });

  it("adds the decision proof only to the window's own top-frame POST to the answer route", () => {
    const auth = createAppAuthorization();
    auth.bind(origin, token);
    const proof = "c".repeat(48);
    auth.decide(proof);
    const answer = { ...request, method: "POST", url: `${origin}/api/computer-apps/answer` };
    expect(auth.headers(answer, app)["x-wink-decision"]).toBe(proof);
    for (const patch of [
      { method: "GET" }, { url: `${origin}/api/bots` }, { frame: { url: origin, parent: { url: origin } } },
      { webContentsId: 13 }, { url: "https://example.com/api/computer-apps/answer" },
    ]) expect(auth.headers({ ...answer, ...patch }, app)["x-wink-decision"]).toBeUndefined();
    const forged = { ...request, method: "POST", url: `${origin}/api/bots`, requestHeaders: { "X-Wink-Decision": proof } };
    expect(auth.headers(forged, app)["X-Wink-Decision"]).toBeUndefined();
    auth.decide(null);
    expect(auth.headers(answer, app)["x-wink-decision"]).toBeUndefined();
    expect(readDecisionProof({ type: "wink:decision-proof", secret: proof })).toBe(proof);
    expect(readDecisionProof({ type: "orbit:api-token", token: proof })).toBeNull();
  });

  it("accepts only a private token message and fails closed on child exit", async () => {
    const child = new EventEmitter();
    const pending = waitForAppToken(child, 1000);
    child.emit("message", { type: "unrelated", token });
    child.emit("message", { type: "orbit:api-token", token });
    expect(await pending).toBe(token);
    const exited = waitForAppToken(child, 1000);
    child.emit("exit", 1);
    expect(await exited).toBeNull();
  });
});
