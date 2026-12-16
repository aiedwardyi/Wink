import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import type * as Drafts from "../../../src/lib/drafts.ts";
import { catalog } from "../live/models.mjs";
import { scratch } from "../runtime/release.mjs";
import { startBridge } from "./bridge.ts";
import { createConnection } from "./connect.ts";
import { eventFixture } from "./fixture.ts";
import type * as Recovery from "./reclaim.ts";

const key = "bot:trial-bot:trial-thread";
const threadId = "trial-thread";
const path = "/api/threads/trial-thread/drafts";
const first = { id: "one", sendId: "held", text: "Check the draft." };
const second = { id: "two", sendId: "cancelled", text: "Check the draft." };

class Tab extends Map<string, string> {
  writable = true;
  getItem(key: string) { return this.get(key) ?? null; }
  setItem(key: string, value: string) { if (this.writable) this.set(key, value); }
  removeItem(key: string) { this.delete(key); }
  get length() { return this.size; }
  key(index: number) { return [...this.keys()][index] ?? null; }
}

const code = buildSync({
  stdin: { contents: `
    import "./lab/t3/chat/storage.ts";
    export * from "./src/lib/drafts.ts";
    export * from "./lab/t3/chat/reclaim.ts";
  `, resolveDir: process.cwd() },
  bundle: true, write: false, packages: "external", platform: "node", format: "cjs",
}).outputFiles[0].text;

function open(tab = new Tab(), connected: unknown = true) {
  const calls: string[] = [];
  const acks: string[][] = [];
  const bridge = {
    drafts: [first, second],
    async get() { return Response.json({ drafts: bridge.drafts }); },
    async ack() { return Response.json({ acknowledged: acks.at(-1) }); },
  };
  const page = {
    sessionStorage: tab, __winkT3Connected: connected, crypto, performance, Response, Headers,
    module: { exports: {} }, require: createRequire(import.meta.url),
    async fetch(url: string, init?: RequestInit) {
      calls.push(url);
      if (url === path && !init?.method) return bridge.get();
      if (url === path + "/ack" && init?.method === "POST") {
        acks.push(JSON.parse(String(init.body)).ids);
        return bridge.ack();
      }
      throw new Error("Unexpected request");
    },
  };
  runInNewContext(code, { ...page, window: page, get localStorage() { return Reflect.get(page, "localStorage"); } });
  const ui = page.module.exports as typeof Drafts & typeof Recovery;
  return { tab, ui, page, bridge, calls, acks, rows: () => ui.failedComposerSends(key) };
}

test("an interrupted post cannot auto-send on live reload", () => {
  const { tab, ui } = open();
  ui.keepUnconfirmedSend(key, {
    sendId: first.sendId, text: first.text, requestText: first.text, threadId, sending: { botId: "trial-bot" },
  });
  assert.equal(open(tab).ui.unconfirmedSends().length, 0);
});

test("a queued receipt and its interrupted POST never show two copies", async () => {
  const { tab, ui } = open();
  ui.keepUnconfirmedSend(key, {
    sendId: first.sendId, text: first.text, requestText: first.text, threadId, sending: { botId: "trial-bot" },
  });
  const reload = open(tab);
  reload.bridge.drafts = [];
  await reload.ui.reclaim([{ sendId: first.sendId }]);
  assert.equal(reload.rows().length, 0);
  reload.bridge.drafts = [first];
  await reload.ui.reclaim();
  assert.equal(reload.ui.storedDraft(key), first.text);
  assert.equal(reload.rows().length, 0);
});

test("a cancellation during a pending POST is durable before the POST settles", async () => {
  const { tab, ui, bridge } = open();
  ui.keepUnconfirmedSend(key, {
    sendId: first.sendId, text: first.text, requestText: first.text, threadId, sending: { botId: "trial-bot" },
  });
  bridge.drafts = [first];
  await ui.reclaim();
  const reload = open(tab);
  assert.equal(reload.ui.storedDraft(key), first.text);
  assert.equal(reload.rows().length, 0);
});

