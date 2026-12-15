import { expect, it } from "vitest";
import { engineEnv } from "../server/t3/host.mjs";
import { ensureListed, providerSettings } from "../server/t3/providers.mjs";

// The engine's side of a connection. It sends a keep-alive frame whenever it had nothing to say for 20 seconds.
function fakeEngine(late) {
  const checks = [];
  function provider(instanceId, driver) {
    const ready = !late.has(instanceId);
    return { instanceId, driver, enabled: true, installed: true, status: ready ? "ready" : "error",
      auth: { status: ready ? "authenticated" : "unknown" },
      models: ready ? [{ slug: "sample", name: "Sample", isCustom: false, capabilities: null }] : [] };
  }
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
          say({ _tag: "Chunk", requestId: id, values: [{ version: 1, type: "snapshot",
            config: { providers: [provider("codex", "codex"), provider("claudeAgent", "claudeAgent")] } }] });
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

function open(late, ready = true) {
  const engine = fakeEngine(new Set(late));
  const accounts = id => () => ({ main: id, accounts: [{ id, ready }] });
  return { engine, host: providerSettings({}, () => {}, accounts("claude"), accounts("codex"))(engine) };
}
const listed = host => host.instances.map(row => row.instanceId).sort();

it("reads the engine list across the engine's keep-alive frames", async () => {
  const { host } = open([]);
  await host.refresh();
  expect(listed(host)).toEqual(["claudeAgent", "codex"]);
});

it("checks an engine that ran out of time again, once for all chats that wait for it", async () => {
  const { engine, host } = open(["claudeAgent"]);
  await host.refresh();
  expect(listed(host)).toEqual(["codex"]);
  await Promise.all([ensureListed(host, "claudeAgent"), ensureListed(host, "claudeAgent"), ensureListed(host, "codex")]);
  expect(listed(host)).toEqual(["claudeAgent", "codex"]);
  expect(engine.checks).toEqual([["server.refreshProviders", { instanceId: "claudeAgent", omitProviders: true }]]);
});

it("does not check an engine without a signed-in account", async () => {
  const { engine, host } = open(["claudeAgent"], false);
  await ensureListed(host, "claudeAgent").catch(() => {});
  await host.recheck("claudeAgent");
  expect(engine.checks).toEqual([]);
});

it("gives Muse as long to start as the list can wait for", () => {
  expect(engineEnv({}, "home", 1).T3CODE_MUSE_PROBE_TIMEOUT_MS).toBe("15000");
});
