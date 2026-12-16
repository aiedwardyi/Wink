import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createChat } from "./chat.mjs";
import { createApp } from "./app.mjs";
import { screenRoute } from "./screen.mjs";
import { engineEnv } from "./host.mjs";
import { providerSettings } from "./providers.mjs";
import { chatPreferences } from "./preferences.mjs";
import { createPickup } from "./pickup.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { catalog } from "../../lab/t3/live/models.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "open-chat-"));
  t.after(async () => {
    await options.close?.();
    rmSync(root, { recursive: true, force: true });
  });
  const bot = { id: "one", threadId: "thread", name: "Atlas", cwd: root,
    modelSelection: { instanceId: "codex", model: "gpt-5.4" } };
  const options = { root, bot, lookup: () => bot, pin() {}, emit() {}, bind() {}, context: () => "",
    copiedHistory: () => [{ id: "previous", kind: "text", role: "user", text: "Remember this", at: 100 }] };
  return options;
}

test("a spent account can display the saved model before the catalog returns", () => {
  const main = { id: "claude", ready: true, windows: [{ usedPercent: 100, resetsAt: Date.now() + 60000 }] };
  const host = providerSettings({}, () => {}, () => ({ accounts: [main], main: main.id }))({});
  assert.equal(host.screenInstance("claudeAgent"), "claudeAgent");
  assert.equal(host.screenInstance("gemini"), undefined);
  assert.throws(() => host.route({ engine: "claudeAgent", model: "sonnet" }), /unavailable/);
  main.ready = false;
  assert.equal(host.screenInstance("claudeAgent"), undefined);
});

test("every Claude account shrinks a long chat at 250k and resumes it without a question", () => {
  const accounts = [{ id: "claude", ready: true }, { id: "second", ready: true, home: "second" }];
  let saved;
  providerSettings({}, next => { saved = next; }, () => ({ accounts, main: "claude" }), () => ({ accounts: [{ id: "codex", ready: true }], main: "codex" }))({});
  const { claudeAgent, second, codex } = saved;
  for (const { config } of [claudeAgent, second]) {
    assert.deepEqual([config.autoCompactWindow, config.idleCompaction], ["283000", "off"]);
  }
  assert.deepEqual(codex.config, { setupMode: "existing" });
});

test("Claude keeps no notes of its own next to Wink's, and is never nudged to post progress", () => {
  const env = engineEnv({ PATH: "bin", HOME: "home", ANTHROPIC_API_KEY: "key" }, "folder", 4100);
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  assert.equal(env.CLAUDE_CODE_SILENT_TURN_REMINDER, "0");
  assert.deepEqual([env.PATH, env.HOME, env.ANTHROPIC_API_KEY], ["bin", "home", undefined]);
});

test("opening saved chat with an unavailable account does not route a send", async t => {
  const options = fixture(t);
  let selection, routes = 0;
  const host = {
    providers: [], instances: [],
    route() { routes++; throw new Refusal(409, "Sign in again"); },
    openT3: async () => ({
      async resume(threadId, initial) {
        selection ??= initial;
        if (selection) return { t3ThreadId: "native", threadId };
      },
      async close() {},
    }),
  };
  const chat = await createChat({ ...options, host });
  try {
    const screen = await chat.screen();
    assert.equal(selection.instanceId, "codex");
    assert.equal(selection.model, "gpt-5.4");
    assert.equal(chat.snapshot().bots[0].messages.at(-1).text, "Remember this");
    const before = routes;
    await assert.rejects(screen.prepare({ type: "message.dispatch", modelSelection: selection, text: "send" }), /Sign in again/);
    assert.equal(routes, before + 1);
  } finally { await chat.close(); }
});

test("a disabled provider keeps the saved transcript available without a new provider thread", async t => {
  const options = fixture(t);
  const host = { instances: [], providers: [],
    display: [{ instanceId: "codex", snapshot: { state: "unavailable" } }] };
  const chat = await createChat({ ...options, host });
  try {
    assert.deepEqual(await chat.screen(), { unavailable: true });
    assert.equal(chat.snapshot().bots[0].messages.at(-1).text, "Remember this");
  } finally { await chat.close(); }
});

