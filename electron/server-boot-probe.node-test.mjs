import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { runInNewContext } from "node:vm";

import * as bootProbe from "./server-boot-probe.mjs";
import { createServerRevival } from "./server-revival.mjs";

const { BOOT_PROBE_INTERVAL_MS, pollServerIdentity, waitForPort } = bootProbe;

const OUR_BODY = () => ({ app: "openmausbot", pid: 4242, static: true });

function okFetch({ body = OUR_BODY(), status = 200 } = {}) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

test("polls often enough that a just-listening child is noticed in well under a frame budget", () => {
  assert.ok(
    BOOT_PROBE_INTERVAL_MS > 0 && BOOT_PROBE_INTERVAL_MS <= 100,
    `poll interval ${BOOT_PROBE_INTERVAL_MS}ms exceeds one-frame budget`,
  );
});

test("returns ready when our own child answers with its identity", async () => {
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => 4242,
    bootTimeoutMs: 5_000,
    fetchImpl: okFetch(),
  });
  assert.equal(outcome.outcome, "ready");
});

test("a never-completing /api/health cannot wedge the launcher past the boot budget", async () => {
  // Hangs until the probe aborts it, exactly like a server that accepts the
  // connection but never writes a response.
  const hangUntilAborted = async (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  const startedAt = Date.now();
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => 4242,
    bootTimeoutMs: 300,
    fetchImpl: hangUntilAborted,
  });
  assert.equal(outcome.outcome, "timeout");
  assert.ok(Date.now() - startedAt < 5_000, "must bail out well before an unbounded wait");
});

test("a non-2xx health response is a foreign owner, reported without waiting out the budget", async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    return { ok: false, status: 503, json: async () => null };
  };
  const startedAt = Date.now();
  const outcome = await pollServerIdentity({
    port: 18799,
    pid: () => 4242,
    bootTimeoutMs: 60_000,
    fetchImpl,
  });
  assert.equal(outcome.outcome, "foreign-owner");
  assert.equal(attempts, 1);
  assert.ok(Date.now() - startedAt < 1_000);
});

test("a non-JSON body on an HTTP response counts as a foreign owner too", async () => {
  const outcome = await pollServerIdentity({
    port: 28799,
    pid: () => 4242,
    bootTimeoutMs: 60_000,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => "not json-shaped" }),
  });
  assert.equal(outcome.outcome, "foreign-owner");
});

test("an incomplete response body that reaches the deadline is a timeout", async () => {
  let atDeadline = false;
  const outcome = await pollServerIdentity({
    port: 28799,
    pid: () => 4242,
    bootTimeoutMs: 1_000,
    now: () => (atDeadline ? 1_000 : 0),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        atDeadline = true;
        throw new DOMException("body aborted", "AbortError");
      },
    }),
  });
  assert.equal(outcome.outcome, "timeout");
});

test("an identity mismatch (same payload shape, wrong pid) stays foreign", async () => {
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => 4242,
    bootTimeoutMs: 5_000,
    fetchImpl: okFetch({ body: { app: "openmausbot", pid: 999, static: true } }),
  });
  assert.equal(outcome.outcome, "foreign-owner");
});

test("a response that lands after the deadline never returns ready", async () => {
  // The clock crosses the budget while the matching response is in flight.
  let reads = 0;
  const now = () => [0, 0, 1_001][Math.min(reads++, 2)];
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => 4242,
    bootTimeoutMs: 1_000,
    now,
    sleep: async () => {},
    fetchImpl: okFetch(),
  });
  assert.equal(outcome.outcome, "timeout");
});

test("connection failures keep retrying until the budget runs out", async () => {
  let attempts = 0;
  const refused = async () => {
    attempts += 1;
    throw new Error("ECONNREFUSED");
  };
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => 4242,
    bootTimeoutMs: 1_500,
    fetchImpl: refused,
    sleep: async () => {},
  });
  assert.equal(outcome.outcome, "timeout");
  assert.ok(attempts >= 2, `expected several polls, saw ${attempts}`);
});

test("reports exit instead of polling after the child has died", async () => {
  let attempts = 0;
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => 4242,
    bootTimeoutMs: 5_000,
    isExited: () => true,
    fetchImpl: async () => {
      attempts += 1;
      throw new Error("should not be reached");
    },
  });
  assert.equal(outcome.outcome, "exited");
  assert.equal(attempts, 0);
});

test("regression: a pid read before the spawn event must not doom our own child", async () => {
  // Mirrors the packaged-app smoke failure: Electron's utilityProcess assigns
  // proc.pid on the async `spawn` event, so a value captured at fork() time is
  // undefined while the child is already binding its port. The first probe is
  // refused (still booting), the second gets our child's real identity — and
  // the pid getter now reports the spawned pid. A pid *value* captured at
  // fork time turned this exact sequence into "foreign-owner" + a reaped
  // healthy child.
  let spawned = false;
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) throw new Error("ECONNREFUSED");
    return { ok: true, status: 200, json: async () => ({ app: "openmausbot", pid: 4242, static: true }) };
  };
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => (spawned ? 4242 : undefined),
    bootTimeoutMs: 5_000,
    sleep: async () => {
      spawned = true; // the spawn event lands while we back off between polls
    },
    fetchImpl,
  });
  assert.equal(outcome.outcome, "ready");
  assert.equal(calls, 2);
});

