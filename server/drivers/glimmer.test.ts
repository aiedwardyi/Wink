// A stand-in on a free port answers as Glimmer's server; the real one is never asked.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { summarizeRuntime } from "../../src/lib/inspector.ts";
import { ensureDirs } from "../config.ts";
import { contextWindowFor } from "../context-compaction.ts";
import type { ProviderInstance } from "../contracts.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { GlimmerDriver } from "./glimmer.ts";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const NOBODY = "http://127.0.0.1:9/v1";

let scratch: string;
const servers: Server[] = [];
const instances: ProviderInstance[] = [];
const registries: ProviderRegistry[] = [];

const close = (server: Server) => new Promise<void>((resolve) => {
  server.closeAllConnections();
  server.close(() => resolve());
});

async function standIn(served: string, ready: Promise<void> = Promise.resolve(), props: () => object | undefined = () => undefined) {
  const server = createServer(async (request, response) => {
    await ready;
    const body = request.url === "/props" ? props() : { data: [{ id: served }] };
    response.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(body ?? {}));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the stand-in has no port");
  return { server, url: `http://127.0.0.1:${address.port}/v1` };
}

const environment = (url: string) => ({ GLIMMER_BASE_URL: url, OPENMAUSBOT_PROBE_LOCAL_INJECT: "1" });

async function create(url: string) {
  const instance = await GlimmerDriver.create({ instanceId: "glimmer", displayName: "Glimmer", environment: environment(url), enabled: true, config: { ...GlimmerDriver.defaultConfig(), cli: CLI } });
  instances.push(instance);
  return instance;
}

beforeEach(() => {
  ensureDirs();
  scratch = mkdtempSync(join(tmpdir(), "omb-glimmer-"));
});
afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  for (const registry of registries.splice(0)) await registry.disposeAll();
  await Promise.all(servers.splice(0).map(close));
  vi.unstubAllEnvs();
  await removeTempDir(scratch);
});

describe("GlimmerDriver", () => {
  it("shows itself only while its own server answers", async () => {
    const { server, url } = await standIn("muse-15");
    const instance = await create(url);
    await instance.modelsReady;
    expect(instance.hidden?.()).toBe(false);
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
    expect(instance.adapter.capabilities.effortLevels).toEqual(["low", "medium", "high", "xhigh"]);
    await close(server);
    await instance.refreshModels?.();
    expect(instance.hidden?.()).toBe(true);
    expect((await instance.snapshot()).state).toBe("unavailable");
  });

  it("starts without waiting for its server", async () => {
    let answer!: () => void;
    const { url } = await standIn("muse-15", new Promise<void>((resolve) => { answer = resolve; }));
    const instance = await create(url);
    expect(instance.hidden?.()).toBe(true);
    answer();
    await instance.modelsReady;
    expect(instance.hidden?.()).toBe(false);
  });

  it.each([["no server", null], ["another model on its port", "qwen3:8b"]])("changes no row on a PC with %s", async (_, served) => {
    const url = served ? (await standIn(served)).url : NOBODY;
    const rows = async (fleet: object) => {
      const registry = new ProviderRegistry([makeFakeDriver({ kind: "claudeAgent" }).driver, GlimmerDriver]);
      registries.push(registry);
      await registry.load({ claude: { driver: "claudeAgent" }, ...fleet });
      return [await registry.describe(), registry.describeSaved(), await registry.describe({ refresh: true })];
    };
    expect(await rows({ glimmer: { driver: "glimmerAgent", config: { cli: CLI }, environment: environment(url) } })).toEqual(await rows({}));
  });

  it("holds what one answer on its server may hold, also when that grows while Wink runs", async () => {
    let props: object | undefined = { default_generation_settings: { n_ctx: 16_384 }, total_slots: 4 };
    const { url } = await standIn("muse-15", undefined, () => props);
    const instance = await create(url);
    await instance.modelsReady;
    const room = () => contextWindowFor(instance.models, "glimmer-1.5");
    expect(room()).toBe(16_384);
    props = { default_generation_settings: { n_ctx: 32_768 }, total_slots: 4 };
    await instance.refreshModels?.();
    expect(room()).toBe(32_768);
    props = undefined;
    await instance.refreshModels?.();
    expect(room()).toBe(16_384);
  });

  it("is Jennova wherever a person reads its name", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const shown = ["src", "server", "shared"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
      .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
      .flatMap((name) => readFileSync(join(root, dir, name), "utf8").match(/["'`>][^"'`<>\n]*\bGlimmer\b[^"'`<>\n]*["'`<]/g) ?? []))
      .filter((text) => !text.endsWith(', full-size Muse Glimmer 1.5"'));
    expect(shown, "write Jennova: only its ids and the model it is built on keep the old name").toEqual(['"Muse Glimmer 1.5"']);
  });

  it("says at once that its server is off", async () => {
    const { server, url } = await standIn("muse-15");
    const instance = await create(url);
    await instance.modelsReady;
    await close(server);
    await expect(instance.adapter.sendTurn({ threadId: "t-off", text: "hello", cwd: scratch, approval: "auto", model: "glimmer-1.5" })).rejects.toThrow("Jennova is not running on this PC");
  });

  it("runs a turn on its own server at each effort it offers", async () => {
    const { url } = await standIn("muse-15");
    const dump = join(scratch, "turn.json");
    vi.stubEnv("FAKE_CLAUDE_DUMP", dump);
    const instance = await create(url);
    const recorder = recordEvents(instance.adapter);
    for (const effort of instance.adapter.capabilities.effortLevels!) {
      const threadId = `t-${effort}`;
      await instance.adapter.sendTurn({ threadId, text: "hello", cwd: scratch, approval: "auto", model: "glimmer-1.5", effort });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
      expect(done).toMatchObject({ cost: 0, usage: { input: expect.any(Number), output: 5 } });
      expect(summarizeRuntime(done).summary).toContain("$0.0000");
      const { argv, env } = JSON.parse(readFileSync(dump, "utf8"));
      const after = (flag: string) => argv[argv.indexOf(flag) + 1];
      expect([after("--model"), after("--effort"), env.ANTHROPIC_BASE_URL]).toEqual(["muse-15", effort, url.replace("/v1", "")]);
      expect([after("--tools"), after("--setting-sources")]).toEqual(["Bash,Read,Edit,Write", ""]);
      expect(argv).toEqual(expect.arrayContaining(["--strict-mcp-config", "--no-chrome"]));
    }
    expect(new Set(recorder.events.map((event) => event.provider))).toEqual(new Set(["glimmerAgent"]));
  });
});