test("mention files stay inside the open chat's folder and missing folders give an empty list", async t => {
  const { root } = fixture(t);
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes", "봄.txt"), "");
  const bot = { threadId: "one", cwd: root };
  const chat = { screen: async () => ({ t3ThreadId: "native", cwd: root, current: () => bot }) };
  let files;
  const response = { setHeader() {}, writeHead() {}, end(data) { files = JSON.parse(data); } };
  const read = () => screenRoute({ method: "GET" }, response,
    new URL("http://localhost/api/t3/screen/one/native/mention-files?query=봄&cwd=other"),
    "owner", () => bot, () => ({ chat, run: fn => fn() }));
  await read();
  assert.deepEqual(files, ["notes/봄.txt"]);
  bot.cwd = join(root, "missing");
  await read();
  assert.deepEqual(files, []);
});

test("a fresh screen reuses the binding it just opened", async () => {
  let repeats = 0;
  const chat = { screen: async () => ({ t3ThreadId: "native", reconnect() { repeats++; } }) };
  const response = { setHeader() {}, writeHead() {}, end() {} };
  await screenRoute({ method: "GET" }, response, new URL("http://localhost/api/t3/screen?botId=one&chatId=one"),
    "owner", () => ({ threadId: "one" }), () => ({ chat, run: fn => fn() }));
  assert.equal(repeats, 0);
});

test("only an owned helper gets its own history and never the parent's saved messages", async () => {
  const parent = { t3ThreadId: "parent", children: new Set(["helper"]), host: { origin: "http://localhost",
    access: { history: async id => ({ snapshotSequence: 1, items: [], messages: [{ threadId: id, text: "finished" }], hasMoreHistory: false, nextCursor: null }) } },
    saved: { page: () => ({ items: [], messages: [{ text: "private" }] }) } };
  const chat = { screen: async () => parent };
  const get = async (id, suffix) => {
    const response = { setHeader() {}, writeHead() {}, end(value) { this.body = JSON.parse(value); } };
    await screenRoute({ method: "GET" }, response, new URL("http://localhost/api/t3/screen/one/" + id + suffix),
      "owner", () => ({ threadId: "one" }), () => ({ chat, run: fn => fn() }));
    return response.body;
  };
  await assert.rejects(get("foreign", "/"), { status: 403 });
  const path = "/api/orchestration/threads/helper/history?cursor=next";
  await assert.rejects(get("helper", path), { status: 404 });
  parent.helperScreens.get("helper").history.remember("next");
  assert.deepEqual((await get("helper", path)).messages, [{ threadId: "helper", text: "finished" }]);
  const delegated = "thread:delegated-task:command%3Amcp%3A123";
  const encoded = encodeURIComponent(delegated);
  parent.children.add(delegated);
  const history = "/api/orchestration/threads/" + encoded + "/history?cursor=next";
  await assert.rejects(get(encoded, history), { status: 404 });
  parent.helperScreens.get(delegated).history.remember("next");
  assert.deepEqual((await get(encoded, history)).messages, [{ threadId: delegated, text: "finished" }]);
  parent.children.clear();
  await assert.rejects(get("helper", path), { status: 403 });
});

test("focusing the composer warms the engine without reading the entire conversation", async t => {
  const options = fixture(t);
  let reads = 0;
  const app = createApp({ ...options, restoreAccounts() {}, copiedHistory() { reads++; return []; } }, {
    openTools: () => ({ close() {} }),
    startHost: async () => ({ close() {} }),
  });
  try {
    const response = { setHeader() {}, writeHead(status) { this.status = status; }, end() {} };
    await app.handle({ method: "POST", headers: {} }, response, new URL("http://localhost/api/bots/one/prewarm"), "owner");
    assert.equal(reads, 0);
    assert.equal(response.status, 200);
  } finally { await app.close(); }
});

test("the first open shares a still-starting engine with startup", async t => {
  const options = fixture(t);
  const started = Promise.withResolvers();
  let launches = 0;
  const app = createApp({ ...options, restoreAccounts() {} }, {
    openTools: () => ({ close() {}, bind() {} }),
    startHost() { launches++; return started.promise; },
  });
  const host = { providers: [], instances: [], route: () => "codex", renew() {}, close() {},
    openT3: async () => ({ async resume(threadId) { return { threadId, t3ThreadId: "native" }; }, close() {} }) };
  try {
    app.warm();
    const response = { setHeader() {}, writeHead(status) { this.status = status; }, end() {} };
    const request = app.handle({ method: "GET", headers: {} }, response, new URL("http://localhost/api/t3/screen?botId=one&chatId=thread"), "owner");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(launches, 1);
    assert.equal(response.status, undefined);
    started.resolve(host);
    await request;
    assert.equal(response.status, 200);
    assert.equal(launches, 1);
  } finally { started.resolve(host); await app.close(); }
});

