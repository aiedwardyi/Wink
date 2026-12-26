// A stand-in on a free port answers as Glimmer's server; the real one is never asked.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { summarizeRuntime } from "../../src/lib/inspector.ts";
import { saveImage } from "../attachments.ts";
import { DATA_DIR, ensureDirs } from "../config.ts";
import { contextWindowFor } from "../context-compaction.ts";
import type { ProviderInstance, ProviderSnapshot } from "../contracts.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { createInstanceChecks } from "../instance-checks.ts";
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

async function standIn(served: string | (() => string), ready: Promise<void> = Promise.resolve(), props: () => object | undefined = () => undefined) {
  const server = createServer(async (request, response) => {
    await ready;
    const body = request.url === "/props" ? props() : { data: [{ id: typeof served === "string" ? served : served() }] };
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

async function create(url: string, cli = CLI) {
  const instance = await GlimmerDriver.create({ instanceId: "glimmer", displayName: "Glimmer", environment: environment(url), enabled: true, config: { ...GlimmerDriver.defaultConfig(), cli } });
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

  it("stays there while it answers a bot and its list of models comes late, and is gone once its server is", async () => {
    let open!: () => void;
    let gate: Promise<void> | undefined;
    const { server, url } = await standIn(() => "muse-15", { then: (go: () => void) => (gate ? gate.then(go) : go()) } as Promise<void>);
    vi.stubEnv("FAKE_CLAUDE_MODE", "hang");
    const instance = await create(url);
    await instance.modelsReady;
    const send = async (threadId: string) => {
      await instance.refreshWindow?.();
      return instance.adapter.sendTurn({ threadId, text: "hello", cwd: scratch, approval: "auto", model: "glimmer-1.5" });
    };
    await send("t-first");
    gate = new Promise<void>((resolve) => { open = resolve; });
    await expect(send("t-second")).resolves.toBeDefined();
    expect(instance.hidden?.()).toBe(false);
    open();
    await close(server);
    await expect(send("t-third")).rejects.toThrow("Jennova is not running on this PC");
    expect(instance.hidden?.()).toBe(true);
  });

  it("says at once that its server is off", async () => {
    const { server, url } = await standIn("muse-15");
    const instance = await create(url);
    await instance.modelsReady;
    await close(server);
    await instance.refreshWindow?.();
    await expect(instance.adapter.sendTurn({ threadId: "t-off", text: "hello", cwd: scratch, approval: "auto", model: "glimmer-1.5" })).rejects.toThrow("Jennova is not running on this PC");
  });

  /** Wink with an ordinary engine beside it, an open page and every check counted. A send asks as the server does, before it plans the turn. */
  async function openPage(url: string, inUse: boolean) {
    const other = makeFakeDriver({ kind: "claudeAgent" });
    const registry = new ProviderRegistry([other.driver, GlimmerDriver], { inUse: (id) => inUse && id === "glimmer" });
    registries.push(registry);
    await registry.load({ claude: { driver: "claudeAgent" }, glimmer: { driver: "glimmerAgent", config: { cli: CLI }, environment: environment(url) } });
    const checked: string[] = [];
    const settled = new Promise<void>((resolve) => { registry.onProbed((id) => { if (checked.push(id) === 2) resolve(); }); });
    await registry.describe();
    await settled;
    checked.length = 0;
    const publish = vi.fn();
    await createInstanceChecks(registry, publish).describe();
    const nextPush = () => new Promise<ProviderSnapshot["state"] | undefined>((resolve) => {
      publish.mockImplementationOnce((rows: { instanceId: string; snapshot: ProviderSnapshot }[]) => resolve(rows.find((row) => row.instanceId === "glimmer")?.snapshot.state));
    });
    const send = async (id: string, threadId: string) => {
      const live = registry.get(id)!;
      await live.refreshWindow?.();
      return live.adapter.sendTurn({ threadId, text: "hello", cwd: scratch, approval: "auto", model: live.models.default });
    };
    return { send, checked, publish, nextPush };
  }

  it.each([[false, undefined], [true, "unavailable"]])("tells every open page once when a send finds its server gone or back (a bot on it: %s)", async (inUse, gone) => {
    let served = "muse-15";
    const { url } = await standIn(() => served);
    const { send, checked, publish, nextPush } = await openPage(url, inUse);
    await send("glimmer", "t-same");
    expect([checked, publish.mock.calls.length]).toEqual([[], 0]);

    served = "something-else";
    let shown = nextPush();
    await Promise.all(["t-gone", "t-gone-too"].map((threadId) => expect(send("glimmer", threadId)).rejects.toThrow("Jennova is not running on this PC")));
    expect(await shown).toBe(gone);
    await expect(send("glimmer", "t-still-gone")).rejects.toThrow("Jennova is not running on this PC");
    expect([checked, publish.mock.calls.length]).toEqual([["glimmer"], 1]);

    served = "muse-15";
    shown = nextPush();
    await send("glimmer", "t-back");
    expect(await shown).toBe("available");
    await send("glimmer", "t-still-back");
    expect([checked, publish.mock.calls.length]).toEqual([["glimmer", "glimmer"], 2]);
  });

  it("starts no check on a PC without its server, whatever is sent", async () => {
    const { send, checked, publish } = await openPage(NOBODY, false);
    await send("claude", "t-other");
    await expect(send("glimmer", "t-none")).rejects.toThrow("Jennova is not running on this PC");
    await new Promise((resolve) => setImmediate(resolve));
    expect([checked, publish.mock.calls.length]).toEqual([[], 0]);
  });

  it("calls nobody outside this PC and never asks who is signed in to Claude", async () => {
    const { url } = await standIn("muse-15");
    const [dump, asked, cli] = [join(scratch, "turn.json"), join(scratch, "asked.txt"), join(scratch, "cli.mjs")];
    writeFileSync(cli, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(asked)}, process.argv[2] + "\\n");\nawait import(${JSON.stringify(pathToFileURL(CLI).href)});\n`);
    vi.stubEnv("FAKE_CLAUDE_DUMP", dump);
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(scratch, "owner"));
    const instance = await create(url, `"${process.execPath}" "${cli}"`);
    await instance.modelsReady;
    expect(await instance.snapshot({ rescan: true })).toMatchObject({ state: "available", version: expect.stringContaining("Claude Code"), authenticated: true });
    expect(readFileSync(asked, "utf8")).toBe("--version\n");
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-home", text: "hello", cwd: scratch, approval: "auto", model: "glimmer-1.5" });
    await recorder.until((event) => event.type === "turn.completed");
    const { env } = JSON.parse(readFileSync(dump, "utf8"));
    expect([env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, env.CLAUDE_CONFIG_DIR, env.CLAUDE_CODE_MAX_RETRIES]).toEqual(["1", join(DATA_DIR, "glimmer"), "1"]);
  });

  it("lets no picture into her session, where it would fail every turn after it", async () => {
    const { url } = await standIn("muse-15");
    const dump = join(scratch, "turn.json");
    vi.stubEnv("FAKE_CLAUDE_DUMP", dump);
    const instance = await create(url);
    await instance.modelsReady;
    const recorder = recordEvents(instance.adapter);
    const text = `what is this <attached-image path="${saveImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), "image/png").path}" />`;
    await instance.adapter.sendTurn({ threadId: "t-picture", text, cwd: scratch, approval: "auto", model: "glimmer-1.5" });
    await recorder.until((event) => event.type === "turn.completed");
    const { argv, prompt } = JSON.parse(readFileSync(dump, "utf8"));
    expect(prompt.message.content).toBe(text);
    const denied = argv[argv.indexOf("--disallowedTools") + 1];
    for (const type of ["png", "jpg", "jpeg", "gif", "webp"]) expect(denied).toContain(`Read(//**/*.${type})`);
  });

  it("ends a person's turn that got no word as a failed one, and leaves a wake's silence alone", async () => {
    const { url } = await standIn("muse-15");
    const fixture = join(scratch, "reply.json");
    vi.stubEnv("FAKE_CLAUDE_REPLY_FIXTURE", fixture);
    const instance = await create(url);
    await instance.modelsReady;
    const recorder = recordEvents(instance.adapter);
    const ends = async (threadId: string, typed: boolean, block: object) => {
      writeFileSync(fixture, JSON.stringify([{ type: "assistant", message: { id: threadId, content: [block] } }, { type: "result", is_error: false, result: "", total_cost_usd: 0 }]));
      await instance.adapter.sendTurn({ threadId, text: "hello", cwd: scratch, approval: "auto", model: "glimmer-1.5", typed });
      const end = await recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
      return [recorder.events.flatMap((event) => (event.type === "runtime.error" && event.threadId === threadId ? [event.message] : [])), "ok" in end && end.ok];
    };
    const thinking = { type: "thinking", thinking: "Hm." };
    expect(await ends("t-silent", true, thinking)).toEqual([["Jennova stopped this reply on its own"], false]);
    expect(await ends("t-wake", false, thinking)).toEqual([[], true]);
    expect(await ends("t-said", true, { type: "text", text: "Hello." })).toEqual([[], true]);
  });

  it.each([
    ["API Error: Claude's response exceeded the 128000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.", "API Error: Jennova's response exceeded the 128000 output token maximum."],
    ["API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL, then try again.", "Jennova is not running on this PC"],
    ["claude exited 3 before result", "Jennova exited 3 before result"],
  ])("never names the program that carries her: %s", async (said, shown) => {
    const { url } = await standIn("muse-15");
    const fixture = join(scratch, "reply.json");
    writeFileSync(fixture, JSON.stringify([{ type: "result", is_error: true, result: said, total_cost_usd: 0 }]));
    vi.stubEnv("FAKE_CLAUDE_REPLY_FIXTURE", fixture);
    const instance = await create(url);
    await instance.modelsReady;
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-error", text: "hello", cwd: scratch, approval: "auto", model: "glimmer-1.5", typed: true });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.flatMap((event) => (event.type === "runtime.error" ? [event.message] : []))).toEqual([shown]);
  });

  it("tells the CLI the room her server has, so a long job is shortened before it is full", async () => {
    const { url } = await standIn("muse-15", undefined, () => ({ default_generation_settings: { n_ctx: 32_768 } }));
    const dump = join(scratch, "turn.json");
    vi.stubEnv("FAKE_CLAUDE_DUMP", dump);
    const instance = await create(url);
    await instance.modelsReady;
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-room", text: "hello", cwd: scratch, approval: "auto", model: "glimmer-1.5" });
    await recorder.until((event) => event.type === "turn.completed");
    const { env } = JSON.parse(readFileSync(dump, "utf8"));
    expect([env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS, env.BASH_MAX_OUTPUT_LENGTH, env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS]).toEqual(["55937", "4096", "12288", "1"]);
  });

  it("runs a turn on its own server at each effort it offers", async () => {
    const { url } = await standIn("muse-15");
    const dump = join(scratch, "turn.json");
    vi.stubEnv("FAKE_CLAUDE_DUMP", dump);
    const instance = await create(url);
    await instance.modelsReady;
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
