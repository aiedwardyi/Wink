import test from "node:test";
import assert from "node:assert/strict";
import { catalog, selectModel, toT3Selection } from "./models.mjs";

function control(id, levels) {
  return { id, type: "select", label: "Reasoning", options: levels.map(id => ({ id, label: id })) };
}

function model(slug, ...optionDescriptors) {
  return { slug, name: "Model " + slug, isCustom: false, capabilities: { optionDescriptors } };
}

function provider(models, patch = {}) {
  return {
    instanceId: "codex-lab", driver: "codex", displayName: "Lab",
    enabled: true, installed: true, status: "ready", auth: { status: "authenticated" },
    version: null, checkedAt: new Date().toISOString(), models, slashCommands: [], skills: [], ...patch,
  };
}

test("a Codex effort-only change uses the selected instance and model's own descriptor", () => {
  const instances = catalog({ providers: [provider([
    model("small", control("reasoningEffort", ["low"])),
    { ...model("large", control("reasoningEffort", ["high", "low"]), control("serviceTier", ["max"])),
      isDefault: true },
  ])] });
  const [row] = instances;
  assert.equal(row.driverKind, "codex");
  assert.equal(row.models.default, "large");
  assert.deepEqual(row.capabilities.effortLevels, ["low", "high"]);
  assert.deepEqual(row.models.options[0].effortLevels, ["low"]);
  const target = { instanceId: "codex-lab", model: "large" };
  for (const effort of ["low", "high"]) {
    const pick = selectModel(instances, { ...target, effort });
    assert.deepEqual(pick, { ...target, effort });
    assert.deepEqual(toT3Selection(pick), { ...target, options: [{ id: "reasoningEffort", value: effort }] });
  }
  assert.deepEqual(toT3Selection(selectModel(instances, target)), target);
  assert.throws(() => selectModel(instances, { ...target, effort: "max" }));
  assert.throws(() => selectModel(instances, { ...target, model: "small", effort: "high" }));
});

test("instances with the same driver and slug keep distinct choices and send identities", () => {
  const first = provider([model("shared", control("reasoningEffort", ["medium"]))]);
  const second = provider([model("shared", control("reasoningEffort", ["high"]))], { instanceId: "second" });
  const instances = catalog([first, second]);
  const input = { instanceId: "second", model: "shared", effort: "high" };
  assert.equal(instances.length, 2);
  assert.deepEqual(toT3Selection(selectModel(instances, { ...input, mode: "pinned" })), {
    instanceId: "second", model: "shared", options: [{ id: "reasoningEffort", value: "high" }],
  });
  assert.throws(() => selectModel(instances, { ...input, instanceId: first.instanceId }));
  assert.throws(() => selectModel(instances, { ...input, instanceId: first.driver }));
  assert.throws(() => selectModel(instances, { ...input, model: "Shared" }));
});

test("only the provider's selectable Wink effort IDs reach the wire", () => {
  for (const [driver, id, levels, effort] of [
    ["claudeAgent", "effort", ["default", "high"], "high"],
    ["opencode", "variant", ["default", "xhigh"], "xhigh"],
    ["pi", "thinking", ["off", "minimal"], "minimal"],
    ["muse", "reasoningEffort", ["ultra"], "ultra"],
    ["kiro", "reasoningEffort", ["low"], "low"],
  ]) {
    const source = provider([model("vendor/one", control(id, levels))], { driver, instanceId: driver });
    const instances = catalog([source]);
    assert.deepEqual(instances[0].capabilities.effortLevels, [effort]);
    const input = { instanceId: driver, model: "vendor/one" };
    assert.deepEqual(toT3Selection(selectModel(instances, { ...input, effort })), {
      ...input, options: [{ id, value: effort }],
    });
    assert.deepEqual(toT3Selection(selectModel(instances, { ...input, effort: undefined })), input);
  }
});

test("ACP compact profiles preserve the agent's reasoning ID and omit mode and prompt-only values", () => {
  const source = provider([{ ...model("agent"), capabilities: { optionProfileId: "p" }, isCustom: true }], {
    instanceId: "local", driver: "acpRegistry", auth: { status: "unknown" },
  });
  const modelCapabilityProfiles = { p: [
    { ...control("budget", ["low", "high", "max"]), role: "reasoning", promptInjectedValues: ["max"] },
    { ...control("effort", ["medium"]), role: "mode" },
    { id: "thinking", type: "boolean", label: "Thinking" },
  ] };
  const instances = catalog({ providers: [source], modelCapabilityProfiles });
  const target = { instanceId: "local", model: "agent" };
  assert.deepEqual(instances[0].models.options[0], {
    id: "agent", label: "Model agent", custom: true, effortOptionId: "budget", effortLevels: ["low", "high"],
  });
  assert.deepEqual(toT3Selection(selectModel(instances, { ...target, effort: "high" })), {
    ...target, options: [{ id: "budget", value: "high" }],
  });
  for (const effort of ["max", "medium", "unknown", "", null, true]) {
    assert.throws(() => selectModel(instances, { ...target, effort }));
  }
  assert.throws(() => catalog([source]), /profile/);
});

test("unavailable, retained and uninstalled catalogs cannot be selected", () => {
  for (const patch of [
    { enabled: false }, { installed: false }, { status: "disabled" }, { status: "error", modelsRetained: true },
    { status: "warning" }, { availability: "unavailable" }, { unavailableReason: "offline" },
    { auth: { status: "unauthenticated" } }, { supportedRuntimeModes: ["full-access"] },
    { models: [] }, { updateRequiredModels: [{ slug: "old", name: "Old", minVersion: "2" }] },
  ]) {
    const instances = catalog([provider([model("old")], patch)]);
    assert.deepEqual(instances, []);
    assert.throws(() => selectModel(instances, { instanceId: "codex-lab", model: "old" }));
  }
});

