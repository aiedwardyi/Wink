import { readFile } from "node:fs/promises";
import { testHome } from "../server/testing/test-home.ts";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createChat } from "../server/t3/chat.mjs";
import { startHost } from "../server/t3/host.mjs";

// oxlint-disable-next-line anti-slop/no-module-mocking -- stop at the packaged binary boundary.
vi.mock("../lab/t3/runtime/release.mjs", () => ({ scratch: dirname(testHome()), executable: "fake", name: "fake", verify: async () => {} }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- no engine or account processes in this test.
vi.mock("../lab/t3/runtime/host.mjs", () => ({ freePort: async () => 0, launchConfigured: async ({ beforeLaunch }) => {
  await beforeLaunch();
  return { close() {} };
} }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- exercise dispatch through the native model selection without running a CLI.
vi.mock("../lab/t3/runtime.mjs", () => ({
  openT3: async ({ live, onEvent }) => ({
    resume() {}, close() {}, scope() {},
    async send(input) {
      const { engine, model, messageId, threadId } = input;
      const selected = live.select({ instanceId: engine, model });
      await live.prepare(input);
      sent.push((await configured())[selected.instanceId].config.homePath);
      onEvent({ type: "error", text: limit, threadId, messageId, runId: messageId });
      return { runId: messageId, delivery: "started" };
    },
  }),
}));

const sent = [];
const limit = "Claude API rate limit reached. Try again later.";
// oxlint-disable-next-line anti-slop/no-module-mocking -- report models for exactly the configured providers.
vi.mock("../lab/t3/live/host-catalog.mjs", () => ({
  async hostCatalog(_, read) {
    const providers = Object.entries(await configured()).filter(([, p]) => p.driver === "claudeAgent" && p.enabled)
      .map(([instanceId, p]) => ({ ...p, instanceId, installed: true, status: "ready", auth: { status: "authenticated" },
        models: ["sonnet", "opus"].map(slug => ({ slug, name: slug, isCustom: false, capabilities: null })) }));
    return read({ providers }).instances;
  },
}));

async function configured() {
  return JSON.parse(await readFile(join(testHome(), "t3/userdata/settings.json"), "utf8")).providerInstances;
}

it("routes every Claude model to Main's config home and follows a Main change", async () => {
  const resetsAt = Date.now() + 3600000;
  const base = { id: "claude", ready: true, windows: [{ usedPercent: 100, resetsAt }] };
  const main = { id: "acct_second", home: join(testHome(), "second"), ready: true };
  const settings = { main: main.id, order: [], accounts: [base, main] };
  const host = await startHost(testHome(), {}, () => settings, new Map(), {});
  onTestFinished(() => host.close());
  expect(host.instances.map(p => p.instanceId)).toEqual(["claudeAgent"]);
  const bot = { id: "bot", threadId: "thread", cwd: testHome(), name: "Atlas", modelSelection: { instanceId: "claude", model: "sonnet" } };
  const chat = await createChat({ root: testHome(), bot, lookup: () => bot, emit() {}, pin() {}, context: () => "",
    host: { ...host, prepare: async (_, text) => ({ text }) } });
  try {
    for (const { id } of host.instances[0].models.options) {
      chat.patch({ modelSelection: { instanceId: "claudeAgent", model: id } });
      await chat.send({ threadId: bot.threadId, sendId: id, text: "Hello" }, "test");
      expect(sent.at(-1)).toBe(main.home);
    }
    settings.main = base.id;
    base.windows = [];
    await chat.send({ threadId: bot.threadId, sendId: "base", text: "Hello" }, "test");
    expect(sent.at(-1)).toBeUndefined();
    base.windows = [{ usedPercent: 100, resetsAt }];
    main.ready = false;
    await chat.send({ threadId: bot.threadId, sendId: "spent", text: "Hello" }, "test");
    expect(chat.snapshot().bots[0].messages.at(-1).tool.usageLimit).toEqual({ resetsAt });
  } finally {
    await chat.close();
  }
  expect(host.route({ engine: "codex", model: "other" })).toBe("codex");
});

it("uses Settings order when Main is spent and distinguishes a confirmed limit from throttling", async () => {
  const resetsAt = Date.now() + 3600000;
  const base = { id: "claude", ready: true, windows: [{ usedPercent: 100, resetsAt }] };
  const second = { id: "acct_two", ready: true, home: join(testHome(), "two") };
  const third = { id: "acct_three", ready: true, home: join(testHome(), "three") };
  const host = await startHost(testHome(), {}, () => ({
    main: base.id, order: [third.id, second.id], accounts: [base, second, third],
  }), new Map(), {});
  onTestFinished(() => host.close());
  const pick = { engine: "claudeAgent", model: "opus" };
  expect(host.route(pick)).toBe(third.id);
  third.ready = false;
  expect(host.route(pick)).toBe(second.id);
  expect(host.usageLimit(second.id, limit)).toBeUndefined();
  second.ready = false;
  expect(host.route(pick)).toBe("claudeAgent");
  expect(host.usageLimit("claudeAgent", limit)).toEqual({ resetsAt });
  base.windows[0].resetsAt = Date.now() - 1;
  expect(host.usageLimit("claudeAgent", limit)).toBeUndefined();
});