test("a signed-out owner gets saved history without waiting for engine startup", async t => {
  const options = fixture(t);
  let ready = true;
  const app = createApp({ ...options, restoreAccounts() {},
    copiedHistory() { ready = false; return options.copiedHistory(); },
    codexAccounts: () => ({ main: "codex", accounts: [{ id: "codex", ready }] }),
  }, {
    openTools() { throw new Error("Must not wait for engine"); },
  });
  try {
    const response = { setHeader() {}, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    await app.handle({ method: "GET", headers: {} }, response, new URL("http://localhost/api/t3/screen?botId=one&chatId=thread"), "owner");
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { unavailable: true });
  } finally { await app.close(); }
});

test("a Gemini chat opens on the model and effort the engine lists, and a pick is saved in Wink's form", async () => {
  const bot = { id: "one", modelSelection: { instanceId: "antigravity", model: "gemini-4-neon-high" } };
  const picked = [];
  const preferences = chatPreferences(() => [], () => bot, { selection: () => null, select() {} }, (_, value) => picked.push(value));
  assert.deepEqual(preferences.selection(), { instanceId: "gemini", model: "gemini-4-neon", effort: "high" });
  bot.modelSelection = { instanceId: "claude", model: "claude-sonnet-5-5", effort: "high" };
  assert.deepEqual(preferences.selection(), { instanceId: "claudeAgent", model: "claude-sonnet-5-5", effort: "high" });
  preferences.pick({ instanceId: "gemini", model: "gemini-4-neon", effort: "xhigh" });
  preferences.pick({ instanceId: "gemini", model: "gemini-4-carbon" });
  preferences.pick({ instanceId: "codex", model: "gpt-6.3-astra", effort: "high" });
  assert.deepEqual(picked, [
    { instanceId: "antigravity", model: "gemini-4-neon-xhigh", mode: "pinned" },
    { instanceId: "antigravity", model: "gemini-4-carbon-high", mode: "pinned" },
    { instanceId: "codex", model: "gpt-6.3-astra", effort: "high", mode: "pinned" },
  ]);
});

test("a chat that the engine cannot open keeps its saved messages on screen", async t => {
  const options = fixture(t);
  const host = { providers: [], instances: [],
    openT3: async () => ({
      async resume(threadId, initial) { if (initial) throw new Error("t3_thread_launch failed: model_unavailable"); },
      async close() {},
    }) };
  const chat = await createChat({ ...options, host });
  try {
    assert.deepEqual(await chat.screen(), { unavailable: true });
    assert.equal(chat.snapshot().bots[0].messages.at(-1).text, "Remember this");
  } finally { await chat.close(); }
});

const engine = (instanceId, driver, ...slugs) => ({ instanceId, driver, enabled: true, installed: true, status: "ready",
  auth: { status: "authenticated" }, models: slugs.map(slug => ({ slug, name: slug, isCustom: false, capabilities: null })) });

async function openScreen(t, bot = {}, extra = {}) {
  const options = fixture(t);
  Object.assign(options.bot, bot);
  const models = [], rights = [];
  const list = catalog([engine("codex", "codex", "gpt-5.4", "gpt-5.5"), engine("gemini", "acpRegistry", "gemini-4-neon")]);
  const host = { providers: list, instances: list, route: ({ engine }) => engine,
    prepareTurn: (_bot, text) => ({ text: "[wink:" + "0".repeat(8) + "-0000-0000-0000-" + "0".repeat(12) + "]\n" + text }),
    openT3: async () => ({
      resume: async threadId => ({ t3ThreadId: "native", threadId }),
      refreshRights(_thread, id) { rights.push(id); },
      setModel(_thread, selection) { models.push(selection); },
      async close() {},
    }), ...extra };
  const chat = await createChat({ ...options, host });
  options.close = chat.close;
  return { chat, bot: options.bot, models, rights, screen: await chat.screen() };
}