test("a backend warning exposes only confirmed available session models", () => {
  const source = provider([
    { ...model("down"), subProvider: "Offline", isDefault: true },
    { ...model("unknown"), subProvider: "Other" },
    { ...model("up", control("effort", ["auto", "low"])), subProvider: "Online" },
  ], {
    instanceId: "fx", driver: "fx", status: "warning", supportsTextGeneration: false,
    subProviders: [{ name: "Offline", unavailableReason: "offline" }, { name: "Online" }],
  });
  const instances = catalog([source]);
  assert.equal(instances[0].models.default, "up");
  assert.deepEqual(instances[0].models.options.map(item => item.id), ["up"]);
  assert.throws(() => selectModel(instances, { instanceId: "fx", model: "down" }));
  assert.deepEqual(toT3Selection(selectModel(instances, { instanceId: "fx", model: "up", effort: "low" })),
    { instanceId: "fx", model: "up", options: [{ id: "effort", value: "low" }] });
});

test("null, unrelated and ambiguous controls offer no effort", () => {
  const source = provider([
    { ...model("plain"), capabilities: null },
    model("tier", control("serviceTier", ["high"])),
    model("both", control("effort", ["high"]), control("reasoning", ["high"])),
  ]);
  const instances = catalog([source]);
  assert.equal(instances[0].capabilities.effortLevels, undefined);
  for (const item of source.models) {
    const target = { instanceId: source.instanceId, model: item.slug };
    assert.deepEqual(toT3Selection(selectModel(instances, target)), target);
    assert.throws(() => selectModel(instances, { ...target, effort: "high" }));
  }
});

test("rejects duplicate identities, malformed snapshots and unchecked option overrides", () => {
  const item = model("only", control("effort", ["low"]));
  const source = provider([item]);
  assert.throws(() => catalog([source, source]));
  assert.throws(() => catalog([provider([item, item])]));
  assert.throws(() => catalog([provider([model("one", control("effort", ["low", "low"]))])]));
  assert.throws(() => catalog([provider([item], { instanceId: "bad id" })]));
  assert.throws(() => catalog([provider(undefined)]));
  assert.throws(() => catalog({}));
  const instances = catalog([source]);
  const input = { instanceId: source.instanceId, model: "only" };
  for (const patch of [{ mode: "automatic" }, { options: [] }, { provider: "other" }, { reasoningEffort: "low" }]) {
    assert.throws(() => selectModel(instances, { ...input, ...patch }));
  }
  assert.throws(() => selectModel(structuredClone(instances), input));
  assert.throws(() => toT3Selection(input));
  const pick = selectModel(instances, { ...input, effort: "low" });
  assert.throws(() => { pick.effort = "high"; });
  assert.throws(() => toT3Selection({ ...pick }));
  assert.throws(() => instances[0].models.options[0].effortLevels.push("high"));
});

test("the public projection excludes unrelated config and stays independent of source mutation", () => {
  const item = model("first", control("reasoningEffort", ["high"]));
  const source = provider([item], {
    auth: { status: "authenticated", label: "private" }, message: "private", displayName: undefined,
  });
  const instances = catalog({ providers: [source], settings: { extra: "private" } });
  item.capabilities.optionDescriptors[0].options.push({ id: "low", label: "Low" });
  assert.equal(instances[0].displayName, "codex-lab");
  assert.equal(instances[0].snapshot.state, "available");
  assert.equal(instances[0].capabilities.queueing, true);
  assert.doesNotMatch(JSON.stringify(instances), /private/);
  assert.throws(() => selectModel(instances, { instanceId: source.instanceId, model: "first", effort: "low" }));
});

test("the native default prefers built-ins and never invents a missing slug", () => {
  const custom = { ...model("custom"), isCustom: true, isDefault: true };
  const source = provider([custom, model("standard")]);
  assert.equal(catalog([source])[0].models.default, "standard");
  assert.equal(catalog(provider([custom]))[0].models.default, "custom");
  assert.deepEqual(catalog(provider([])), []);
});

test("live routing validates each fresh choice and rejects a stale or altered native option", () => {
  const source = provider([model("one", control("reasoningEffort", ["low", "medium"]))]);
  let instances = catalog([source]);
  const select = input => toT3Selection(selectModel(instances, input));
  const target = { instanceId: source.instanceId, model: "one" };
  const command = { type: "thread.model-selection.set", commandId: "change", threadId: "native",
    modelSelection: select({ ...target, effort: "medium" }) };
  const check = ({ instanceId, model, options = [] }) => {
    const chosen = select({ instanceId, model, effort: options[0]?.value });
    assert.deepEqual(options, chosen.options ?? []);
    return chosen;
  };
  assert.deepEqual(check(command.modelSelection), command.modelSelection);
  assert.throws(() => check({ ...target, options: [{ id: "serviceTier", value: "medium" }] }));
  assert.throws(() => check({ ...target, options: [{ id: "reasoningEffort", value: "low" }, { id: "mode", value: "high" }] }));
  instances = catalog([provider([model("one", control("reasoningEffort", ["low"]))])]);
  assert.throws(() => check(command.modelSelection), /effort/);
  assert.deepEqual(select({ ...target, effort: "low" }).options, [{ id: "reasoningEffort", value: "low" }]);
});
