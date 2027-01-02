import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

import { defaultModelSelection } from "../src/lib/default-engine.ts";
import type { ModelSelection } from "./contracts.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const server = fileURLToPath(new URL(".", import.meta.url));

function provider(home: string, name: "claude" | "codex", status: "held" | "slow" | "unknown" | "normal" = "unknown") {
  const cli = join(home, `${name}.mjs`);
  const marker = join(home, `${name}.signed`);
  const transport = new URL(name === "claude" ? "./testing/fake-claude-cli.ts" : "./testing/fake-codex-app-server.ts", import.meta.url);
  writeFileSync(cli, `import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
// A persistent fake CLI must not hold the bot workspace open during Windows teardown.
if (process.platform === "win32") process.chdir(tmpdir());
const args = process.argv.slice(2).join(" ");
const marker = ${JSON.stringify(marker)};
if (args === "login" || args === "auth login") {
  writeFileSync(marker, "");
  process.exit(0);
}
const signedIn = existsSync(marker);
const status = ${JSON.stringify(status)};
if (${name === "claude"}) {
  process.env.FAKE_CLAUDE_AUTH = signedIn ? "in" : status === "unknown" ? "malformed" : "out";
  process.env.FAKE_CLAUDE_MODE = "bench-quiet";
  process.env.FAKE_CLAUDE_DUMP = marker + ".turn";
  if (signedIn && args === "auth status --json" && !existsSync(marker + ".reading")) {
    writeFileSync(marker + ".reading", "");
    process.on("exit", () => writeFileSync(marker + ".answered", ""));
    if (status === "slow") await new Promise(resolve => setTimeout(resolve, 3400));
    if (status === "held") {
      const until = Date.now() + 7000;
      while (!existsSync(marker + ".release") && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
} else {
  if (!signedIn) process.env.FAKE_CODEX_MODE = "logged-out";
  process.env.FAKE_CODEX_DUMP = ${JSON.stringify(join(home, "codex-turn.json"))};
}
await import(${JSON.stringify(transport.href)});
`);
  return { driver: name === "claude" ? "claudeAgent" : "codex", config: { cli: `"${process.execPath}" "${cli}"` } };
}

interface BotReceipt { id: string; threadId: string; modelSelection: ModelSelection }
type InstanceInfo = NonNullable<Parameters<typeof defaultModelSelection>[0]>[number];

