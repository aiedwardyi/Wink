import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants, existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { testHome } from "../server/testing/test-home.ts";
import { deliverMailboxOutbox } from "./mailbox-outbox.mjs";
import { blockedQuestion, createPaneRuns } from "./pane-runs.mjs";
import { mailboxGrant } from "./terminal-mailbox.mjs";

const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
});

async function fixture(status = 200, answer = {}, whole = () => true) {
  const profile = await fs.mkdtemp(path.join(testHome(), "outbox-"));
  const dir = path.join(profile, "mailbox-outbox");
  await fs.mkdir(dir);
  const posts = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    posts.push(JSON.parse(text));
    const body = JSON.stringify(answer);
    res.writeHead(status, { "Content-Length": body.length }).end(whole() ? body : body.slice(0, 10));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const url = `http://127.0.0.1:${server.address().port}`;
  const entry = at => ({ url, headers: { authorization: "Bearer throwaway", "x-orbit-pane": "pane", "x-orbit-bot": "bot", "x-orbit-teacher": "bot" }, payload: { messageId: randomUUID(), sentAt: at, queued: true, text: "finished", kind: "report" } });
  const write = async (at, value = entry(at)) => {
    const file = path.join(dir, `${at}-${randomUUID()}.json`);
    await fs.writeFile(file, JSON.stringify(value));
    return file;
  };
  return { profile, dir, posts, url, entry, write };
}

