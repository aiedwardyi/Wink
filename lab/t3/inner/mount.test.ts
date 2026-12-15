import assert from "node:assert/strict";
import test from "node:test";
import { threadUrl, checkSession, chatRoutes } from "./mount.ts";

test("only explicit loopback origins and thread paths are accepted", () => {
  const host = "http://127.0.0.1:51001";
  assert.equal(threadUrl(host, "env-id", "thread-1"), host + "/env-id/thread-1");
  assert.equal(threadUrl(host, "env-id", "thread:1"), host + "/env-id/thread%3A1");
  assert.equal(threadUrl(host, "env-id", "thread:delegated-task:command%3Amcp%3A123"),
    host + "/env-id/thread%3Adelegated-task%3Acommand%253Amcp%253A123");
  assert.throws(() => threadUrl(host, "env%3Aid", "thread:1"));
  for (const origin of ["http://127.0.0.1", "http://localhost:51001", "https://example.invalid",
    host + "/extra", host + "?param=1", "http://x@127.0.0.1:51001"]) {
    assert.throws(() => threadUrl(origin, "env-id", "thread-1"));
  }
  for (const id of ["", "..", "x?key", "one/two", "x#link", "%2f"]) {
    assert.throws(() => threadUrl(host, "env-id", id));
    assert.throws(() => threadUrl(host, id, "thread-1"));
  }
});

test("the web client requires just the two orchestration scopes", () => {
  const scopes = ["orchestration:read", "orchestration:operate"];
  checkSession({ authenticated: true, permissions: scopes });
  assert.throws(() => checkSession({ authenticated: false, permissions: scopes }));
  assert.throws(() => checkSession({ authenticated: true, scopes: [scopes[0]] }));
  assert.throws(() => checkSession({ authenticated: true, scopes, permissions: [...scopes, "access:write"] }));
});

test("only the selected host, visited threads and native chat resources are reachable", () => {
  const origin = "http://127.0.0.1:54321";
  const routes = chatRoutes(origin, "env");
  const route = routes.add("mcp:launch:1");
  const history = "/api/orchestration/threads/mcp%3Alaunch%3A1/history?cursor=next";
  assert.ok(routes.http("GET", new URL(route)));
  for (const path of [history, "/assets/main.js", "/api/auth/session", "/.well-known/t3/environment"]) {
    assert.ok(routes.http("GET", new URL(path, origin)));
    assert.ok(!routes.http("POST", new URL(path, origin)));
  }
  for (const path of ["/env/other", "/api/orchestration/threads/other/history",
    "/api/observability/v1/traces", "/mcp", "/api/auth/session/revoke",
    "http://127.0.0.1:54322/assets/file", "https://example.invalid/assets/file"]) {
    assert.ok(!routes.http("GET", new URL(path, origin)));
  }
  assert.ok(routes.socket(new URL("ws://127.0.0.1:54321/ws")));
  assert.ok(routes.socket(new URL("ws://127.0.0.1:54321/ws?clientSurface=web&frameParts=1&ackWindow=32")));
  for (const url of ["ws://127.0.0.1:54322/ws", "ws://127.0.0.1:54321/other",
    "ws://127.0.0.1:54321/ws?wsTicket=invalid", "ws://127.0.0.1:54321/ws?secret=value",
    "ws://example.invalid/ws"]) {
    assert.ok(!routes.socket(new URL(url)));
  }
});
