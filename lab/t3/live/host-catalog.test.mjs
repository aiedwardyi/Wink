import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";

import { startServer } from "../runtime/host.mjs";
import { scratch } from "../runtime/release.mjs";
import { hostCatalog, recheckProvider } from "./host-catalog.mjs";
import { catalog, modelSelector } from "./models.mjs";

function provider(patch = {}) {
  return {
    instanceId: "local", driver: "codex", enabled: true, installed: true, status: "ready",
    version: null, checkedAt: new Date().toISOString(), auth: { status: "authenticated", label: "private" },
    models: [{ slug: "small", name: "Small", isCustom: false, capabilities: null }],
    slashCommands: [], skills: [], ...patch,
  };
}

function trial(open = hostCatalog) {
  const sent = [];
  let closed = 0;
  const socket = {
    send(data) { sent.push(JSON.parse(data)); },
    close() { closed++; },
  };
  const result = open({ access: { rpc: () => socket } });
  socket.onopen();
  const [lifecycle] = sent;
  const message = frame => socket.onmessage({ data: JSON.stringify(frame) });
  const chunk = (requestId, ...values) => message({ _tag: "Chunk", requestId, values });
  function ready() {
    chunk(lifecycle.id, { version: 1, sequence: 1, type: "ready",
      payload: { at: new Date().toISOString(), environment: {} } });
    return sent.find(frame => frame.tag === "subscribeServerConfig").id;
  }
  return { socket, sent, lifecycle, result, message, chunk, ready, closed: () => closed };
}

const snapshot = (...providers) => ({ version: 1, type: "snapshot", config: { providers } });

test("waits for command readiness and returns the original selectable Codex catalog", async () => {
  const { sent, lifecycle, result, socket, chunk, ready, closed } = trial();
  assert.equal(lifecycle.tag, "subscribeServerLifecycle");
  chunk(lifecycle.id, { version: 1, sequence: 0, type: "welcome", payload: {} });
  assert.deepEqual(sent.slice(1), [{ _tag: "Ack", requestId: lifecycle.id }]);
  const requestId = ready();
  assert.notEqual(requestId, lifecycle.id);
  const codex = provider({ models: [
    { slug: "large", name: "Large", isCustom: false, capabilities: { optionProfileId: "p" } },
  ] });
  const modelCapabilityProfiles = { p: [
    { type: "select", id: "effort", options: [{ id: "high" }] },
  ] };
  const config = {
    providers: [provider({ instanceId: "other", driver: "acpRegistry" }), codex,
      provider({ instanceId: "off", enabled: false })],
    modelCapabilityProfiles, settings: { secret: "private" },
  };
  const values = [{ version: 1, type: "compactSnapshot", config }];
  socket.onmessage({ data: new TextEncoder().encode(JSON.stringify({ _tag: "Chunk", requestId, values })).buffer });
  const instances = await result;
  assert.deepEqual(instances, catalog({ providers: [codex], modelCapabilityProfiles }));
  assert.doesNotMatch(JSON.stringify(instances), /private/);
  assert.deepEqual(modelSelector(instances)({ instanceId: "local", model: "large", effort: "high" }).options,
    [{ id: "effort", value: "high" }]);
  assert.equal(closed(), 1);
});

test("waits through the initial unchecked provider for a full status list without polling", async () => {
  const { sent, result, chunk, ready, closed } = trial();
  const id = ready();
  chunk(id, snapshot(provider({ installed: false, status: "warning", auth: { status: "unknown" }, models: [] })));
  assert.deepEqual(sent.at(-1), { _tag: "Ack", requestId: id });
  assert.equal(closed(), 0);
  chunk(id, { version: 1, type: "providerStatuses", payload: { providers: [provider()] } });
  assert.deepEqual(await result, catalog([provider()]));
  assert.equal(sent.filter(frame => frame._tag === "Request").length, 2);
  assert.equal(closed(), 1);
});

test("rejects malformed, ambiguous, stale and unsupported catalogs", async () => {
  const source = provider();
  for (const event of [
    { version: 1, type: "providerStatuses", payload: { providers: [source] } },
    { version: 1, type: "providerStatusDeltas", payload: { providers: [source] } },
    { ...snapshot(source), version: 2 },
    { version: 1, type: "snapshot", config: { providers: source } },
    { version: 1, type: "compactSnapshot", config: { providers: [source], modelCapabilityProfiles: [] } },
    snapshot(), snapshot(null), snapshot(provider({ driver: "other" })),
    snapshot(source, provider({ instanceId: "another" })), snapshot(source, provider({ driver: "other" })),
    ...[
      { enabled: false }, { installed: false }, { status: "warning" }, { availability: "unavailable" },
      { modelsRetained: true }, { modelsIncomplete: true }, { auth: { status: "unauthenticated" } },
      { models: [] }, { models: undefined }, { models: [...source.models, ...source.models] },
      { models: [{ ...source.models[0], capabilities: { optionProfileId: "missing" } }] },
      { supportedRuntimeModes: ["full-access"] }, { updateRequiredModels: [{ slug: "small" }] },
    ].map(patch => snapshot(provider(patch))),
  ]) {
    const { ready, chunk, result, closed } = trial();
    chunk(ready(), event);
    await assert.rejects(result, /T3/);
    assert.equal(closed(), 1);
  }
});