const read = name => readFileSync(new URL(name, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const main = read("./main.mjs");
const secret = "a".repeat(64);
const headersFor = (pane, bot) => ({ authorization: "Bearer " + mailboxGrant(secret, pane, bot, bot), "x-orbit-pane": pane, "x-orbit-bot": bot, "x-orbit-teacher": bot });
const payload = () => ({ kind: "report", messageId: randomUUID(), sentAt: Date.now(), text: "DONE W1 branch=x sha=y dirty=no\nChecked the summary" });

it("delivers a queued report after the mailbox recovers without restarting", async ({ onTestFinished }) => {
  onTestFinished(() => vi.useRealTimers());
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const profile = await fs.mkdtemp(path.join(testHome(), "outbox-"));
  const outbox = read("./mailbox-outbox.mjs");
  const received = [];
  let available = false, reply;
  const fetch = async (_, init) => {
    if (!available) throw Error("unavailable");
    received.push(JSON.parse(init.body).messageId);
    return Response.json({ ok: true });
  };
  const drain = runInNewContext(outbox.slice(outbox.indexOf("const elapsed"), outbox.indexOf("export function deliverMailboxOutbox")) + "\ndrain", {
    process: { platform: process.platform }, fs, path, constants, performance, AbortSignal, fetch, blockedQuestion,
    parentPort: { once: (_, done) => { reply = done; }, postMessage: () => reply(true) },
  });
  const block = main.slice(main.indexOf('    const mailboxUrl = `http://127.0.0.1:${app.isPackaged'), main.indexOf("  // The companion the user left on"));
  const boot = block.slice(0, block.lastIndexOf("\n  }")).replace("void takeWorkers();", "return takeWorkers();");
  const url = "http://127.0.0.1:8999";
  const deliverMailboxOutbox = vi.fn((folder, target) => drain(folder, target, 10_000));
  let pending = Promise.resolve();
  await runInNewContext("(async () => {" + boot + "})()", {
    app: { isPackaged: true, getPath: () => profile }, SERVER_PORT: 8999, serverReady: true, terminalBridgeAccess: null, deliverMailboxOutbox,
    paneRuns: { restarted: () => new Map() }, recoverWorkers: async () => {}, adoptWorkers: async ({ recover }) => recover(new Map()),
    workerHost: { onDisconnect() {} }, terminalHost: { shareOpen() {} }, paneBotNames() {}, paneMailbox() {}, postPaneNote() {},
    fs: { promises: fs }, path, quitting: false, slog(error) { throw error; },
    setInterval: (check, ms) => setInterval(() => { pending = pending.then(check); }, ms),
  });
  expect(deliverMailboxOutbox).toHaveBeenCalledTimes(2);
  const note = payload(), headers = headersFor(randomUUID(), "bot"), dir = path.join(profile, "mailbox-outbox");
  const file = path.join(dir, note.sentAt + "-" + note.messageId + ".json");
  await fetch(url, { headers, body: JSON.stringify(note) }).catch(async () => {
    await fs.mkdir(dir);
    await fs.writeFile(file, JSON.stringify({ url, headers, payload: { ...note, queued: true } }));
  });
  expect(existsSync(file)).toBe(true);
  available = true;
  await vi.advanceTimersByTimeAsync(300_000);
  await pending;
  const beforeManualDrain = { received: [...received], pending: existsSync(file) };
  await deliverMailboxOutbox(profile, url);
  expect(received).toEqual([note.messageId]);
  expect(beforeManualDrain).toEqual({ received: [note.messageId], pending: false });
});

it("leaves the rest of a busy week for the next delivery, including older timestamps", async () => {
  const f = await fixture();
  const now = Date.now();
  await f.write(now - 8 * 86_400_000);
  for (let index = 0; index < 503; index++) await f.write(now - index);
  const result = await deliverMailboxOutbox(f.profile, f.url);
  expect(result.delivered).toBe(500);
  expect(f.posts).toHaveLength(500);
  expect(f.posts.every(post => post.sentAt > now - 503)).toBe(true);
  expect((await fs.readdir(f.dir)).filter(file => file.endsWith(".json"))).toHaveLength(4);
  expect((await deliverMailboxOutbox(f.profile, f.url)).delivered).toBe(4);
  expect(f.posts.some(post => post.sentAt === now - 8 * 86_400_000)).toBe(true);
  expect((await fs.readdir(f.dir)).filter(file => file.endsWith(".json"))).toEqual([]);
}, 30_000);

it("replays a signed helper exit once without retiring a pane or sending a report", async () => {
  const f = await fixture();
  const payload = { run: randomUUID(), event: "exit", code: 7 };
  const headers = { ...f.entry(Date.now()).headers, "X-Orbit-Helper": "1" };
  await f.write(Date.now(), { url: f.url, payload, headers });
  const delivery = await deliverMailboxOutbox(f.profile, f.url);
  expect(delivery.delivered).toBe(1);
  expect(delivery.reports).toEqual([]);
  expect((await deliverMailboxOutbox(f.profile, f.url)).delivered).toBe(0);
  expect(f.posts).toEqual([payload]);
});

it("replays a short helper's unconfirmed start before its exit", async () => {
  const f = await fixture();
  const payload = { run: randomUUID(), event: "exit", code: 0 };
  const headers = { ...f.entry(Date.now()).headers, "X-Orbit-Helper": "1" };
  await f.write(Date.now(), { url: f.url, payload, headers, retryStart: true });
  expect((await deliverMailboxOutbox(f.profile, f.url)).delivered).toBe(1);
  expect(f.posts).toEqual([{ run: payload.run, event: "start" }, payload]);
  expect((await deliverMailboxOutbox(f.profile, f.url)).delivered).toBe(0);
});

it("keeps unacknowledged entries and their IDs for the next delivery", async () => {
  const f = await fixture(503);
  const file = await f.write(Date.now());
  const before = await fs.readFile(file, "utf8");
  expect((await deliverMailboxOutbox(f.profile, f.url)).delivered).toBe(0);
  expect(await fs.readFile(file, "utf8")).toBe(before);
});

it("retires only the acknowledged prior report before worker recovery", async () => {
  const f = await fixture();
  const ledger = path.join(f.profile, "pane-runs.json");
  await fs.writeFile(ledger, JSON.stringify([
    { id: "pane", botId: "bot", teacher: "bot", state: "running" },
    { id: "other", botId: "bot", teacher: "bot", state: "running" },
  ]));
  await f.write(Date.now());
  const runs = createPaneRuns(ledger);
  await deliverMailboxOutbox(f.profile, f.url, runs);
  expect(runs.restarted().get("bot").map(run => run.id)).toEqual(["other"]);
  expect(createPaneRuns(ledger).restarted().get("bot").map(run => run.id)).toEqual(["other"]);
});

it("keeps a prior helper and its question when a queued BLOCKED report arrives", async () => {
  const f = await fixture();
  const ledger = path.join(f.profile, "pane-runs.json");
  await fs.writeFile(ledger, JSON.stringify([{ id: "pane", botId: "bot", state: "running" }]));
  const entry = f.entry(Date.now());
  entry.payload.text = "BLOCKED Which folder?";
  await f.write(Date.now(), entry);
  const runs = createPaneRuns(ledger);
  const result = await deliverMailboxOutbox(f.profile, f.url, runs);
  expect(result.delivered).toBe(1);
  expect(result.reports).toEqual([]);
  for (const records of [runs, createPaneRuns(ledger)]) {
    expect(records.restarted().get("bot")).toMatchObject([{ id: "pane", blocked: "Which folder?" }]);
  }
});

it.each([
  ["DONE Shipped it", { state: "reported", doneReported: true, done: true }],
  ["BLOCKED Which folder?", { state: "running", blocked: "Which folder?" }],
])("records a queued %s on a helper whose host cannot be asked yet", async (text, saved) => {
  const f = await fixture();
  const ledger = path.join(f.profile, "pane-runs.json");
  await fs.writeFile(ledger, JSON.stringify([{ id: "pane", botId: "bot", state: "running" }]));
  const entry = f.entry(Date.now());
  entry.payload.text = text;
  await f.write(Date.now(), entry);
  const runs = createPaneRuns(ledger);
  runs.held("pane");
  expect((await deliverMailboxOutbox(f.profile, f.url, runs)).delivered).toBe(1);
  expect(createPaneRuns(ledger).left()).toMatchObject([{ id: "pane", ...saved }]);
});

it.each(["DONE First task", "FAIL First task", "BLOCKED Which folder?"])("leaves a helper on its next task when an old %s arrives late", async text => {
  for (const held of [true, false]) {
    const f = await fixture(200, { ok: true, id: "note", historical: true });
    const ledger = path.join(f.profile, "pane-runs.json");
    await fs.writeFile(ledger, JSON.stringify([{ id: "pane", botId: "bot", state: "running" }]));
    const entry = f.entry(Date.now());
    entry.payload.text = text;
    await f.write(Date.now(), entry);
    const runs = createPaneRuns(ledger);
    if (held) runs.held("pane");
    const before = createPaneRuns(ledger).left();
    expect(await deliverMailboxOutbox(f.profile, f.url, runs)).toEqual({ delivered: 1, reports: [], pendingReports: [], unreadable: false });
    expect(createPaneRuns(ledger).left()).toEqual(before);
    expect((await fs.readdir(f.dir)).filter(file => file.endsWith(".json"))).toEqual([]);
  }
});

it("tells an old report again when the reply that calls it old was cut short", async () => {
  let whole = false;
  const f = await fixture(200, { ok: true, id: "note", historical: true }, () => whole);
  const ledger = path.join(f.profile, "pane-runs.json");
  await fs.writeFile(ledger, JSON.stringify([{ id: "pane", botId: "bot", state: "running" }]));
  await f.write(Date.now());
  const runs = createPaneRuns(ledger);
  const before = createPaneRuns(ledger).left();
  for (const delivered of [0, 1]) {
    expect((await deliverMailboxOutbox(f.profile, f.url, runs)).delivered).toBe(delivered);
    expect(createPaneRuns(ledger).left()).toEqual(before);
    whole = true;
  }
  expect((await fs.readdir(f.dir)).filter(file => file.endsWith(".json"))).toEqual([]);
});

it("delivers after a sender crash leaves a fresh lock file", async () => {
  const f = await fixture();
  await f.write(Date.now());
  await fs.writeFile(path.join(f.profile, "mailbox-outbox.lock"), "");
  expect((await deliverMailboxOutbox(f.profile, f.url)).delivered).toBe(1);
  expect(f.posts).toHaveLength(1);
});

it.skipIf(process.platform !== "win32")("waits for a live sender's Windows sharing lock", async () => {
  const f = await fixture();
  await f.write(Date.now());
  const file = path.join(f.profile, "mailbox-outbox.lock").replaceAll("'", "''");
  const script = `$lock = [IO.File]::Open('${file}', [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None); [Console]::Out.WriteLine('locked'); [void][Console]::In.ReadLine(); $lock.Dispose()`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise(resolve => child.once("close", resolve));
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  const ready = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => reject(new Error(errors || "sender exited before locking")));
    child.stdout.on("data", chunk => { if (String(chunk).includes("locked")) resolve(); });
  });
  try {
    await ready;
    expect(await deliverMailboxOutbox(f.profile, f.url, undefined, { budgetMs: 200 })).toMatchObject({ delivered: 0, unreadable: true });
    expect(f.posts).toEqual([]);
    const delivering = deliverMailboxOutbox(f.profile, f.url);
    child.stdin.end("release\n");
    await exited;
    expect((await delivering).delivered).toBe(1);
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end("release\n");
    await exited;
  }
});

it("does nothing on an absent outbox and rejects remote drain destinations", async () => {
  const profile = await fs.mkdtemp(path.join(testHome(), "empty-outbox-"));
  expect((await deliverMailboxOutbox(profile, "http://127.0.0.1:1")).delivered).toBe(0);
  expect(await fs.readdir(profile)).toEqual([]);
  await expect(deliverMailboxOutbox(profile, "https://example.com")).rejects.toThrow();
});

it("does not follow symlinks, malformed entries or HTTP redirects with pane credentials", async () => {
  const f = await fixture(302);
  const outside = path.join(f.profile, "outside.json");
  await fs.writeFile(outside, JSON.stringify(f.entry(Date.now())));
  const symlink = path.join(f.dir, `${Date.now()}-${randomUUID()}.json`);
  try { await fs.symlink(outside, symlink); } catch (error) { if (error.code !== "EPERM") throw error; }
  await f.write(Date.now(), { broken: true });
  const valid = await f.write(Date.now());
  await deliverMailboxOutbox(f.profile, f.url);
  expect(await fs.readFile(outside, "utf8")).toContain("throwaway");
  expect(await fs.readFile(valid, "utf8")).toContain("throwaway");
  expect(f.posts).toHaveLength(1);
});