test("live Stop and separately cancelled sends use only the assigned page's GET", { timeout: 2000 }, async () => {
  const { ui, bridge, calls, acks, rows } = open();
  const other = { ...first, text: "Other page" };
  const acknowledged = () => new Promise<void>(resolve => {
    bridge.ack = async () => {
      resolve();
      return Response.json({ acknowledged: acks.at(-1) });
    };
  });
  bridge.drafts = [first];
  const held = acknowledged();
  const stopped = await ui.controlResponse(Response.json({ stopped: true, returned: [first, other] }));
  assert.deepEqual(await stopped.json(), { stopped: true });
  await held;
  bridge.drafts = [second];
  const separate = acknowledged();
  const cancelled = await ui.controlResponse(Response.json({ cancelled: true, send: second }));
  assert.deepEqual(await cancelled.json(), { cancelled: true });
  await separate;
  assert.equal(ui.storedDraft(key), first.text);
  assert.equal(rows().length, 1);
  assert.deepEqual(acks, [["one"], ["two"]]);
  assert.deepEqual(calls, [path, path + "/ack", path, path + "/ack"]);
  const scripted = open(new Tab(), false);
  const response = Response.json({ stopped: true, returned: [first] });
  assert.equal(await scripted.ui.controlResponse(response), response);
  assert.deepEqual(scripted.calls, []);
});

test("only the parent boolean enables recovery", async () => {
  for (const flag of [false, "true", 1, null]) {
    const { ui, calls } = open(new Tab(), flag);
    await ui.reclaim();
    assert.deepEqual(calls, []);
  }
});

test("same text from distinct cancellations returns in order with fresh retry identity", async () => {
  const { ui, tab, calls, acks, rows } = open();
  await ui.reclaim();
  assert.deepEqual(calls, [path, path + "/ack"]);
  assert.deepEqual(acks, [["one", "two"]]);
  assert.equal(ui.storedDraft(key), first.text);
  assert.equal(ui.restoredSendId(key), undefined);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].requestText, second.text);
  assert.notEqual(rows()[0].sendId, second.sendId);
  assert.equal(open(tab).rows()[0].sendId, rows()[0].sendId);
});

test("a lost ack and reload cannot revive edits or dismissed rows", async () => {
  const { ui, tab, bridge, rows } = open();
  bridge.ack = async () => { throw new Error("lost"); };
  await ui.reclaim();
  ui.restoreComposerDraft(key, { text: "Edited", attachments: [] });
  ui.forgetFailedComposerSend(key, rows()[0].id);
  const reload = open(tab);
  await reload.ui.reclaim();
  assert.equal(reload.ui.storedDraft(key), "Edited");
  assert.equal(reload.rows().length, 0);
  assert.deepEqual(reload.acks, [["one", "two"]]);
});

test("a draft typed while GET is in flight stays separate from both recovered rows", async () => {
  const { ui, bridge, rows, acks } = open();
  bridge.get = async () => {
    ui.restoreComposerDraft(key, { text: "  ", attachments: [] });
    return Response.json({ drafts: [first, second] });
  };
  await Promise.all([ui.reclaim(), ui.reclaim()]);
  assert.equal(ui.storedDraft(key), "  ");
  assert.equal(rows().length, 2);
  assert.notEqual(rows()[0].sendId, rows()[1].sendId);
  assert.deepEqual(acks, [["one", "two"]]);
});

test("a damaged tab record cannot be overwritten or used as a receipt", async () => {
  const tab = new Tab();
  tab.setItem("wink-t3-lab-connected", "{");
  const { ui, acks } = open(tab);
  await ui.reclaim();
  assert.equal(tab.getItem("wink-t3-lab-connected"), "{");
  assert.deepEqual(acks, []);
});

test("a failed send already in the composer keeps its identity through reload until cancellation", async () => {
  const { ui, tab } = open();
  ui.recoverFailedComposerSend({
    draftId: key, revision: 0, sendId: first.sendId, text: first.text, requestText: first.text, threadId, attachments: [],
  });
  const reload = open(tab);
  reload.bridge.drafts = [first];
  await reload.ui.reclaim();
  assert.equal(reload.ui.storedDraft(key), first.text);
  assert.equal(reload.ui.restoredSendId(key), undefined);
  assert.equal(reload.rows().length, 0);
});