test("a message typed in the page runs on the bot's own model, whatever the page showed", async t => {
  const { bot, screen } = await openScreen(t);
  const payload = { type: "message.dispatch", messageId: "one", text: "hi", modelSelection: { instanceId: "gemini", model: "gemini-4-neon" } };
  await screen.prepare(payload);
  assert.deepEqual(payload.modelSelection, { instanceId: "codex", model: "gpt-5.4" });
  bot.pendingModelSelection = { instanceId: "antigravity", model: "gemini-4-neon" };
  const edit = { type: "queued-run.edit", runId: "run", text: "hi" };
  await screen.prepare(edit);
  assert.deepEqual(edit.modelSelection, { instanceId: "gemini", model: "gemini-4-neon" });
  const stop = { type: "run.interrupt" };
  await screen.prepare(stop);
  assert.deepEqual(stop, { type: "run.interrupt" });
});

test("a folder change refuses compact just like a new message", async t => {
  const { bot, screen } = await openScreen(t);
  bot.cwd = join(bot.cwd, "other");
  for (const text of ["hello", "/compact"]) {
    await assert.rejects(screen.prepare({ type: "message.dispatch", messageId: text, text }),
      { status: 409, message: "Chat changed" });
  }
});

test("a model picked at the top reaches the open page", async t => {
  const { chat, bot, models, rights } = await openScreen(t);
  await chat.refreshRights();
  bot.modelSelection = { instanceId: "codex", model: "gpt-5.5" };
  await chat.refreshRights();
  assert.deepEqual(models.at(-1), { instanceId: "codex", model: "gpt-5.5" });
  bot.modelSelection = { instanceId: "grok", model: "grok-4.7" };
  const count = models.length;
  await chat.refreshRights();
  assert.equal(models.length, count);
  assert.equal(rights.at(-1), "codex");
});