test("rejects incomplete provider records and malformed model defaults", async () => {
  for (const patch of [
    { checkedAt: undefined }, { version: undefined }, { checkedAt: "invalid" },
    { models: [{ ...provider().models[0], isDefault: "false" }] },
  ]) {
    const { ready, chunk, result, closed } = trial();
    chunk(ready(), snapshot(provider(patch)));
    await assert.rejects(result, /T3/);
    assert.equal(closed(), 1);
  }
});

test("does not switch instances within a config reply", async () => {
  const { ready, chunk, result, closed } = trial();
  chunk(ready(), snapshot(provider()), snapshot(provider({ instanceId: "replacement" })));
  await assert.rejects(result, /T3/);
  assert.equal(closed(), 1);
});

test("refuses mismatched replies, broken streams and invalid readiness without disclosing payloads", async () => {
  for (const fail of [
    t => t.chunk("other", snapshot(provider())),
    t => t.chunk(t.lifecycle.id, { version: 1, type: "ready" }),
    t => t.chunk(t.lifecycle.id, snapshot(provider())),
    t => t.chunk(t.ready() + "-wrong", snapshot(provider())),
    t => t.message({ _tag: "Exit", requestId: t.ready(), exit: { _tag: "Failure", cause: "private" } }),
    t => t.socket.onmessage({ data: "private" }),
    t => t.socket.onerror(),
    t => t.socket.onclose(),
  ]) {
    const t = trial();
    fail(t);
    await assert.rejects(t.result, error => /T3/.test(error.message) && !/private/.test(error.message));
    assert.equal(t.closed(), 1);
  }
  await assert.rejects(hostCatalog({ access: { rpc() { throw new Error("private"); } } }), /T3/);
});

test("closes an unresponsive host socket", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { result, closed } = trial();
  t.mock.timers.tick(60000);
  await assert.rejects(result, /timed out/);
  assert.equal(closed(), 1);
});

const recheck = server => recheckProvider(server, "second");

test("another check asks about one provider and waits for the engine's answer", async () => {
  const { sent, result, message, closed } = trial(recheck);
  assert.deepEqual(sent, [{ _tag: "Request", id: "1", tag: "server.refreshProviders",
    payload: { instanceId: "second", omitProviders: true }, headers: [] }]);
  assert.equal(closed(), 0);
  message({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { providers: [] } } });
  await result;
  assert.equal(closed(), 1);
});

test("another check fails with the engine's refusal, a lost connection or no answer, without its details", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const fail of [
    check => check.message({ _tag: "Exit", requestId: "1", exit: { _tag: "Failure", cause: "private" } }),
    check => check.message({ _tag: "Exit", requestId: "2", exit: { _tag: "Success" } }),
    check => check.chunk("1", "private"),
    check => check.socket.onclose(),
    () => t.mock.timers.tick(60000),
  ]) {
    const check = trial(recheck);
    fail(check);
    await assert.rejects(check.result, error => /T3/.test(error.message) && !/private/.test(error.message));
    assert.equal(check.closed(), 1);
  }
});

test("reads the pinned host's scripted Codex models and native effort", async t => {
  const root = await mkdtemp(join(scratch, "host-catalog-"));
  const server = await startServer(root, { browser: true });
  t.after(async () => {
    await server.close();
    assert.equal(dirname(root), scratch);
    await rm(root, { recursive: true });
  });
  await recheckProvider(server, "codex");
  const instances = await hostCatalog(server);
  assert.equal(instances.length, 1);
  const [{ instanceId, driverKind, models }] = instances;
  assert.equal(instanceId, "codex");
  assert.equal(driverKind, "codex");
  assert.equal(models.default, "gpt-5.4");
  assert.deepEqual(models.options.map(option => option.id), ["gpt-5.4", "gpt-5.5"]);
  const select = modelSelector(instances);
  for (const { id: model, effortLevels } of models.options) {
    assert.deepEqual(effortLevels, ["medium"]);
    assert.deepEqual(select({ instanceId, model, effort: "medium" }), {
      instanceId, model, options: [{ id: "reasoningEffort", value: "medium" }],
    });
    assert.throws(() => select({ instanceId, model, effort: "high" }), /Unsupported/);
  }
});

test("the ready status inherits the first snapshot's model option profiles", async () => {
  const { result, ready, chunk } = trial();
  const id = ready();
  const initial = snapshot(provider({ installed: false, status: "warning", auth: { status: "unknown" }, models: [] }));
  const profiles = { p: [{ type: "select", id: "effort", options: [{ id: "low" }] }] };
  initial.config.modelCapabilityProfiles = profiles;
  chunk(id, initial);
  const models = [{ slug: "small", name: "Small", isCustom: false, capabilities: { optionProfileId: "p" } }];
  const providers = [provider({ models })];
  chunk(id, { version: 1, type: "providerStatuses", payload: { providers } });
  assert.deepEqual(await result, catalog({ providers, modelCapabilityProfiles: profiles }));
});