test("a silent storage failure leaves the bridge copy unacknowledged", async () => {
  const { ui, tab, acks } = open();
  tab.writable = false;
  await ui.reclaim();
  await ui.reclaim();
  assert.deepEqual(acks, []);
  tab.writable = true;
  const reload = open(tab);
  await reload.ui.reclaim();
  assert.deepEqual(reload.acks, [["one", "two"]]);
});

test("unscoped, conflicting or refused responses cannot populate the composer", async () => {
  for (const response of [
    Response.json({ drafts: [{ ...first, clientId: "other" }] }),
    Response.json({ drafts: [first, { ...second, id: first.id }] }),
    Response.json({ drafts: [first, { ...second, sendId: first.sendId }] }),
    Response.json({ drafts: [first] }, { status: 403 }),
  ]) {
    const { ui, bridge, acks, rows } = open();
    bridge.get = async () => response;
    await ui.reclaim();
    assert.equal(ui.storedDraft(key), "");
    assert.equal(rows().length, 0);
    assert.deepEqual(acks, []);
  }
});

test("the scripted comparison retains its original draft and pending behavior", () => {
  const { tab, ui } = open(new Tab(), false);
  ui.restoreComposerDraft(key, { text: "Typed", attachments: [] });
  ui.keepUnconfirmedSend(key, {
    sendId: second.sendId, text: second.text, requestText: second.text, threadId, sending: { botId: "trial-bot" },
  });
  const reload = open(tab, false);
  assert.equal(reload.ui.storedDraft(key), "Typed");
  assert.equal(reload.ui.unconfirmedSends().length, 1);
});

test("the live bridge returns each held send only to its own reloaded page", async t => {
  const root = mkdtempSync(join(scratch, "reclaim-"));
  const fixture = eventFixture();
  const connection = createConnection({
    root, session: { sessionId: "session", ownerId: "owner", actorId: "owner" },
    instances: catalog([{ instanceId: "local", driver: "codex", installed: true, enabled: true,
      status: "ready", auth: { status: "authenticated" },
      models: [{ slug: "sample", name: "Sample", isCustom: false, capabilities: null }] }]),
    selection: { instanceId: "local", model: "sample" },
    clientIdForPage: page => page === "left" || page === "right" ? page : undefined,
    loadBot: scope => ({ id: scope.botId, ownerId: scope.ownerId, name: "Sample" }),
    loadMemory: () => [],
    loadMembership: scope => ({ ...scope, allowed: true }),
    command: async () => { throw new Error("Unexpected command"); },
    openRuntime: async input => ({ ...await fixture.open(input), scope: () => undefined }),
  });
  const bridge = await startBridge(connection.openRuntime, new Map(), connection.chatOptions);
  t.after(async () => {
    await bridge.close();
    rmSync(root, { recursive: true });
  });
  const route = (page: string) => (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", bridge.origin);
    headers.set("x-trial", bridge.token);
    headers.set("x-trial-page", page);
    return fetch(bridge.origin + url, { ...init, headers });
  };
  const send = (page: string, sendId: string) => route(page)("/api/bots/trial-bot/messages", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId, sendId, text: sendId, deliver: "after" }),
  });
  assert.equal((await send("left", "active")).status, 200);
  fixture.send = async input => ({ runId: "run-" + input.messageId, delivery: "queued" });
  assert.equal((await send("left", "mine")).status, 200);
  assert.equal((await send("right", "theirs")).status, 200);
  fixture.stop = async () => ["mine", "theirs"];
  const stop = await route("left")("/api/bots/trial-bot/interrupt", {
    method: "POST", headers: { "content-type": "application/json", "x-trial-message": "active" },
  });
  assert.equal(stop.status, 200);
  for (const [client, text] of [["unassigned", ""], ["left", "mine"], ["right", "theirs"]]) {
    const { page, ui, rows } = open();
    page.fetch = route(client);
    await ui.reclaim();
    assert.equal(ui.storedDraft(key), text);
    assert.equal(rows().length, 0);
    if (text) assert.deepEqual(await (await page.fetch(path)).json(), { drafts: [] });
  }
  assert.equal(fixture.calls.length, 3);
});
