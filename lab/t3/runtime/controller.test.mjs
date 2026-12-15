import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchConfigured } from "./host.mjs";

test("one failed control renewal does not block the next chat", async t => {
  const root = mkdtempSync(join(tmpdir(), "controller-"));
  mkdirSync(join(root, "t3/userdata"), { recursive: true });
  const port = 5199;
  const origin = "http://127.0.0.1:" + port;
  const original = globalThis.WebSocket;
  let passes = 0;
  t.after(() => {
    globalThis.WebSocket = original;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  globalThis.WebSocket = class {};
  t.mock.method(globalThis, "fetch", async () => Response.json({ authenticated: passes > 1 }));
  t.mock.method(childProcess, "spawn", (_, args) => {
    const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, stdout: new EventEmitter() });
    if (args[0] === "--no-browser") {
      child.stdin = { end: () => child.emit("close", 0) };
      writeFileSync(join(root, "t3/userdata/server-runtime.json"), JSON.stringify({ pid: 1, origin, serverVersion: "0.1.16" }));
    } else queueMicrotask(() => {
      const refused = args.includes("trial-stop") && ++passes === 2;
      child.stdout.emit("data", args[0] === "--version" ? "t3 v0.1.16" : JSON.stringify({ token: "fake", sessionId: "test" }));
      child.emit("close", refused ? 1 : 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  const host = await launchConfigured({ root, port, cwd: root, env: {}, executable: "fake" });
  try {
    await assert.rejects(host.control(() => assert.fail()), /auth failed/);
    assert.equal(await host.control(() => "ready"), "ready");
    assert.equal(passes, 3);
  } finally { await host.close(); }
});
