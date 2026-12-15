import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createChat } from "./chat.mjs";
import { createApp } from "./app.mjs";
import { screenRoute } from "./screen.mjs";
import { providerSettings } from "./providers.mjs";
import { chatPreferences } from "./preferences.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "open-chat-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bot = { id: "one", threadId: "thread", name: "Atlas", cwd: root,
    modelSelection: { instanceId: "codex", model: "gpt-5.4" } };
  return { root, bot, lookup: () => bot, pin() {}, emit() {}, bind() {}, context: () => "",
    copiedHistory: () => [{ id: "previous", kind: "text", role: "user", text: "Remember this", at: 100 }] };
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
    assert.equal(routes, 0);
    assert.equal(selection.instanceId, "codex");
    assert.equal(selection.model, "gpt-5.4");
    assert.equal(chat.snapshot().bots[0].messages.at(-1).text, "Remember this");
    await assert.rejects(screen.prepare({ type: "message.dispatch", modelSelection: selection, text: "send" }), /Sign in again/);
    assert.equal(routes, 1);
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

test("a fresh screen reuses the binding it just opened", async () => {
  let repeats = 0;
  const chat = { screen: async () => ({ t3ThreadId: "native", reconnect() { repeats++; } }) };
  const response = { setHeader() {}, writeHead() {}, end() {} };
  await screenRoute({ method: "GET" }, response, new URL("http://localhost/api/t3/screen?botId=one"),
    "owner", () => ({ threadId: "one" }), () => ({ chat, run: fn => fn() }));
  assert.equal(repeats, 0);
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
    openT3: async () => ({ async resume() { return { t3ThreadId: "native" }; }, close() {} }) };
  try {
    app.warm();
    const response = { setHeader() {}, writeHead(status) { this.status = status; }, end() {} };
    const request = app.handle({ method: "GET", headers: {} }, response, new URL("http://localhost/api/t3/screen?botId=one"), "owner");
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
    await app.handle({ method: "GET", headers: {} }, response, new URL("http://localhost/api/t3/screen?botId=one"), "owner");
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
