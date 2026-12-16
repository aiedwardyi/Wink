import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resetPathCache } from "../env-path.ts";
import { engineEnv, providerInstances } from "./host.mjs";
import { createPickup } from "./pickup.mjs";
import { ensureListed, providerSettings } from "./providers.mjs";
import { grokAccounts } from "./claude.ts";
import { createChat } from "./chat.mjs";

function installation(t) {
  const home = mkdtempSync(join(tmpdir(), "사용자 폴더 "));
  const changes = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PATH: join(home, "empty"), OMB_EXTRA_PATH: "", VITEST: "1" };
  const env = { ...process.env };
  Object.assign(process.env, changes);
  resetPathCache();
  t.after(() => {
    for (const key of Object.keys(changes)) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    resetPathCache();
    rmSync(home, { recursive: true, force: true });
  });
  const windows = process.platform === "win32";
  const files = {};
  for (const [id, dir, name] of [["grokAgent", ".grok", "grok"], ["gemini", windows ? "agy" : ".local", "agy"]]) {
    files[id] = join(home, dir, "bin", windows ? name + ".exe" : name);
  }
  return { home, files, install() {
    for (const file of Object.values(files)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
  } };
}

function server(settings) {
  return { access: { rpc() {
    const socket = { close() {}, send(json) {
      const { tag, id } = JSON.parse(json);
      if (!tag) return;
      const providers = Object.entries(settings()).filter(([, entry]) => entry.enabled).map(([instanceId, entry]) => ({
        ...entry, instanceId, installed: true, status: "ready", auth: { status: "authenticated" },
        models: [{ slug: "model", name: "Model", isCustom: false, capabilities: null }],
      }));
      const event = tag === "subscribeServerLifecycle"
        ? { type: "ready", sequence: 1, payload: { environment: {}, at: new Date().toISOString() } }
        : { type: "snapshot", config: { providers } };
      const data = JSON.stringify({ _tag: "Chunk", requestId: id, values: [{ version: 1, ...event }] });
      queueMicrotask(() => socket.onmessage({ data }));
    } };
    queueMicrotask(() => socket.onopen());
    return socket;
  } } };
}

test("Grok and Gemini are found in their usual folders at startup and after Connections refresh", async t => {
  const { install, files } = installation(t);
  let settings;
  const host = providerSettings(providerInstances, next => { settings = next; }, () => ({ accounts: [] }))(server(() => settings));
  await host.refresh();
  assert.ok(!settings.grokAgent && !settings.gemini);
  install();
  resetPathCache();
  await ensureListed(host, "gemini");
  const startup = providerInstances();
  for (const [engine, path] of Object.entries(files)) {
    assert.equal(startup[engine].config.commandPath, path);
    assert.equal(settings[engine].config.commandPath, path);
    assert.ok(host.instances.some(row => row.instanceId === engine));
  }
});

async function savedChat(home, host, instanceId, opened) {
  const bot = { id: "bot", name: "Test", threadId: "thread", cwd: home, modelSelection: { instanceId, model: "model" } };
  host.openT3 = async () => ({
    async resume(threadId, initial) {
      if (initial) opened.push(initial.instanceId);
      return { threadId, t3ThreadId: "native" };
    },
    async close() {},
  });
  host.prepareTurn = (_bot, text) => ({ text });
  return createChat({ root: home, bot, host, lookup: () => bot, pin() {}, bind() {}, emit() {},
    copiedHistory: () => [{ id: "previous", kind: "text", role: "user", text: "Remember this", at: 100 }] });
}

test("a saved Grok chat follows Main on its next message while the previous login finishes", async t => {
  const { home, install } = installation(t);
  install();
  const other = "acct_second";
  const base = { id: "grok", of: "grok", driverKind: "grokAgent", existing: true, state: "ready" };
  const second = { ...base, id: other, existing: false, home: join(home, "two") };
  const accounts = { list: () => [base, second], get: () => second, drains: {} };
  const cfg = { instances: { grok: { driver: "grokAgent", environment: { GROK_HOME: join(home, "one") } } } };
  const registry = { accountAvailable: () => true, unanswered: () => false };
  let main = other, settings;
  const group = () => grokAccounts(cfg, accounts, { routedAccount: () => main }, registry);
  const host = providerSettings(providerInstances, next => { settings = next; }, () => ({ accounts: [] }),
    undefined, undefined, { grokAccounts: group })(server(() => settings));
  await host.refresh();
  const selection = { engine: "grokAgent", model: "model" };
  const directory = id => settings[id].environment.find(v => v.name === "GROK_HOME").value;
  assert.equal(directory(host.route(selection)), second.home);
  assert.deepEqual(host.display.filter(p => p.driverKind === "grokAgent").map(p => p.instanceId), ["grokAgent"]);
  const opened = [];
  const chat = await savedChat(home, host, "grok", opened);
  try {
    const screen = await chat.screen();
    assert.deepEqual(opened, [other]);
    const release = host.retain(other);
    main = "grok";
    assert.equal(host.route({ ...selection, engine: other }), other);
    second.state = "stopped";
    const payload = { type: "message.dispatch", messageId: "next", text: "go on", modelSelection: { instanceId: other } };
    await screen.prepare(payload);
    assert.equal(payload.modelSelection.instanceId, "grokAgent");
    assert.equal(directory("grokAgent"), join(home, "one"));
    assert.equal(directory(other), second.home);
    assert.equal(screen.t3ThreadId, "native");
    assert.equal(chat.snapshot().bots[0].messages.at(-1).text, "Remember this");
    assert.throws(() => host.route({ ...selection, engine: other }), /Sign in/);
    release();
    await host.refresh();
    assert.equal(settings[other], undefined);
    main = other;
    assert.throws(() => host.route(selection), /Sign in/);
  } finally { await chat.close(); }
});

