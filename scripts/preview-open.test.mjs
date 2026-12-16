import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { testHome } from "../server/testing/test-home.ts";
import { basename, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../server/t3/app.mjs";
import * as providers from "../server/t3/providers.mjs";
import { seedPreview } from "./preview-profile.mjs";
import { applyPendingModel, modelPickPatch } from "../server/pending-model.ts";

let app, root, bot, codex, claude, runs, complete, starts;
let engines, interrupt, late, rechecks, reach;
const settings = () => JSON.parse(readFileSync(join(root, "t3/userdata/settings.json"), "utf8")).providerInstances;

// oxlint-disable-next-line anti-slop/no-module-mocking -- the packaged binary is outside this fixture.
vi.mock("../lab/t3/runtime/release.mjs", () => ({ scratch: testHome(), verify: async () => {} }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- no terminal sessions.
vi.mock("../server/t3/tools.mjs", () => ({ openTools: () => ({ close() {} }) }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- request provider context in memory.
vi.mock("../lab/t3/runtime/host.mjs", () => ({
  freePort: () => 0,
  async launchConfigured({ attach, beforeLaunch }) {
    await beforeLaunch();
    const stdout = new PassThrough();
    const stdin = new PassThrough();
    function pickup(text) {
      const [, id] = /^\[wink:([a-f0-9-]{36})\]\n/.exec(text);
      const request = randomUUID();
      stdout.write(`wink:pickup:${request}:${id}\n`);
      const reply = JSON.parse(stdin.read());
      expect(reply).toEqual({ request, id, instructions: expect.any(String) });
      return reply.instructions;
    }
    attach({ stdin, stdout });
    const exit = Promise.withResolvers();
    engines.push(exit);
    return { pickup, closed: exit.promise, close() { stdin.end(); stdout.end(); } };
  },
}));
// oxlint-disable-next-line anti-slop/no-module-mocking -- project only the configured synthetic sign-ins.
vi.mock("../lab/t3/live/host-catalog.mjs", () => ({
  hostCatalog(_, read) {
    // Grok and Gemini follow the programs on the PC that runs this.
    const providers = Object.entries(settings()).filter(([, p]) => p.enabled || ["codex", "claudeAgent"].includes(p.driver))
      .map(([instanceId, p]) => {
        const account = [...codex.accounts, ...claude.accounts].find(a => a.id === instanceId || a.id === "claude" && instanceId === "claudeAgent");
        const ready = account?.ready && !late.has(instanceId);
        const slug = account?.model ?? (p.driver === "codex" ? "sample" : "sonnet");
        return { ...p, instanceId, installed: true, status: ready ? "ready" : "warning",
          auth: { status: ready ? "authenticated" : "unauthenticated" },
          models: [{ slug, name: slug, isCustom: false, capabilities: null }] };
      });
    return read({ providers }).instances;
  },
  async recheckProvider(_, instanceId) {
    rechecks.push(instanceId);
    await new Promise(resolve => setImmediate(resolve));
    late.delete(instanceId);
  },
}));
// oxlint-disable-next-line anti-slop/no-module-mocking -- simulate native project ownership and projection without calling a model.
vi.mock("../lab/t3/runtime.mjs", () => ({
  async openT3({ live, onEvent }) {
    const { cwd } = await live.startServer();
    const projectId = basename(root) + "-" + basename(cwd);
    live.onProject?.(projectId);
    const t3ThreadId = "native-" + projectId;
    return {
      close() {}, scope() { return { projectId, t3ThreadId, threadId: bot.threadId }; },
      async resume(threadId) {
        const saved = live.resume.registry.lookup(threadId);
        if (saved && saved.projectId !== projectId) throw new Error("Unexpected T3 resume scope");
        return this.scope();
      },
      async send(input) {
        const { messageId, threadId, engine: providerInstanceId, model } = input;
        live.select({ instanceId: providerInstanceId, model });
        const { pickup } = await live.startServer();
        const { text } = await live.prepare(input);
        const instructions = pickup(text);
        live.resume.registry.bind(this.scope());
        const marker = readFileSync(join(cwd, "marker"), "utf8");
        runs.push({ providerInstanceId, home: settings()[providerInstanceId].config.homePath, marker, instructions });
        const scope = { ...this.scope(), messageId, runId: messageId, t3MessageId: messageId, attemptId: messageId, attemptOrdinal: 1 };
        const row = { id: messageId, rootNodeId: messageId, providerInstanceId, status: "completed" };
        complete = () => {
          live.onProjection({
            run: { ...row, threadId: t3ThreadId, userMessageId: messageId, activeAttemptId: messageId },
            attempt: { ...row, runId: messageId, attemptOrdinal: 1 }, items: [],
          }, scope);
          onEvent({ ...scope, threadId, type: "done", text: "Answer in " + marker });
        };
        if (messageId === "queued") return { runId: messageId, delivery: "queued" };
        if (messageId !== "hold") complete();
        else interrupt = () => onEvent({ ...scope, threadId, type: "error", text: "Engine exited", connectionLost: true });
        return { runId: messageId, delivery: "started" };
      },
    };
  },
}));

function open() {
  return createApp({ root, restoreAccounts() {}, lookup: () => ({ ...bot }),
    claudeAccounts: () => claude, codexAccounts: () => codex, reach: engine => reach(engine),
    copiedHistory: () => [{ id: "old", at: 1, role: "bot", kind: "text", text: "Saved" }],
    pick: (id, choice) => Object.assign(bot, modelPickPatch(bot, choice)),
    started(_, id, source, event) { bot.busy = true; starts.push(event.providerInstanceId); },
    settled() { bot.busy = false; applyPendingModel(bot); }, context: () => "", pin() {} });
}
beforeEach(() => {
  root = mkdtempSync(join(testHome(), "open-"));
  for (const name of ["A", "B", "workspace"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "marker"), name);
  }
  codex = { main: "codex", accounts: [{ id: "codex", ready: true }] };
  claude = { main: "claude", accounts: [{ id: "claude", ready: false }], order: [] };
  bot = { id: "bot", threadId: "thread", name: "Demo", cwd: join(root, "A"), modelSelection: { instanceId: "codex", model: "sample" } };
  runs = [];
  engines = [];
  starts = [];
  late = new Set();
  rechecks = [];
  reach = vi.fn();
  app = open();
});
afterEach(async () => { await app.close(); });

async function call(path, body, method = body ? "POST" : "GET") {
  const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { headers: {}, method });
  const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(data) { this.body = JSON.parse(data); } };
  await app.handle(req, res, new URL("/api/t3/" + path, "http://localhost"), "desktop");
  return res;
}
const send = sendId => call("bots/bot/messages", { threadId: "thread", sendId, text: "Read marker" });
const view = async () => (await call("bots?botId=bot")).body.bots?.[0];
const pickClaude = () => call("bots/bot", { modelSelection: { instanceId: "claudeAgent", model: "sonnet" } }, "PATCH");

it("releases a lost reply and routes the same chat through the replacement engine and its updated accounts", async () => {
  const settingsFor = providers.providerSettings;
  const release = vi.fn();
  const spy = vi.spyOn(providers, "providerSettings").mockImplementationOnce((...args) => {
    const connect = settingsFor(...args);
    return server => {
      const api = connect(server);
      const retain = api.retain;
      api.retain = id => {
        const done = retain(id);
        return () => { done(); release(id); };
      };
      return api;
    };
  });
  try {
    expect((await send("hold")).status).toBe(200);
    expect((await view()).busy).toBe(true);
    engines[0].resolve();
    await engines[0].promise;
    expect(release).toHaveBeenCalledWith("codex");
    interrupt();
    const next = { id: "acct_two", home: join(root, "second"), ready: true };
    codex = { main: next.id, accounts: [next] };
    expect((await send("after")).status).toBe(200);
    expect(runs.at(-1)).toMatchObject({ providerInstanceId: next.id, home: next.home });
    claude.accounts.push({ id: "acct_added", ready: true, home: join(root, "added") });
    expect((await call("instances")).body.instances.find(p => p.instanceId === "claudeAgent")?.snapshot.authenticated).toBe(true);
    expect((await pickClaude()).status).toBe(200);
    expect((await send("added")).status).toBe(200);
    expect(starts).toEqual(["codex", next.id, "acct_added"]);
    expect(engines).toHaveLength(2);
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
});

it("uses the selected Codex home and reports its actual account even after Main changes", async () => {
  const main = { id: "acct_second", home: join(root, "second"), ready: true };
  codex.accounts.push(main);
  codex.main = main.id;
  expect((await send("first")).status).toBe(200);
  codex.main = "codex";
  expect((await view()).trialAccountId).toBe(main.id);
  expect((await send("second")).status).toBe(200);
  expect(runs.map(row => row.home)).toEqual([main.home, undefined]);
  expect(starts).toEqual([main.id, "codex"]);
});
it.each([["missing", "sonnet"], ["codex", "gone"]])("keeps an unavailable %s pin until a deliberate new pick", async (instanceId, model) => {
  bot.modelSelection = { instanceId, model, mode: "pinned" };
  expect((await send("wrong")).status).toBeGreaterThanOrEqual(400);
  expect(runs).toHaveLength(0);
  expect((await view()).modelSelection).toMatchObject({ instanceId, model });
});
it("rejects a model retired after the picker was opened, even on the same sign-in", async () => {
  await call("instances");
  codex.accounts[0].model = "new";
  expect((await send("retired")).status).toBeGreaterThanOrEqual(400);
  expect(runs).toHaveLength(0);
});
it("reads while signed out, sends after sign-in and keeps history on removal", async () => {
  codex.accounts[0].ready = false;
  expect((await view())?.messages[0].text).toBe("Saved");
  expect((await call("instances")).body.instances).toContainEqual(expect.objectContaining({
    instanceId: "codex", snapshot: expect.objectContaining({ authenticated: false }),
  }));
  codex.accounts[0].ready = true;
  expect((await send("signed")).status).toBe(200);
  codex.accounts = [];
  claude.accounts[0].ready = true;
  await app.close();
  app = open();
  expect((await view()).messages.at(-1).text).toBe("Answer in A");
  expect((await send("removed")).status).toBeGreaterThanOrEqual(400);
  expect((await pickClaude()).status).toBe(200);
  expect((await send("replacement")).status).toBe(200);
  expect(starts).toEqual(["codex", "claudeAgent"]);
});
it("opens the chat of an engine that signed in after another one was already listed", async () => {
  await call("instances");
  bot.modelSelection = { instanceId: "claude", model: "sonnet" };
  expect((await call("screen?botId=bot&chatId=thread")).body).toEqual({ unavailable: true });
  claude.accounts[0].ready = true;
  expect((await call("screen?botId=bot&chatId=thread&recheck=1")).body.url).toMatch(/^\/api\/t3\/screen\/bot\//);
  expect(rechecks).toEqual([]);
});
it("asks an app that gave no answer again, before its chat opens and before a message goes out", async () => {
  const [account] = codex.accounts;
  const answers = () => Object.assign(account, { ready: true, unanswered: false });
  const falls = () => Object.assign(account, { ready: false, unanswered: true });
  falls();
  expect((await call("screen?botId=bot&chatId=thread")).body).toEqual({ unavailable: true });
  expect(reach).not.toHaveBeenCalled();
  expect((await call("screen?botId=bot&chatId=thread&recheck=1")).body).toEqual({ unavailable: true });
  expect(reach.mock.calls).toEqual([["codex"]]);
  expect(await send("early")).toMatchObject({ status: 409, body: { error: "This account or model is unavailable right now. Try again." } });
  expect(runs).toHaveLength(0);

  reach = vi.fn(answers);
  expect((await send("first")).status).toBe(200);
  expect(reach).toHaveBeenCalledWith("codex");
  falls();
  expect((await call("screen?botId=bot&chatId=thread&recheck=1")).body.url).toMatch(/^\/api\/t3\/screen\/bot\//);
  expect(starts).toEqual(["codex"]);

  Object.assign(account, { ready: false, unanswered: false });
  reach = vi.fn();
  expect(await send("signed-out")).toMatchObject({ status: 409, body: { error: "Sign in again in Settings > Connections" } });
});
it("checks an engine that ran out of time once more, for its page and for a message", async () => {
  claude.accounts[0].ready = true;
  bot.modelSelection = { instanceId: "claude", model: "sonnet" };
  late.add("claudeAgent");
  expect((await call("screen?botId=bot&chatId=thread")).body).toEqual({ unavailable: true });
  expect(rechecks).toEqual([]);
  expect((await call("screen?botId=bot&chatId=thread&recheck=1")).body.url).toMatch(/^\/api\/t3\/screen\/bot\//);
  expect(rechecks).toEqual(["claudeAgent"]);
  late.add("claudeAgent");
  expect((await send("first")).status).toBe(200);
  expect(rechecks).toEqual(["claudeAgent", "claudeAgent"]);
  expect(starts).toEqual(["claudeAgent"]);
});
it("adds a signed-in Claude account to the running picker without ending a reply", async () => {
  expect((await send("hold")).status).toBe(200);
  claude.accounts.push({ id: "acct_new", ready: true, home: join(root, "other") });
  codex.accounts = [];
  const { instances } = (await call("instances")).body;
  expect(instances.find(p => p.instanceId === "codex")?.snapshot.authenticated).toBe(false);
  expect(settings().codex.enabled).toBe(true);
  expect(instances.find(p => p.instanceId === "claudeAgent")?.snapshot.authenticated).toBe(true);
  expect((await view()).busy).toBe(true);
  complete();
  expect((await view()).messages.at(-1).text).toBe("Answer in A");
  expect((await pickClaude()).status).toBe(200);
  expect(settings().codex.enabled).toBe(false);
  expect((await send("new-account")).status).toBe(200);
  expect(runs.at(-1).providerInstanceId).toBe("acct_new");
});
it("holds the shared model pick through a running turn and applies it to other tasks", async () => {
  claude.accounts[0].ready = true;
  await send("hold");
  expect((await pickClaude()).status).toBe(200);
  expect(bot.modelSelection.instanceId).toBe("codex");
  expect(bot.pendingModelSelection?.instanceId).toBe("claude");
  const first = complete;
  const queued = await call("bots/bot/messages", { threadId: "thread", sendId: "queued", text: "Next", deliver: "after" });
  expect(queued.body.queued).toBe(true);
  expect((await view()).trialAccountId).toBe("codex");
  first();
  expect((await view()).trialAccountId).toBe("claudeAgent");
  complete();
  expect(starts).toEqual(["codex", "claudeAgent"]);
  expect(bot.modelSelection.instanceId).toBe("claude");
  await app.close();
  app = open();
  bot.threadId = "other";
  expect((await view()).modelSelection.instanceId).toBe("claudeAgent");
});
it("lets a reply finish in its original folder before the next send", async () => {
  expect((await send("hold")).status).toBe(200);
  bot.cwd = join(root, "B");
  const next = send("next");
  await new Promise(resolve => setImmediate(resolve));
  expect(runs).toHaveLength(1);
  complete();
  expect((await next).status).toBe(200);
  expect(runs.map(row => row.marker)).toEqual(["A", "B"]);
});
it("follows a changed and cleared project before the first turn", async () => {
  await view();
  bot.cwd = join(root, "B");
  await view();
  bot.cwd = join(root, "workspace");
  expect((await send("first")).status).toBe(200);
  expect(runs[0].marker).toBe("workspace");
});
it("rebases a seeded Preview workspace without resuming the source project's thread", async () => {
  await app.close();
  const home = root;
  root = join(home, ".orbit");
  bot.cwd = join(root, "workspace");
  mkdirSync(bot.cwd, { recursive: true });
  writeFileSync(join(bot.cwd, "marker"), "source");
  app = open();
  expect((await send("source")).status).toBe(200);
  await app.close();
  const profile = join(home, "preview");
  mkdirSync(profile);
  await seedPreview(home, profile);
  root = join(profile, "data");
  bot.cwd = join(root, "workspace");
  writeFileSync(join(bot.cwd, "marker"), "copy");
  app = open();
  expect((await send("copy")).status).toBe(200);
  expect(runs.at(-1)).toMatchObject({ marker: "copy", instructions: expect.stringContaining("Answer in source") });
  expect((await view()).messages.at(-1).text).toBe("Answer in copy");
});
it("hands history to a new project and clears it back to the workspace across reopen", async () => {
  expect((await send("first")).status).toBe(200);
  bot.cwd = join(root, "B");
  expect((await send("second")).status).toBe(200);
  expect(runs[1].instructions).toContain("Answer in A");
  await app.close();
  bot.cwd = join(root, "workspace");
  app = open();
  expect((await send("third")).status).toBe(200);
  expect(runs.map(row => row.marker)).toEqual(["A", "B", "workspace"]);
  expect((await view()).messages.filter(row => row.role === "bot").map(row => row.text))
    .toEqual(["Saved", "Answer in A", "Answer in B", "Answer in workspace"]);
});