type LocalConfig = { providerId: string; configured: boolean; lan?: boolean; requiresAuth?: boolean };
type ClaudeRoute = "bare" | "mixed" | "loopback" | "loopback-mixed" | "loopback-only-url" | "loopback-other-model";
async function withFreshServer(scenario: "held" | "slow" | "routing" | "cancel" | "unknown" | ClaudeRoute | LocalConfig, run: (fixture: {
  request: <T>(path: string, method?: string, payload?: unknown) => Promise<T>;
  instances: () => Promise<InstanceInfo[]>;
  marker: string;
  home: string;
}) => Promise<void>) {
  const port = await freePortBlock([0, 1]);
  const home = createFixtureHome("install-first-run-");
  const base = `http://127.0.0.1:${port}`;
  const marker = join(home, "claude.signed");
  const local = typeof scenario === "object";
  const loopback = scenario === "loopback" || scenario === "loopback-mixed" || scenario === "loopback-only-url" || scenario === "loopback-other-model";
  const environment = loopback ? {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9188",
    ANTHROPIC_MODEL: scenario === "loopback-only-url" ? undefined : scenario === "loopback-other-model" ? "llama" : "qwen",
  } : undefined;
  const bare = scenario === "bare" || scenario === "mixed" || loopback;
  const instances = bare ? {
    chosen: { ...provider(home, "claude", "normal"), environment },
    ...(scenario === "mixed" || scenario === "loopback-mixed" || scenario === "loopback-other-model" ? { other: provider(home, "codex") } : {}),
  }
    : local && scenario.lan ? { chosen: provider(home, "codex") }
    : scenario === "routing" || local
    ? { first: provider(home, "claude", local ? "normal" : "unknown"), chosen: provider(home, "codex") }
    : scenario === "cancel" ? { chosen: provider(home, "claude", "held"), other: provider(home, "codex") }
    : { chosen: provider(home, "claude", scenario) };
  if (bare) {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(environment?.ANTHROPIC_MODEL === "qwen" ? {} : { customModels: ["qwen"] }));
  }
  if (local) {
    mkdirSync(join(home, ".codex"), { recursive: true });
    const id = scenario.providerId;
    const host = scenario.lan ? "192.168.1.24" : "127.0.0.1";
    const table = scenario.configured ? `[model_providers.${id}]\nname = "Local Llama"\nbase_url = "http://${host}:9188/v1"` : "";
    const auth = scenario.requiresAuth === undefined ? "" : `\nrequires_openai_auth = ${scenario.requiresAuth}`;
    writeFileSync(join(home, ".codex", "config.toml"), `model_provider = "${id}"\nmodel = "qwen"\n${table}${auth}`);
  }
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances }));
  const offline = join(home, "offline.cjs");
  writeFileSync(offline, `
process.on("message", message => { if (message === "fixture-stop") process.emit("SIGTERM"); });
const network = fetch;
globalThis.fetch = (url, ...args) => {
  if (${bare}) {
    if (${loopback && scenario !== "loopback-other-model"}) throw new Error("No built-in hosts");
    if (require("node:fs").existsSync(${JSON.stringify(marker + ".offline")})) throw new Error("Ollama offline");
    if (String(url) === "http://127.0.0.1:11434/v1/models") return Response.json({ data: [{ id: "qwen" }] });
    if (String(url) === "http://127.0.0.1:11434/api/ps") return Response.json({ models: [{ name: "qwen" }] });
    throw new Error("Offline fixture");
  }
  if (String(url) === "http://127.0.0.1:9188/v1/models" || String(url) === "http://192.168.1.24:9188/v1/models") {
    return Response.json({ data: [{ id: "qwen" }] });
  }
  if (new URL(url?.url ?? url).hostname !== "127.0.0.1") throw new Error("Offline fixture");
  return network(url, ...args);
};`);
  const child = spawnHarness(process.execPath, ["--require", offline, join(server, "index.ts")], {
    cwd: join(server, ".."),
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      ...(bare ? { OPENMAUSBOT_PROBE_LOCAL_INJECT: "1" } : {}),
      OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), ORBIT_REMOTE_AUTO: "0",
      OMB_BOX_API: "http://127.0.0.1:1", OMB_COMPOSIO_API: "http://127.0.0.1:1/api/v3.1",
    },
  });
  child.stdout?.resume();
  async function request<T>(path: string, method = "GET", payload?: unknown): Promise<T> {
    const response = await harnessFetch(`${base}/api/${path}`, {
      method, ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
    });
    const body = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${body.error ?? ""}`);
    return body;
  }
  try {
    await vi.waitFor(async () => expect((await harnessFetch(`${base}/api/health`)).ok).toBe(true), { timeout: 16000, interval: 100 });
    const before = await request<{ instances: InstanceInfo[] }>("instances?refresh=1");
    expect(before.instances.find((row) => row.instanceId === "chosen")?.snapshot.state).toBe("available");
    if (!bare && !local && scenario !== "unknown") await request("instances/chosen/sign-in", "POST", { device: false });
    await run({ request, marker, home, instances: async () => (await request<{ instances: InstanceInfo[] }>("instances")).instances });
  } finally {
    writeFileSync(marker + ".release", "");
    if (child.connected) child.send("fixture-stop", () => {});
    await waitForExit(child, { graceMs: 6000 });
    removeTestData(home);
  }
}

it("publishes a pending login until the post-login CLI check answers", { timeout: 45000 }, async () => {
  await withFreshServer("held", async ({ instances, marker }) => {
    await vi.waitFor(() => expect(existsSync(marker + ".reading")).toBe(true), { timeout: 12000, interval: 50 });
    const during = (await instances()).find((row) => row.instanceId === "chosen");
    expect(during).toMatchObject({ loginState: "pending", snapshot: { authenticated: false } });
    writeFileSync(marker + ".release", "");
    await vi.waitFor(async () => {
      expect((await instances()).find((row) => row.instanceId === "chosen"))
        .toMatchObject({ loginState: "complete", snapshot: { authenticated: true } });
    }, { timeout: 7000, interval: 50 });
  });
});

it("verifies Claude when its login check takes longer than a list check", { timeout: 45000 }, async () => {
  await withFreshServer("slow", async ({ instances }) => {
    await vi.waitFor(async () => {
      expect((await instances()).find((row) => row.instanceId === "chosen"))
        .toMatchObject({ loginState: "complete", snapshot: { authenticated: true } });
    }, { timeout: 10000, interval: 100 });
  });
});

it("ignores a verification answer after the user cancels the sign-in", { timeout: 45000 }, async () => {
  await withFreshServer("cancel", async ({ request, instances, marker }) => {
    await vi.waitFor(() => expect(existsSync(marker + ".reading")).toBe(true), { timeout: 12000, interval: 50 });
    await request("instances/chosen/sign-in", "DELETE");
    writeFileSync(marker + ".release", "");
    await vi.waitFor(() => expect(existsSync(marker + ".answered")).toBe(true), { timeout: 7000, interval: 50 });
    expect((await instances()).find((row) => row.instanceId === "chosen"))
      .toMatchObject({ loginState: "cancelled", snapshot: { authenticated: false } });
  });
});

it("allows retry and another engine's login while a cancelled verification is still running", { timeout: 45000 }, async () => {
  await withFreshServer("cancel", async ({ request, instances, marker }) => {
    await vi.waitFor(() => expect(existsSync(marker + ".reading")).toBe(true), { timeout: 12000 });
    await request("instances/chosen/sign-in", "DELETE");
    await Promise.all(["chosen", "other"].map((id) => request(`instances/${id}/sign-in`, "POST", { device: false })));
    await vi.waitFor(async () => {
      const rows = await instances();
      expect(rows.find((row) => row.instanceId === "other")?.snapshot.authenticated).toBe(true);
    }, { timeout: 10000 });
    expect(existsSync(marker + ".answered")).toBe(false);
    expect((await instances()).find((row) => row.instanceId === "chosen")).toMatchObject({ loginState: "pending" });
    writeFileSync(marker + ".release", "");
    await vi.waitFor(async () => {
      expect((await instances()).find((row) => row.instanceId === "chosen"))
        .toMatchObject({ loginState: "complete", snapshot: { authenticated: true } });
    }, { timeout: 7000 });
  });
});

it.each([
  { providerId: "ollama", configured: false, second: false },
  { providerId: "llamacpp", configured: true, second: false },
  { providerId: "ollama", configured: true, second: true },
])("keeps automatic local Codex at creation and on the first question ($providerId, second bot $second)", { timeout: 45000 }, async (scenario) => {
  await withFreshServer(scenario, async ({ request, instances, home }) => {
    const { providerId, second } = scenario;
    const saved = { mode: "automatic", instanceId: "chosen", model: `${providerId}::qwen` };
    expect((await instances()).find((row) => row.instanceId === "chosen"))
      .toMatchObject({ models: { default: saved.model }, snapshot: { authenticated: false } });
    if (second) await request("bots", "POST", { name: "First", modelSelection: { ...saved, mode: "pinned" } });
    const modelSelection = second ? defaultModelSelection(await instances()) ?? undefined : saved;
    const { bot } = await request<{ bot: BotReceipt }>("bots", "POST", { name: "Local", modelSelection });
    expect.soft(bot.modelSelection).toMatchObject(saved);
    if (!second) {
      // Also exercise a selection saved by an earlier build.
      await request(`bots/${bot.id}`, "PATCH", { modelSelection: saved });
      await request("instances/first/sign-in", "POST", { device: false });
      await vi.waitFor(async () => {
        expect((await instances()).find((row) => row.instanceId === "first")?.snapshot.authenticated).toBe(true);
      }, { timeout: 10000 });
    }
    await request(`bots/${bot.id}/messages`, "POST", { text: "local question", threadId: bot.threadId, actedAt: Date.now() });
    const reply = await vi.waitFor(async () => {
      const { messages } = await request<{ messages: Array<{ role: string; text?: string }> }>(`threads/${bot.threadId}/messages`);
      const answer = messages.find((message) => message.role === "bot" && message.text?.includes("fake"));
      expect(answer).toBeDefined();
      return answer;
    }, { timeout: 16000, interval: 100 });
    expect(reply?.text).toBe("done from fake codex");
    const { bots } = await request<{ bots: BotReceipt[] }>("bots?messages=0");
    expect(bots.find((row) => row.id === bot.id)?.modelSelection).toMatchObject(saved);
    const { calls } = JSON.parse(readFileSync(join(home, "codex-turn.json"), "utf8"));
    expect(calls).toContainEqual(expect.objectContaining({
      method: "thread/start", params: expect.objectContaining({ modelProvider: providerId, model: "qwen" }),
    }));
  });
});

it("requires ChatGPT for a protected Codex provider before creation and first send", { timeout: 45000 }, async () => {
  await withFreshServer({ providerId: "llamacpp", configured: true, lan: true, requiresAuth: true }, async ({ request, instances, home }) => {
    const saved = { mode: "automatic", instanceId: "chosen", model: "llamacpp::qwen" };
    const rows = await instances();
    expect(rows.find((row) => row.instanceId === "chosen"))
      .toMatchObject({ models: { default: saved.model }, snapshot: { authenticated: false } });
    expect.soft(defaultModelSelection(rows)).toBeNull();
    const { bot } = await request<{ bot: BotReceipt }>("bots", "POST", { name: "Saved" });
    expect.soft(bot.modelSelection).toMatchObject({ instanceId: "", model: "" });
    await request(`bots/${bot.id}`, "PATCH", { modelSelection: saved });
    const send = () => request(`bots/${bot.id}/messages`, "POST", { text: "first question", threadId: bot.threadId, actedAt: Date.now() });
    await expect(send()).rejects.toThrow("409");
    await request("instances/chosen/sign-in", "POST", { device: false });
    await vi.waitFor(async () => {
      const ready = await instances();
      expect(ready.find((row) => row.instanceId === "chosen")?.snapshot.authenticated).toBe(true);
      expect(defaultModelSelection(ready)).toMatchObject(saved);
    }, { timeout: 10000 });
    await send();
    await vi.waitFor(() => {
      const { calls } = JSON.parse(readFileSync(join(home, "codex-turn.json"), "utf8"));
      expect(calls).toContainEqual(expect.objectContaining({
        method: "thread/start", params: expect.objectContaining({ modelProvider: "llamacpp", model: "qwen" }),
      }));
    }, { timeout: 16000 });
  });
});

it.each([undefined, false])("sends a saved automatic bot's first question through the configured LAN provider without ChatGPT (requires_openai_auth %s)", { timeout: 45000 }, async (requiresAuth) => {
  await withFreshServer({ providerId: "llamacpp", configured: true, lan: true, requiresAuth }, async ({ request, instances, home }) => {
    const saved = { mode: "automatic", instanceId: "chosen", model: "llamacpp::qwen" };
    const rows = await instances();
    expect(rows.find((row) => row.instanceId === "chosen")).toMatchObject({
      models: { default: saved.model, providerLoopback: { llamacpp: false } }, snapshot: { authenticated: false },
    });
    const { bot } = await request<{ bot: BotReceipt }>("bots", "POST", {
      name: "Saved", modelSelection: { ...saved, mode: "pinned" }, requireAvailableModel: true,
    });
    await request(`bots/${bot.id}`, "PATCH", { modelSelection: saved });
    await request(`bots/${bot.id}/messages`, "POST", { text: "안녕하세요", threadId: bot.threadId, actedAt: Date.now() });
    await vi.waitFor(async () => {
      const { messages } = await request<{ messages: Array<{ role: string; text?: string }> }>(`threads/${bot.threadId}/messages`);
      expect(messages).toContainEqual(expect.objectContaining({ role: "bot", text: "done from fake codex" }));
    }, { timeout: 16000, interval: 100 });
    const { calls } = JSON.parse(readFileSync(join(home, "codex-turn.json"), "utf8"));
    expect(calls).toContainEqual(expect.objectContaining({
      method: "thread/start", params: expect.objectContaining({ modelProvider: "llamacpp", model: "qwen" }),
    }));
    expect(defaultModelSelection(rows)).toMatchObject(saved);
    expect(await request("bots", "POST", { name: "Second", modelSelection: saved })).toMatchObject({ bot: { modelSelection: saved } });
  });
});

it.each(["bare", "mixed", "offline", "loopback", "loopback-mixed", "loopback-only-url", "loopback-other-model"] as const)("keeps a saved bare local Claude model on the first automatic send (%s)", { timeout: 45000 }, async (scenario) => {
  await withFreshServer(scenario === "offline" ? "mixed" : scenario, async ({ request, instances, marker, home }) => {
    const saved = { instanceId: "chosen", model: "qwen", mode: "automatic" };
    const { bot } = await request<{ bot: BotReceipt }>("bots", "POST", { name: "Local", modelSelection: { ...saved, mode: "pinned" } });
    if (scenario === "bare") {
      await request(`bots/${bot.id}`, "PATCH", { modelSelection: { ...saved, model: "claude-sonnet-5-5" } });
      await expect(request(`bots/${bot.id}/messages`, "POST", { text: "subscription", threadId: bot.threadId, actedAt: Date.now() }))
        .rejects.toThrow("409: This account's sign-in isn't confirmed yet.");
    }
    await request(`bots/${bot.id}`, "PATCH", { modelSelection: saved });
    const loopback = scenario.startsWith("loopback");
    if ((await instances()).some((row) => row.instanceId === "other")) {
      await request("instances/other/sign-in", "POST", { device: false });
      await vi.waitFor(async () => {
        expect((await instances()).find((row) => row.instanceId === "other")?.snapshot.authenticated).toBe(true);
      }, { timeout: 10000 });
    }
    const text = "안녕하세요 automatic";
    const send = () => request(`bots/${bot.id}/messages`, "POST", { text, threadId: bot.threadId, actedAt: Date.now() });
    if (scenario === "offline") {
      writeFileSync(marker + ".offline", "");
      await expect(send()).rejects.toThrow("409");
      return;
    }
    await send();
    const { bots } = await request<{ bots: BotReceipt[] }>("bots?messages=0");
    expect(bots.find((row) => row.id === bot.id)?.modelSelection).toMatchObject(loopback ? saved : { ...saved, model: "ollama::qwen" });
    await vi.waitFor(() => expect(existsSync(marker + ".turn")).toBe(true), { timeout: 16000 });
    const { argv, env, prompt } = JSON.parse(readFileSync(marker + ".turn", "utf8"));
    expect(prompt.message.content).toContain(text);
    expect(argv[argv.indexOf("--model") + 1]).toBe(saved.model);
    expect(env.ANTHROPIC_BASE_URL).toBe(loopback ? "http://127.0.0.1:9188" : "http://127.0.0.1:11434");
    const dump = join(home, "codex-turn.json");
    if (existsSync(dump)) expect(readFileSync(dump, "utf8")).not.toContain(text);
  });
});

it("requires verification for a saved automatic subscription and keeps its model after login", { timeout: 45000 }, async () => {
  await withFreshServer("unknown", async ({ request, instances }) => {
    const saved = { mode: "automatic", instanceId: "chosen", model: "claude-sonnet-5-6" };
    const { bot } = await request<{ bot: BotReceipt }>("bots", "POST", { name: "Saved" });
    await request(`bots/${bot.id}`, "PATCH", { modelSelection: { ...saved, model: "claude-sonnet-5-5" } });
    const send = () => request(`bots/${bot.id}/messages`, "POST", { text: "first question", threadId: bot.threadId, actedAt: Date.now() });
    await expect(send()).rejects.toThrow("409: This account's sign-in isn't confirmed yet.");
    await request("instances/chosen/sign-in", "POST", { device: false });
    await vi.waitFor(async () => {
      expect((await instances()).find((row) => row.instanceId === "chosen")?.snapshot.authenticated).toBe(true);
    }, { timeout: 10000 });
    await send();
    await vi.waitFor(async () => {
      const { messages } = await request<{ messages: Array<{ role: string; text?: string }> }>(`threads/${bot.threadId}/messages`);
      expect(messages.some((message) => message.text === "hello from fake claude")).toBe(true);
      expect(messages.filter((message) => message.role === "user")).toHaveLength(1);
    }, { timeout: 16000, interval: 100 });
    const { bots } = await request<{ bots: BotReceipt[] }>("bots?messages=0");
    expect(bots.find((row) => row.id === bot.id)?.modelSelection).toMatchObject(saved);
  });
});

it.each(["creation", "dispatch"] as const)("uses confirmed Codex for automatic first chat at %s", { timeout: 45000 }, async (stage) => {
  await withFreshServer("routing", async ({ request, instances }) => {
    const ready = await vi.waitFor(async () => {
      const rows = await instances();
      expect(rows.find((row) => row.instanceId === "chosen")?.snapshot.authenticated).toBe(true);
      return rows;
    }, { timeout: 10000, interval: 100 });
    expect(ready.find((row) => row.instanceId === "first")?.snapshot.authenticated).toBeUndefined();
    const suggested = defaultModelSelection(ready);
    if (stage === "creation") expect(suggested?.instanceId).toBe("chosen");
    const stale = { mode: "automatic", instanceId: "first", model: "claude-sonnet-5-5" };
    const { bot } = await request<{ bot: BotReceipt }>("bots", "POST", { name: "테스트", modelSelection: stale });
    if (stage === "creation") {
      expect(bot.modelSelection.instanceId).toBe("chosen");
      return;
    }
    await request(`bots/${bot.id}`, "PATCH", { modelSelection: stale });
    const question = "안녕하세요. 한 줄로 답해 주세요.";
    await request(`bots/${bot.id}/messages`, "POST", { text: question, threadId: bot.threadId, actedAt: Date.now() });
    const messages = await vi.waitFor(async () => {
      const { messages } = await request<{ messages: Array<{ role: string; text?: string }> }>(`threads/${bot.threadId}/messages`);
      expect(messages.some((message) => message.role === "bot" && message.text?.includes("fake"))).toBe(true);
      return messages;
    }, { timeout: 16000, interval: 100 });
    expect(messages.filter((message) => message.role === "user").map((message) => message.text)).toEqual([question]);
    expect(messages.filter((message) => message.role === "bot" && message.text?.includes("fake")).map((message) => message.text)).toEqual(["done from fake codex"]);
  });
});