test("an existing Gemini chat opens after a late install with only a saved key", async t => {
  const { home, install } = installation(t);
  let settings;
  const cfg = { chatAuth: "key", apiKey: randomUUID() };
  const host = providerSettings(providerInstances, (entries, keys) => {
    if (entries.geminiKey) assert.equal(keys.geminiKey.key, cfg.apiKey);
    settings = entries;
  }, () => ({ accounts: [] }), undefined, undefined, { gemini: () => cfg })(server(() => settings));
  await host.refresh();
  const opened = [];
  const chat = await savedChat(home, host, "antigravity", opened);
  try {
    install();
    resetPathCache();
    const screen = await chat.screen();
    assert.deepEqual(opened, ["geminiKey"]);
    cfg.chatAuth = "login";
    const payload = { type: "message.dispatch", messageId: "continue", text: "go on" };
    await screen.prepare(payload);
    assert.equal(payload.modelSelection.instanceId, "gemini");
    assert.equal(screen.t3ThreadId, "native");
    assert.equal(chat.snapshot().bots[0].messages.at(-1).text, "Remember this");
  } finally { await chat.close(); }
});

test("Gemini uses only the selected login or saved key, including a change during a reply", async t => {
  const { install } = installation(t);
  install();
  const cfg = { chatAuth: "login", apiKey: randomUUID() };
  let settings, keys;
  const host = providerSettings(providerInstances, (next, privateKeys) => {
    settings = next;
    keys = privateKeys;
  }, () => ({ accounts: [] }), undefined, undefined, { gemini: () => cfg })(server(() => settings));
  const choice = { engine: "gemini", model: "model" };
  await host.refresh();
  assert.deepEqual(settings[host.route(choice)].config.commandArgs, ["acp"]);
  assert.deepEqual(keys, {});
  const login = host.retain("gemini");
  cfg.chatAuth = "key";
  await ensureListed(host, "gemini");
  const first = host.route(choice);
  assert.notEqual(first, "gemini");
  assert.equal(keys[first].key, cfg.apiKey);
  assert.deepEqual(settings[first].config.commandArgs, ["acp", "--settings", '{"modelProvider":"gemini"}']);
  assert.ok(!JSON.stringify([settings, host.providers, host.display]).includes(cfg.apiKey));
  assert.deepEqual(settings.gemini.config.commandArgs, ["acp"]);
  login();
  const release = host.retain(first);
  const old = cfg.apiKey;
  cfg.apiKey = randomUUID();
  await ensureListed(host, "gemini");
  const next = host.route(choice);
  assert.notEqual(first, next);
  assert.equal(keys[first].key, old);
  assert.equal(keys[next].key, cfg.apiKey);
  assert.ok(!JSON.stringify(settings).includes(cfg.apiKey));
  release();
  cfg.chatAuth = "login";
  await ensureListed(host, "gemini");
  assert.equal(host.route(choice), "gemini");
  assert.deepEqual(keys, {});
  assert.deepEqual(settings.gemini.config.commandArgs, ["acp"]);
  cfg.chatAuth = "key";
  delete cfg.apiKey;
  await ensureListed(host, "gemini");
  assert.throws(() => host.route(choice), /Sign in/);
});

test("only the selected Gemini process gets the key at startup and after a live update", async t => {
  const { home } = installation(t);
  const key = randomUUID(), replacement = randomUUID();
  const digest = text => createHash("sha256").update(text).digest("hex");
  const keys = value => ({ geminiKey: { key: value, path: process.execPath } });
  const env = engineEnv({ ...process.env, GEMINI_API_KEY: "ignored" }, home, 1);
  assert.equal(env.GEMINI_API_KEY, undefined);
  const fake = `
    const { spawn } = require("node:child_process");
    const { parentPort } = require("node:worker_threads");
    const code = 'const env = process.env; process.stdout.write(JSON.stringify([require("node:crypto").createHash("sha256").update(env.GEMINI_API_KEY || "").digest("hex"), !!env.WINK_GEMINI_KEY_ID]))';
    parentPort.on("message", marker => {
      const env = { ...process.env, ...marker };
      const child = spawn(process.execPath, ["-e", code, "--", "acp"], { env, windowsHide: true });
      let data = "";
      child.stdout.on("data", chunk => data += chunk);
      child.once("close", () => parentPort.postMessage(JSON.parse(data)));
    });
  `;
  const adapter = `
    const { Worker } = require("node:worker_threads");
    let worker;
    process.on("message", marker => {
      if (!worker) {
        worker = new Worker(${JSON.stringify(fake)}, { eval: true });
        worker.on("message", data => process.send(data));
      }
      worker.postMessage(marker);
    });
  `;
  const child = spawn(process.execPath, ["--require", join(import.meta.dirname, "provider.cjs"), "-e", adapter], {
    env, windowsHide: true, stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  const pickup = createPickup(home, {});
  pickup.attach(child);
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => output += chunk);
  const launch = async (marker, value) => {
    const answer = once(child, "message");
    child.send(marker);
    assert.deepEqual((await answer)[0], [digest(value), false]);
  };
  try {
    const marker = { WINK_GEMINI_KEY_ID: "geminiKey" };
    await pickup.geminiKeys(keys(key));
    await launch({}, "");
    await launch(marker, key);
    await pickup.geminiKeys(keys(replacement));
    await launch(marker, replacement);
    await launch({}, "");
    assert.ok(![key, replacement].some(secret => output.includes(secret) || child.spawnargs.join(" ").includes(secret)));
  } finally {
    pickup.close();
    child.kill();
    await once(child, "close");
  }
});
