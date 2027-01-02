import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import { NeedsTurn, type ProviderInstance } from "../contracts.ts";
import * as procs from "../procs.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { awaitDyingAppServers } from "./codex-catalog.ts";
import { MspMuseAgentDriver } from "./msp/muse.ts";
import { warmPool } from "./warm-pool.ts";

vi.mock("./warm-pool.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./warm-pool.ts")>();
  return { ...actual, warmPool: actual.createWarmPool({ totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3, cpus: () => 16 }) };
});

const fake = (name: string) => {
  const path = fileURLToPath(new URL(`../testing/${name}.ts`, import.meta.url));
  chmodSync(path, 0o755);
  return path;
};
const system = "You are Juno. Never use a tool.";
let instance: ProviderInstance;
let scratch: string | undefined;
const closing: Array<Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await instance?.dispose();
  // Windows keeps a working folder until its process is gone
  await Promise.all(closing.splice(0));
  if (scratch) {
    await awaitDyingAppServers(undefined, scratch);
    await removeTempDir(scratch);
  }
  scratch = undefined;
});

const base = { instanceId: "quick", displayName: "Quick", enabled: true };
const engines = {
  claude: {
    quick: { model: "claude-opus-5-6", effort: "low" },
    create: () => ClaudeDriver.create({ ...base, environment: {}, config: { cli: fake("fake-claude-cli"), permissionMode: "acceptEdits" } }),
    closed: (args: string[]) => {
      expect(args[args.indexOf("--tools") + 1]).toBe("");
      expect(args).toEqual(expect.arrayContaining(["--safe-mode", "--strict-mcp-config"]));
    },
    wantsTool: undefined,
  },
  codex: {
    quick: { model: "gpt-6-luna", effort: "none" },
    create: async () => {
      scratch = mkdtempSync(join(tmpdir(), "quick-codex-"));
      writeFileSync(join(scratch, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-luna" }] }));
      return CodexDriver.create({ ...base, environment: { CODEX_HOME: scratch }, config: { cli: fake("fake-codex-app-server"), fullAuto: true } });
    },
    closed: (args: string[]) => expect(args).toEqual(expect.arrayContaining(['web_search="disabled"', "features.shell_tool=false", "features.apply_patch_freeform=false", "features.view_image=false", "features.apps=false"])),
    wantsTool: () => vi.stubEnv("FAKE_CODEX_MODE", "approval"),
  },
  gemini: {
    quick: {},
    create: () => {
      vi.stubEnv("FAKE_AGY_REPLAY", JSON.stringify([{ event: "result", result: { status: "SUCCESS", response: "done" } }]));
      return AntigravityDriver.create({ ...base, environment: {}, config: { cli: fake("fake-agy-cli"), fullAuto: true } });
    },
    closed: (args: string[]) => {
      expect(args[args.indexOf("--mode") + 1]).toBe("plan");
      expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toMatchObject({ allowNonWorkspaceAccess: false, permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"] } });
      expect(args).not.toContain("--dangerously-skip-permissions");
    },
    wantsTool: () => vi.stubEnv("FAKE_AGY_REPLAY", JSON.stringify([
      { event: "step_update", step_update: { state: "ACTIVE", step_type: "tool", tool_name: "read_file" } },
      { event: "result", result: { status: "SUCCESS", response: "done" } },
    ])),
  },
  muse: {
    quick: { effort: "minimal" },
    create: () => {
      vi.stubEnv("META_API_KEY", "made-up");
      return MspMuseAgentDriver.create({ ...base, environment: {}, config: { cli: fake("fake-msp-cli"), fullAuto: true } });
    },
    closed: (args: string[]) => {
      expect(args).toEqual(expect.arrayContaining(["--disable-write", "--disable-shell", "--disable-request-user-input"]));
      expect(args[args.indexOf("--preset") + 1]).toBe("empty");
      expect(args).not.toContain("--trust-workspace");
    },
    wantsTool: () => vi.stubEnv("FAKE_MSP_ITEMS", JSON.stringify([{ method: "item/started", params: { item: { itemId: "t1", kind: "toolCall" } } }])),
  },
};

const spawned = () => {
  const start = procs.spawnCli;
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(((...args: Parameters<typeof start>) => {
    const child = start(...args);
    closing.push(once(child, "close"));
    return child;
  }) as typeof start);
  return () => spawn.mock.calls.map(([, args]) => args).filter((args) => !args.includes("--version") && !["auth", "login", "models", "acp"].includes(args[0]!));
};

for (const [name, { quick, create, closed, wantsTool }] of Object.entries(engines)) {
  it(`gives ${name} no tools, cold and from a process already waiting`, async () => {
    ensureDirs();
    instance = await create();
    const starts = spawned();
    const ask = () => instance.generateText!("Train or bus?", { ephemeral: true, lean: true, system, quick });
    expect(await ask()).toBeTruthy();
    expect(starts()).toHaveLength(1);
    instance.keepText!({ system, quick });
    await vi.waitFor(() => expect(starts()).toHaveLength(2));
    expect(await ask()).toBeTruthy();
    // the waiting process answered: no third start
    expect(starts()).toHaveLength(2);
    for (const args of starts()) closed(args);
  });

  if (wantsTool) it(`hands the question to a normal turn when ${name} reaches for a tool`, async () => {
    ensureDirs();
    instance = await create();
    spawned();
    wantsTool();
    await expect(instance.generateText!("Train or bus?", { ephemeral: true, lean: true, system, quick })).rejects.toBeInstanceOf(NeedsTurn);
  });
}

it("leaves the answer to the normal turn while codex has no list of models", async () => {
  ensureDirs();
  instance = await engines.codex.create();
  rmSync(join(scratch!, "models_cache.json"));
  const starts = spawned();
  await expect(instance.generateText!("Train or bus?", { ephemeral: true, lean: true, system, quick: engines.codex.quick })).rejects.toBeInstanceOf(NeedsTurn);
  expect(starts()).toHaveLength(0);
});

it("sends muse nothing for a call that was stopped before it began", async () => {
  ensureDirs();
  scratch = mkdtempSync(join(tmpdir(), "quick-muse-"));
  const frames = join(scratch, "rpc.json");
  vi.stubEnv("FAKE_MSP_RPC_DUMP", frames);
  instance = await engines.muse.create();
  const starts = spawned();
  const { quick } = engines.muse;
  instance.keepText!({ system, quick });
  await vi.waitFor(() => expect(readFileSync(frames, "utf8")).toContain("session/start"), { timeout: 10_000 });
  await expect(instance.generateText!("Train or bus?", { ephemeral: true, lean: true, system, quick, signal: AbortSignal.abort() })).rejects.toThrow("aborted");
  expect(starts()).toHaveLength(1);
  await Promise.all(closing);
  expect(readFileSync(frames, "utf8")).not.toContain("turn/start");
});

it("sends muse nothing for a call that is stopped while its session opens", async () => {
  ensureDirs();
  scratch = mkdtempSync(join(tmpdir(), "quick-muse-"));
  const frames = join(scratch, "rpc.json");
  vi.stubEnv("FAKE_MSP_RPC_DUMP", frames);
  instance = await engines.muse.create();
  spawned();
  const kill = procs.killCliTree;
  let late!: Parameters<typeof kill>;
  // a kill can take a moment, and the program goes on until then
  vi.spyOn(procs, "killCliTree").mockImplementation((...args) => { late = args; });
  const call = new AbortController();
  const answer = instance.generateText!("Train or bus?", { ephemeral: true, lean: true, system, quick: engines.muse.quick, signal: call.signal });
  answer.catch(() => {});
  await vi.waitFor(() => expect(closing).not.toHaveLength(0));
  call.abort();
  await expect(answer).rejects.toThrow("aborted");
  await vi.waitFor(() => expect(readFileSync(frames, "utf8")).toContain("session/start"), { timeout: 10_000 });
  await expect(vi.waitFor(() => expect(readFileSync(frames, "utf8")).toContain("turn/start"))).rejects.toThrow();
  kill(...late);
});

it("keeps no codex process from before the sign-in changed", async () => {
  ensureDirs();
  instance = await engines.codex.create();
  const starts = spawned();
  instance.keepText!({ system, quick: engines.codex.quick });
  // signed out and in again before the process starts
  warmPool.barrier({ instanceId: "quick" }, "signed out")();
  await expect(vi.waitFor(() => expect(starts()).toHaveLength(1))).rejects.toThrow();
});

it("names the model codex switched to on its own", async () => {
  ensureDirs();
  instance = await engines.codex.create();
  const frames = join(scratch!, "frames.json");
  writeFileSync(frames, JSON.stringify([{ method: "model/rerouted", params: { toModel: "gpt-other" } }]));
  vi.stubEnv("FAKE_CODEX_TOOL_FIXTURE", frames);
  spawned();
  const onModel = vi.fn();
  await instance.generateText!("Train or bus?", { ephemeral: true, lean: true, system, quick: engines.codex.quick, onModel });
  expect(onModel).toHaveBeenCalledExactlyOnceWith("gpt-other");
});

it("never asks again without the flags when an older claude refuses one", async () => {
  ensureDirs();
  instance = await engines.claude.create();
  vi.stubEnv("FAKE_CLAUDE_REJECT_FLAG", "--safe-mode");
  const starts = spawned();
  const ask = () => instance.generateText!("Train or bus?", { ephemeral: true, lean: true, system, quick: engines.claude.quick });
  await expect(ask()).rejects.toBeInstanceOf(NeedsTurn);
  await expect(ask()).rejects.toBeInstanceOf(NeedsTurn);
  instance.keepText!({ system, quick: engines.claude.quick });
  expect(starts()).toHaveLength(1);
});