test("an answer that arrives while the pid is still unknown is a foreign owner", async () => {
  // A child that has not spawned yet cannot be listening; if somebody
  // answers anyway, it is genuinely not ours.
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => undefined,
    bootTimeoutMs: 5_000,
    fetchImpl: okFetch(),
  });
  assert.equal(outcome.outcome, "foreign-owner");
});

// main.mjs's own start and restart on a fake clock: until `heldMs` the owner of 8799 answers health checks.
function desktopStart({ heldMs = 0, owner = OUR_BODY(), isOwn = () => true, firstTry = null } = {}) {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const code = main.slice(main.indexOf("async function startServerPackaged("), main.indexOf("async function syncDevTerminalBridge("));
  const state = { clock: 0, tried: [], pages: [] };
  const sleep = async (ms) => { state.clock += ms; };
  const held = () => state.clock < heldMs;
  const portFree = ({ port }) => waitForPort({
    port,
    now: () => state.clock,
    sleep,
    bind: async () => (held() ? "EADDRINUSE" : null),
    fetchImpl: okFetch({ body: owner }),
    isOwn,
  });
  const context = {
    startOnPorts: (options) => bootProbe.startOnPorts({ ...options, portFree, sleep }),
    setTimeout: (done, ms) => { state.clock += ms; done(); },
    startServerOn: async (port) => {
      state.tried.push(port);
      if (firstTry && state.tried.length === 1) return { proc: null, reason: firstTry };
      if (port === 8799 && held()) return { proc: null, reason: "foreign-owner" };
      return { proc: {}, token: "token" };
    },
    createServerRevival,
    verifyProbe: null, quitting: false, serverProc: null, SERVER_PORT: 8799, serverToken: null, serverStartConflictOnly: false,
    crashStats: { flush: async () => {} }, appAuthorization: { bind() {} }, updateCompanionHarness() {},
    childEnvCredentials: {}, secureCredentials: {}, absorbPackagedPlaintextSecrets: (stored) => stored,
    slog() {}, serverReady: false, serverKeptStopping: false, packagedBootPhase: null, BOOT_CONNECTING: 0, BOOT_READY: 1, BOOT_FAILED: 2,
    pushGoogleSession: async () => {}, terminalBridgeAccess: null, deliverMailboxOutbox: async () => {}, app: { getPath: () => "profile" }, paneRuns: {},
    livePackagedWindow: () => null, connectingPageHref() {}, packagedWindowHref() {},
  };
  const [start, revive] = runInNewContext(`${code}\n[startServerPackaged, reviveServer]`, context);
  return { context, state, start, revive };
}

test("a clean start tries 8799 once and waits for nothing", async () => {
  const desktop = desktopStart();
  assert.equal(await desktop.start(), true);
  assert.deepEqual(desktop.state.tried, [8799]);
  assert.equal(desktop.state.clock, 0);
});

for (const heldMs of [1_000, 3_000, 6_000]) {
  test(`a start and a restart stay on 8799 when the last Wink lets go after ${heldMs} ms`, async () => {
    for (const run of ["start", "revive"]) {
      const desktop = desktopStart({ heldMs });
      assert.equal(await desktop[run](), true);
      assert.equal(desktop.context.SERVER_PORT, 8799, run);
      assert.deepEqual(desktop.state.tried, [8799, 8799]);
      assert.ok(desktop.state.clock <= heldMs + BOOT_PROBE_INTERVAL_MS, `${run} waited ${desktop.state.clock} ms`);
    }
  });
}

for (const firstTry of ["exited", "timeout"]) {
  test(`a first try that ended with "${firstTry}" is made again on 8799`, async () => {
    const desktop = desktopStart({ firstTry });
    assert.equal(await desktop.start(), true);
    assert.equal(desktop.context.SERVER_PORT, 8799);
    assert.equal(desktop.state.clock, 0);
  });
}

test("another program, or a second user's Wink, sends the start to 18799 at once", async () => {
  for (const other of [{ owner: { hello: "world" } }, { isOwn: () => false }]) {
    const desktop = desktopStart({ heldMs: Infinity, ...other });
    assert.equal(await desktop.start(), true);
    assert.deepEqual(desktop.state.tried, [8799, 18799]);
    assert.equal(desktop.state.clock, 0);
  }
});

test("a last Wink that never lets go does not hold the start for ever", async () => {
  const desktop = desktopStart({ heldMs: Infinity });
  assert.equal(await desktop.start(), true);
  assert.equal(desktop.context.SERVER_PORT, 18799);
  assert.equal(desktop.state.clock, 10_000);
});

test("a port the system refuses for another reason is not waited for", async () => {
  assert.equal(await waitForPort({ port: 1, bind: async () => "EACCES", fetchImpl: () => assert.fail("asked its owner") }), false);
});

test("a real server of this user is waited for until its port is free", async (t) => {
  let asked = 0;
  const server = createServer((_req, res) => {
    asked += 1;
    res.writeHead(200, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ app: "openmausbot", pid: process.pid, static: true }));
    if (asked === 3) server.close();
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  assert.equal(await waitForPort({ port: server.address().port }), true);
  assert.equal(asked, 3);
});
