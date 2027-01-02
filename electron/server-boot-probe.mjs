// Kernel of the packaged-server boot wait: poll a freshly
// forked child's /api/health until it either proves its identity, we learn
// some other process owns the port, or the wall-clock budget runs out.
//
// Extracted from electron/main.mjs so the failure modes below can carry
// regression tests without booting Electron (main.mjs is not importable in a
// bare node test — importing it starts the whole app bootstrap).
//
// - The budget is wall-clock and shared by every step: each in-flight probe is
//   aborted at the remaining deadline, so a server that accepts connections
//   but never answers cannot wedge the launcher past its own timeout.
// - ANY HTTP answer on the port proves somebody owns it. Only our own child's
//   identity payload counts as ready; everything else (a 404/503 from an
//   unrelated app, wrong pid, non-JSON body) is reported as a foreign owner
//   immediately instead of burning the rest of the budget re-polling a port
//   we will never win.
// - The expected pid must be read as a GETTER at response time, not captured
//   when the caller forks: Electron's utilityProcess assigns proc.pid on the
//   async `spawn` event, so a value grabbed right after fork() is still
//   undefined and our own freshly-bound child would fail the identity match
//   and be reaped as a "foreign owner" on its very first health answer.

import { createServer } from "node:net";

export const BOOT_PROBE_INTERVAL_MS = 50;
const PORT_RELEASE_MS = 10_000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {{
 *   port: number,
 *   pid: () => number | undefined,
 *   bootTimeoutMs: number,
 *   isExited?: () => boolean,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   fetchImpl?: typeof fetch,
 * }} options
 * @returns {Promise<{ outcome: "ready" | "foreign-owner" | "timeout" | "exited" }>}
*/
export async function pollServerIdentity({
  port,
  pid,
  bootTimeoutMs,
  isExited = () => false,
  now = Date.now,
  sleep = defaultSleep,
  fetchImpl = globalThis.fetch,
}) {
  const startedAt = now();
  const deadline = startedAt + bootTimeoutMs;
  for (;;) {
    if (isExited()) return { outcome: "exited" };
    const remainingMs = Math.max(0, deadline - now());
    if (remainingMs <= 0) return { outcome: "timeout" };

    let res;
    try {
      res = await fetchImpl(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(remainingMs),
      });
    } catch {
      // Not up yet, or this probe ran into the wall-clock budget — either way
      // back off to the poll interval, then let the loop condition decide.
      await sleep(Math.min(BOOT_PROBE_INTERVAL_MS, Math.max(1, deadline - now())));
      continue;
    }
    const body = await res.json().catch(() => null);
    // Body consumption is covered by the same abort signal as fetch. If it
    // reaches the deadline, a null body means the probe timed out—not that a
    // different process answered on the port.
    if (now() >= deadline) return { outcome: "timeout" };
    // Read the expected pid NOW, after the response landed: until the child's
    // `spawn` event fires the getter yields undefined, and a child that has
    // not spawned cannot be the one answering — so an answer during that
    // window is genuinely somebody else's.
    const expectedPid = pid();
    const identified =
      res.ok &&
      expectedPid !== undefined &&
      body?.app === "openmausbot" &&
      body.pid === expectedPid &&
      body.static;
    if (!identified) return { outcome: "foreign-owner" };
    // A response that finishes after the budget must not count as a healthy
    // boot — re-check the clock before declaring victory.
    if (now() >= deadline) return { outcome: "timeout" };
    return { outcome: "ready", latencyMs: now() - startedAt };
  }
}

/** Null when `port` can be bound, else why not. */
function bindError(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error) => resolve(error.code));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(null)));
  });
}

// Signal 0 only looks; another user's process answers EPERM.
function sameUser(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

/** True once `port` is free. Waits while this user's last Wink, or something that answers nothing, holds it; any other owner is final. */
export async function waitForPort({
  port,
  now = Date.now,
  sleep = defaultSleep,
  fetchImpl = globalThis.fetch,
  bind = bindError,
  isOwn = sameUser,
}) {
  const deadline = now() + PORT_RELEASE_MS;
  for (;;) {
    const error = await bind(port);
    if (!error) return true;
    const remainingMs = deadline - now();
    if (error !== "EADDRINUSE" || remainingMs <= 0) return false;
    const res = await fetchImpl(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(Math.min(1_000, remainingMs)),
    }).catch(() => null);
    if (res) {
      const body = await res.json().catch(() => null);
      if (body?.app !== "openmausbot" || !body.static || !isOwn(body.pid)) return false;
    }
    await sleep(BOOT_PROBE_INTERVAL_MS);
  }
}

/** Starts the server on the first port that works. The window's saved drafts belong to the first one, so that gets a second try once it is free. */
export async function startOnPorts({ ports, start, portFree = waitForPort, sleep = defaultSleep }) {
  let everyPortForeignOwned = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const port of ports) {
      for (let again = attempt === 0 && port === ports[0]; ; again = false) {
        const started = await start(port);
        if (started.proc) return { ...started, port };
        // A child that exited or timed out is not evidence of a port conflict —
        // only "another process answered health checks" is.
        if (started.reason !== "foreign-owner") everyPortForeignOwned = false;
        if (!again || !(await portFree({ port }))) break;
      }
    }
    await sleep(2500);
  }
  return { proc: null, everyPortForeignOwned };
}