test("an engine that is not connected never lends the chat to another one", async t => {
  for (const mode of ["automatic", "pinned"]) {
    const { screen } = await openScreen(t, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5-5", mode } });
    assert.deepEqual(screen, { unavailable: true });
  }
});

test("/compact stays word for word, and an empty or very long message still goes out", async t => {
  const { screen } = await openScreen(t);
  const send = async (text, attachments = []) => {
    const payload = { type: "message.dispatch", messageId: "one", text, attachments };
    await screen.prepare(payload);
    return payload.text;
  };
  assert.equal(await send("/compact"), "/compact");
  assert.match(await send("/compact", [{ id: "file" }]), /^\[wink:/);
  assert.match(await send("", [{ id: "file" }]), /^\[wink:.*\]\n$/);
  assert.equal((await send("a".repeat(130_000))).length, 130_044);
});

test("a first message of 119,950 characters leaves room for a long folder handoff", async t => {
  const { chat, bot, screen } = await openScreen(t, {}, {
    openT3: async ({ live }) => {
      live.onProject("project");
      return { resume: threadId => ({ t3ThreadId: "native", threadId }), close() {} };
    },
  });
  const pickup = createPickup(bot.cwd, { lookup: () => bot, context: () => "" });
  try {
    screen.host.prepareTurn = pickup.prepareTurn;
    const history = "h".repeat(32_000);
    chat.worker({ id: "prior", role: "bot", kind: "text", at: 200, text: history });
    bot.cwd = join(bot.cwd, "other");
    const next = await chat.screen();
    await next.prepare({ type: "message.dispatch", messageId: "dropped", text: "never sent" });
    const text = "x".repeat(119_950);
    const payload = { type: "message.dispatch", messageId: "first", text };
    await next.prepare(payload);
    assert.equal(payload.text.length, 119_994);
    assert.equal(payload.text.slice(44), text);
    const instructions = pickup.resolve(payload.text.slice(6, 42));
    assert.ok(instructions.includes(bot.name));
    assert.ok(instructions.includes(history));
    pickup.ended(bot.threadId, false);
    const retry = { type: "message.dispatch", messageId: "again", text: "try again" };
    const queued = { type: "message.dispatch", messageId: "queued", text: "waiting" };
    await next.prepare(retry);
    await next.prepare(queued);
    assert.ok(pickup.resolve(retry.text.slice(6, 42)).includes(history));
    pickup.ended(bot.threadId, true);
    assert.ok(!pickup.resolve(queued.text.slice(6, 42)).includes(history));
  } finally { pickup.close(); }
});

test("a message brings only the bot's own playbooks that it names", async t => {
  const added = [];
  const { screen } = await openScreen(t, { playbooks: [
    { name: "Weekly report", triggers: ["weekly report"], instructions: "Start with the numbers." },
    { name: "Refunds", triggers: ["refund"], instructions: "Check the order first." },
  ] }, { prepareTurn(_bot, text, _reply, _internal, previous) { added.push(previous); return { text }; } });
  await screen.prepare({ type: "message.dispatch", messageId: "one", text: "Write the weekly report" });
  await screen.prepare({ type: "message.dispatch", messageId: "two", text: "hi" });
  assert.match(added[0], /Start with the numbers\./);
  assert.doesNotMatch(added[0], /Check the order first/);
  assert.doesNotMatch(added[1], /playbook/);
});

test("a saved effort the model no longer has is dropped and the model stays", () => {
  const effort = { optionDescriptors: [{ id: "effort", type: "select", options: ["low", "high"].map(id => ({ id, label: id })) }] };
  const list = catalog([{ ...engine("codex", "codex", "gpt-5.4", "gpt-5.5"),
    models: ["gpt-5.4", "gpt-5.5"].map((slug, at) => ({ slug, name: slug, isCustom: false, isDefault: !at, capabilities: effort })) }]);
  const choose = modelSelection => chatPreferences(() => list, () => ({ modelSelection }), { selection: () => null }).selection();
  for (const mode of ["automatic", "pinned"]) {
    assert.deepEqual(choose({ instanceId: "codex", model: "gpt-5.5", effort: "max", mode }), { instanceId: "codex", model: "gpt-5.5" });
    assert.deepEqual(choose({ instanceId: "codex", model: "gpt-5.5", effort: "low", mode }), { instanceId: "codex", model: "gpt-5.5", effort: "low" });
  }
  assert.deepEqual(choose({ instanceId: "codex", model: "retired", mode: "automatic" }), { instanceId: "codex", model: "gpt-5.4" });
  assert.deepEqual(choose({ instanceId: "codex", model: "retired", mode: "pinned" }), { instanceId: "codex", model: "retired" });
});

test("a closed runtime reopens on the same thread without losing the saved chat", async t => {
  let opens = 0, closed = false;
  const { chat, screen } = await openScreen(t, {}, { openT3: async () => {
    opens++;
    closed = false;
    return { get closed() { return closed; }, close: async () => {},
      async resume(threadId) {
        if (closed) throw new Error("T3 session closed");
        return { threadId, t3ThreadId: "native" };
      } };
  } });
  closed = true;
  await screen.reconnect();
  assert.equal(opens, 2);
  closed = true;
  await screen.prepare({ type: "message.dispatch", messageId: "after-close", text: "hi" });
  assert.equal(opens, 3);
  assert.equal(chat.snapshot().bots[0].messages[0].text, "Remember this");
});

test("an empty engine list is checked again before opening and sending", async t => {
  const list = catalog([engine("codex", "codex", "gpt-5.4")]);
  let checks = 0;
  const { screen } = await openScreen(t, {}, { instances: [], providers: [],
    async refresh() { checks++; this.instances = this.providers = list; } });
  assert.equal(checks, 1);
  screen.host.instances = screen.host.providers = [];
  await screen.prepare({ type: "message.dispatch", messageId: "one", text: "hi" });
  assert.equal(checks, 2);
});

test("an engine list failure at send is not described as a sign-in failure", async t => {
  const { screen } = await openScreen(t);
  screen.host.instances = screen.host.providers = [];
  screen.host.refresh = async () => { throw new Error("T3 host catalog timed out"); };
  await assert.rejects(screen.prepare({ type: "message.dispatch", messageId: "one", text: "hi" }), /timed out/);
});

test("reconnecting a delegated turn preserves the tool connection and depth", async t => {
  const options = fixture(t);
  let live, depth, disconnected = false;
  const list = catalog([engine("codex", "codex", "gpt-5.4")]);
  const scope = { threadId: "thread", t3ThreadId: "native" };
  const host = { instances: list, providers: list, async openT3(input) {
    live = input.live;
    return { resume: async () => scope, close: async () => {} };
  } };
  const chat = await createChat({ ...options, host, bind(_id, _bot, _thread, next = 0) {
    if (depth !== undefined && depth !== next) disconnected = true;
    depth = next;
  } });
  options.close = chat.close;
  await chat.screen();
  const projection = { watchWorkers() {} };
  live.onThread(scope, projection, { depth: 2 });
  await live.resume.onResume({ ...projection }, scope);
  assert.equal(depth, 2);
  assert.equal(disconnected, false);
});

test("a rejected first engine check can recover during open without a third check", async t => {
  const list = catalog([engine("codex", "codex", "gpt-5.4")]);
  const checking = Promise.reject(new Error("Engine starting"));
  checking.catch(() => {});
  let checks = 0;
  const { screen } = await openScreen(t, {}, { instances: [], providers: [], checking,
    async refresh() { checks++; this.instances = this.providers = list; } });
  assert.equal(screen.t3ThreadId, "native");
  assert.equal(checks, 1);
});

test("an empty retry reports engine availability and the next request can recover", async t => {
  const { screen } = await openScreen(t);
  const host = screen.host;
  const list = host.instances;
  host.instances = host.providers = [];
  let checks = 0;
  host.refresh = async () => { if (++checks === 2) host.instances = host.providers = list; };
  const send = () => screen.prepare({ type: "message.dispatch", messageId: "retry", text: "hi" });
  await assert.rejects(send(), /No chat engines/);
  assert.equal(checks, 1);
  await send();
  assert.equal(checks, 2);
});

test("a ready account without a usable model is not told to sign in", () => {
  const main = { id: "claude", ready: true };
  const host = providerSettings({}, () => {}, () => ({ accounts: [main], main: "claude" }))({});
  const pick = () => host.route({ engine: "claudeAgent", model: "sonnet" });
  assert.throws(pick, error => !error.message.includes("Sign in again"));
  main.ready = false;
  assert.throws(pick, /Sign in again/);
});

test("a dropped events page cannot take down the next page or receive later updates", async t => {
  const app = createApp({ ...fixture(t), restoreAccounts() {} }, {});
  function page() {
    return Object.assign(new EventEmitter(), {
      writes: 0, writeHead() {}, write() { this.writes++; }, end() { this.writableEnded = true; },
    });
  }
  const first = page(), other = page();
  try {
    for (const res of [first, other]) {
      await app.handle({ method: "GET", headers: {} }, res, new URL("http://localhost/api/t3/events?botId=one"), "owner");
    }
    const before = first.writes;
    first.end();
    await app.react("thread", "previous", "👍", "owner");
    assert.ok(other.writes > before);
    assert.equal(first.writes, before);
    first.emit("error", new Error("Disconnected"));
  } finally {
    first.emit("close");
    other.emit("close");
    await app.close();
  }
});

test("the registry holds the routed account, not just the selected engine", async () => {
  const closed = Promise.withResolvers();
  const active = [];
  const accounts = [{ id: "claude", ready: true, windows: [{ usedPercent: 100, resetsAt: Date.now() + 60000 }] },
    { id: "second", home: "second", ready: true }];
  const host = providerSettings({}, () => {}, () => ({ accounts, main: "claude" }), undefined,
    id => { active.push(id); return () => active.splice(active.indexOf(id), 1); })({ closed: closed.promise });
  const release = host.retain(host.screenInstance("claudeAgent"));
  assert.deepEqual(active, ["second"]);
  const end = host.retain("claudeAgent");
  release();
  assert.deepEqual(active, ["claude"]);
  closed.resolve();
  await closed.promise;
  assert.deepEqual(active, []);
  end();
  assert.deepEqual(active, []);
});

test("a send keeps the header choice through an unfinished save and a later pick", async t => {
  const { bot, screen } = await openScreen(t);
  const headerSelection = { instanceId: "antigravity", model: "gemini-4-neon-high" };
  const payload = { type: "message.dispatch", messageId: "one", text: "hi", headerSelection };
  bot.pendingModelSelection = { instanceId: "codex", model: "gpt-5.5" };
  await screen.prepare(payload);
  assert.deepEqual(payload.modelSelection, { instanceId: "gemini", model: "gemini-4-neon" });
  assert.ok(!("headerSelection" in payload));
  assert.equal(bot.pendingModelSelection.model, "gpt-5.5");
  await assert.rejects(screen.prepare({ ...payload, messageId: "two", headerSelection: { instanceId: "private", model: "hidden" } }), { status: 409 });
});
