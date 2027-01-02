import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { GrokAgentDriver, grokSupport, STATIC_GROK_MODELS } from "./grok.ts";
import { callTool } from "../terminal-proxy.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { ProviderRegistry } from "../../harness/registry.ts";
import { createInstanceChecks } from "../../instance-checks.ts";
import * as procs from "../../procs.ts";
import { makeFakeDriver } from "../../testing/fake-driver.ts";

const instances: ProviderInstance[] = [];
const homes: string[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const list = (...ids: string[]) => ["Available models:", "  * grok-4.7 (default)", ...ids.map(id => "  - " + id)].join("\n");

function fixture(stdout: string) {
  const home = mkdtempSync(join(tmpdir(), "grok-models-"));
  homes.push(home);
  const cli = join(home, "grok.cjs");
  const output = join(home, "models");
  writeFileSync(join(home, "auth.json"), JSON.stringify({ test: { key: "fixture" } }));
  writeFileSync(output, stdout);
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); }
if (process.argv[2] !== "models" || process.env.XAI_API_KEY) process.exit(1);
const text = fs.readFileSync(path.join(process.env.GROK_HOME, "models"), "utf8");
if (text === "hang") process.stdin.resume();
else console.log(text);
`);
  chmodSync(cli, 0o755);
  return { home, cli, output };
}

async function login(stdout: string) {
  const { home, cli, output } = fixture(stdout);
  const instance = await GrokAgentDriver.create({
    instanceId: home, displayName: "Grok", enabled: true,
    environment: { GROK_HOME: home, XAI_API_KEY: "ignored" }, config: { cli, fullAuto: false },
  });
  instances.push(instance);
  return { instance, output };
}

it.each([
  [list("grok-5-beta"), "grok-5-beta"],
  [list("grok-5"), "grok-5"],
  [list("grok-5-beta", "grok-5", "grok-5"), "grok-5"],
  [list("grok-4.6", "grok-4.5"), undefined],
  ["error: grok-5\n - grok-5-beta", undefined],
  ["You are not logged in.\n" + list("grok-5"), undefined],
  ["hang", undefined],
])("uses only this login's listed id in %s", async (stdout, id) => {
  const { instance } = await login(stdout);
  expect(instance.models).toEqual(STATIC_GROK_MODELS);
  // Startup and first sends both await modelsReady.
  expect(instance.modelsReady).toBeUndefined();
  await instance.refreshModels!();
  expect(instance.models.default).toBe("grok-4.7");
  expect(instance.textModel).toBe("grok-4.7");
  expect(instance.models.options).toEqual([...STATIC_GROK_MODELS.options, ...(id ? [{ id, label: "Grok 5", contextWindow: 576_000 }] : [])]);
});

it("refreshes access independently for two logins sharing the same engine", async () => {
  const a = await login(list("grok-5-beta"));
  const b = await login(list());
  await Promise.all([a.instance.refreshModels!(), b.instance.refreshModels!()]);
  expect(a.instance.models.options.at(-1)?.id).toBe("grok-5-beta");
  expect(b.instance.models).toEqual(STATIC_GROK_MODELS);
  writeFileSync(a.output, list());
  writeFileSync(b.output, list("grok-5"));
  await Promise.all([a.instance.refreshModels!(), b.instance.refreshModels!()]);
  expect(a.instance.models).toEqual(STATIC_GROK_MODELS);
  expect(b.instance.models.options.at(-1)?.id).toBe("grok-5");
});

it("keeps the listed id through a failed lookup but removes it on a real list", async () => {
  const { instance, output } = await login(list("grok-5-beta"));
  await instance.refreshModels!();
  for (const text of ["", "Updating...", "Available models:\n", "hang"]) {
    writeFileSync(output, text);
    await instance.refreshModels!();
    expect(instance.models.options.at(-1)?.id).toBe("grok-5-beta");
  }
  writeFileSync(output, list());
  await instance.refreshModels!();
  expect(instance.models).toEqual(STATIC_GROK_MODELS);
});

it("restores only the same login's Grok 5 on an offline restart", async () => {
  const { home, cli, output } = fixture(list("grok-5"));
  const config = { grok: { driver: "grokAgent", config: { cli }, environment: { GROK_HOME: home } } };
  const load = async () => {
    const registry = new ProviderRegistry([GrokAgentDriver], { cacheDir: home });
    await registry.load(config);
    return registry;
  };
  const first = await load();
  await first.get("grok")!.refreshModels!();
  await first.describeCached();
  await first.disposeAll();
  writeFileSync(output, "offline");
  const next = await load();
  expect(next.get("grok")!.models.options.at(-1)?.id).toBe("grok-5");
  await next.disposeAll();
  writeFileSync(join(home, "auth.json"), JSON.stringify({ test: { key: "another" } }));
  const other = await load();
  expect(other.get("grok")!.models).toEqual(STATIC_GROK_MODELS);
  await other.disposeAll();
});

it("drops the live id after sign-out or a missing program, keeping local models", async () => {
  const { instance, output } = await login(list("grok-5"));
  await instance.refreshModels!();
  expect(instance.models.options.at(-1)?.id).toBe("grok-5");
  const home = instance.instanceId;
  writeFileSync(join(home, "config.toml"), '[model.local]\nname = "Local"\n');
  rmSync(join(home, "auth.json"));
  await instance.refreshModels!();
  expect(instance.models.options.map(option => option.id)).toEqual(["grok-4.7", "local"]);
  writeFileSync(output, list("grok-5-beta"));
  writeFileSync(join(home, "auth.json"), JSON.stringify({ test: { key: "fixture" } }));
  rmSync(join(home, "grok.cjs"));
  await instance.refreshModels!();
  expect(instance.models.options.map(option => option.id)).toEqual(["grok-4.7", "local"]);
});

it("marks an open picker's list changed when a login gains or loses access", async () => {
  const { driver } = makeFakeDriver({ kind: "grokAgent" });
  const registry = new ProviderRegistry([driver]);
  await registry.load({ grok: { driver: "grokAgent" } });
  const instance = registry.get("grok")!;
  instances.push(instance);
  const before = registry.standing("grok");
  Object.assign(instance, { models: { ...STATIC_GROK_MODELS, options: [...STATIC_GROK_MODELS.options, { id: "grok-5", label: "Grok 5" }] } });
  expect(registry.standing("grok")).not.toBe(before);
  Object.assign(instance, { models: STATIC_GROK_MODELS });
  expect(registry.standing("grok")).not.toContain("grok-5");
});

it("announces a new model without a rescan or a send", async () => {
  const { instance } = await login(list("grok-5-beta"));
  expect(instance.onServerChanged).toBeDefined();
  await new Promise<void>(resolve => instance.onServerChanged!(resolve));
  expect(instance.models.options.at(-1)?.id).toBe("grok-5-beta");
});

it("answers refresh before discovery and pushes each change to the open picker", async () => {
  const { home, cli } = fixture(list());
  const registry = new ProviderRegistry([GrokAgentDriver]);
  const pushed = vi.fn();
  const checks = createInstanceChecks(registry, pushed);
  let answer!: Parameters<typeof procs.execCli>[3];
  const exec = vi.spyOn(procs, "execCli").mockImplementation((_, args, _opts, done) => {
    if (args[0] === "models") answer = done;
    else done(null, "1.0.0");
  });
  try {
    await registry.load({ grok: { driver: "grokAgent", config: { cli }, environment: { GROK_HOME: home } } });
    await registry.describeCached();
    await checks.describe();
    for (const [before, after] of [["grok-4.7", "grok-5"], ["grok-5", "grok-4.7"]]) {
      const shown = vi.fn();
      void registry.describe({ refresh: true }).then(shown);
      await vi.waitFor(() => expect(shown).toHaveBeenCalled());
      expect(shown.mock.lastCall![0][0].models.options.at(-1).id).toBe(before);
      answer(null, after === "grok-5" ? list(after) : list());
      await vi.waitFor(() => expect(pushed.mock.lastCall?.[0][0].models.options.at(-1).id).toBe(after));
    }
    const instance = registry.get("grok")!;
    const previous = answer;
    await registry.describe({ refresh: true });
    await vi.waitFor(() => expect(answer).not.toBe(previous));
    const stale = answer;
    const pending = instance.refreshModels!();
    const auth = join(home, "auth.json");
    rmSync(auth);
    expect((await instance.snapshot()).authenticated).toBe(false);
    writeFileSync(auth, JSON.stringify({ test: { key: "another" } }));
    expect((await instance.snapshot()).authenticated).toBe(true);
    await vi.waitFor(() => expect(answer).not.toBe(stale));
    answer(null, list("grok-5-beta"));
    await vi.waitFor(() => expect(pushed.mock.lastCall?.[0][0].models.options.at(-1).id).toBe("grok-5-beta"));
    stale(null, list("grok-5"));
    await pending;
    expect(instance.models.options.at(-1)?.id).toBe("grok-5-beta");
    rmSync(auth);
    await instance.snapshot();
    expect(instance.models).toEqual(STATIC_GROK_MODELS);
  } finally {
    exec.mockRestore();
    await registry.disposeAll();
  }
});

it.each(["max", "xhigh"])("uses %s when that is the CLI's highest effort", async top => {
  const model = "grok-5-beta";
  const values = ["low", "medium", "high", top].map(value => ({ value }));
  const sessionResult = { configOptions: [{ id: "model", currentValue: model }, { id: "reasoning_effort", options: values }] };
  const config = GrokAgentDriver.defaultConfig();
  const turn = { threadId: "t", text: "test", model, effort: "max" as const };
  expect(grokSupport.spawnArgs(config, turn)).toEqual(["agent", "-m", model, "stdio"]);
  const sent: unknown[] = [];
  await grokSupport.configureSession!({ sessionResult, config, sessionId: "s", turn, request: async (_, params) => {
    sent.push(params);
    return { configOptions: [{ id: "reasoning_effort", currentValue: top }] };
  } });
  expect(sent).toEqual([{ sessionId: "s", configId: "reasoning_effort", value: top }]);
});

it("uses only the levels and context that this session reports", () => {
  const state = { availableModels: [{ modelId: "grok-5", _meta: {
    totalContextTokens: 500_000, reasoningEfforts: ["medium", "high"].map(value => ({ value })),
  } }] };
  const models = grokSupport.sessionModels!(STATIC_GROK_MODELS, state);
  expect(models.options.at(-1)).toEqual({ id: "grok-5", label: "Grok 5", contextWindow: 500_000, effortLevels: ["medium", "high"] });
});

it("gives a helper a launch line only for the routed login's id", async () => {
  const book = async (grok5?: string) => {
    const result = await callTool("terminal_playbook", async () => Response.json({ text: "## Cards", grok5 }),
      { harness: "http://127.0.0.1:2", commsToken: "test", botId: "bot" }, {});
    return result.content[0].text;
  };
  expect(await book("grok-5-beta")).toContain("grok -m grok-5-beta --effort high");
  expect(await book("grok-5")).toContain("Grok 5 = grok-5");
  expect(await book()).not.toContain("Grok 5");
  expect(await book("grok-5; bad")).not.toContain("Grok 5");
});
