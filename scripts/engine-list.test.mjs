import { expect, it } from "vitest";
import { engineEnv } from "../server/t3/host.mjs";
import { ensureListed, providerSettings } from "../server/t3/providers.mjs";

// What the engine says about a check that is still running, and about one that ended without an answer.
const running = { codex: "Codex provider status has not been checked in this session yet.",
  claudeAgent: "Claude provider status has not been checked in this session yet.", muse: "Checking Muse Code CLI availability..." };
const gaveUp = { codex: "Timed out while checking Codex app-server provider status.",
  claudeAgent: "Claude Agent CLI failed while checking account status." };

// The engine's side of a connection. It sends a keep-alive frame whenever it had nothing to say for 20 seconds.
function fakeEngine(late, starting = new Set()) {
  const checks = [];
  function provider(instanceId) {
    const pending = starting.has(instanceId), ready = !pending && !late.has(instanceId);
    return { instanceId, driver: instanceId, enabled: true, installed: true, status: ready ? "ready" : pending ? "warning" : "error",
      auth: { status: ready ? "authenticated" : "unknown" }, ...(!ready && { message: (pending ? running : gaveUp)[instanceId] }),
      models: ready ? [{ slug: "sample", name: "Sample", isCustom: false, capabilities: null }] : [] };
  }
  const providers = () => [provider("codex"), provider("claudeAgent"), ...(starting.has("muse") ? [provider("muse")] : [])];
  function rpc() {
    const say = frame => socket.onmessage({ data: JSON.stringify(frame) });
    const socket = { close() {}, send(data) {
      const { _tag, id, tag, payload } = JSON.parse(data);
      if (_tag !== "Request") return;
      setImmediate(() => {
        say({ _tag: "Pong" });
        if (tag === "subscribeServerLifecycle") {
          say({ _tag: "Chunk", requestId: id, values: [{ version: 1, sequence: 1, type: "ready",
            payload: { at: new Date().toISOString(), environment: {} } }] });
        } else if (tag === "subscribeServerConfig") {
          say({ _tag: "Chunk", requestId: id, values: [{ version: 1, type: "snapshot", config: { providers: providers() } }] });
          for (const instanceId of [...starting]) {
            checks.push(["listed while checking", instanceId]);
            starting.delete(instanceId);
            say({ _tag: "Chunk", requestId: id, values: [{ version: 1, type: "providerStatuses", payload: { providers: providers() } }] });
          }
        } else {
          checks.push([tag, payload]);
          late.delete(payload.instanceId);
          say({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { providers: [] } } });
        }
      });
    } };
    setImmediate(() => socket.onopen());
    return socket;
  }
  return { checks, access: { rpc } };
}

function open(late, { ready = true, starting } = {}) {
  const engine = fakeEngine(new Set(late), new Set(starting));
  const accounts = id => () => ({ main: id, accounts: [{ id, ready }] });
  return { engine, host: providerSettings({ muse: { driver: "muse", enabled: true } }, () => {}, accounts("claude"), accounts("codex"))(engine) };
}
const listed = host => host.instances.map(row => row.instanceId).sort();

it("reads the engine list across the engine's keep-alive frames", async () => {
  const { host } = open([]);
  await host.refresh();
  expect(listed(host)).toEqual(["claudeAgent", "codex"]);
});

it("checks an engine that ran out of time again, once for all chats that wait for it", async () => {
  for (const [late, other] of [["claudeAgent", "codex"], ["codex", "claudeAgent"]]) {
    const { engine, host } = open([late]);
    await host.refresh();
    expect(listed(host)).toEqual([other]);
    await Promise.all([ensureListed(host, late), ensureListed(host, late), ensureListed(host, other)]);
    expect(listed(host)).toEqual(["claudeAgent", "codex"]);
    expect(engine.checks).toEqual([["server.refreshProviders", { instanceId: late, omitProviders: true }]]);
  }
});

it.each(["codex", "claudeAgent", "muse"])("waits for the first check of %s while it is still running", async starting => {
  const { engine, host } = open([], { starting: [starting] });
  await host.refresh();
  expect(listed(host)).toEqual(["claudeAgent", "codex"]);
  expect(engine.checks).toEqual([["listed while checking", starting]]);
});

it("does not check an engine without a signed-in account", async () => {
  const { engine, host } = open(["claudeAgent"], { ready: false });
  await ensureListed(host, "claudeAgent").catch(() => {});
  await host.recheck("claudeAgent");
  expect(engine.checks).toEqual([]);
});

it("gives Muse as long to start as the list can wait for", () => {
  expect(engineEnv({}, "home", 1).T3CODE_MUSE_PROBE_TIMEOUT_MS).toBe("15000");
});
