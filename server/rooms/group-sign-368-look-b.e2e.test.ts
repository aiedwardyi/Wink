import type { ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { permissionGrant } from "../mailbox.ts";
import { httpsRequest } from "../phone-relay/https.ts";
import { loopbackLookup } from "../phone-relay/testing/fake-relay.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { harnessFetch, harnessToken, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";
import type { JoinedEntry } from "./joined.ts";

const electron = (file: string) => import(new URL("../../electron/" + file, import.meta.url).href);
const { createTerminalBridge } = await electron("terminal-bridge.mjs");
const { createTerminalHost } = await electron("terminal-host.mjs");
const { restartNoteText } = await electron("pane-runs.mjs");
const { postPaneNote, readMailboxSecret } = await electron("terminal-mailbox.mjs");
const { resolveWorkerLaunch } = await electron("terminal-worker.mjs");

const serverAt = (rev?: string) => rev ? join(process.env.ORBIT_SCRATCH!, rev, "server") : join(import.meta.dirname, "..");
type Json = string | number | boolean | Json[] | { [key: string]: Json };
type Env = Record<string, string>;
const until = <T>(fn: () => T | Promise<T>) => expect.poll(fn, { timeout: 20_000, interval: 50 });

const record = (...items: unknown[]) => {
  if (process.env.LOOK_B_LOG) appendFileSync(join(process.env.ORBIT_SCRATCH!, process.env.LOOK_B_LOG), JSON.stringify(items) + "\n");
};

const capture = (server: string) => "data:text/javascript," + encodeURIComponent(`
import { appendFileSync } from "node:fs";
import { ServerResponse } from "node:http";
import { pushRoomStatus } from ${JSON.stringify(pathToFileURL(join(server, "rooms", "door.ts")).href)};
import { paneStopped } from ${JSON.stringify(pathToFileURL(join(server, "pane-owners.ts")).href)};
import { Store } from ${JSON.stringify(pathToFileURL(join(server, "store.ts")).href)};
import { DatabaseSync } from "node:sqlite";
let store;
let checked = 0;
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql, ...rest) {
  if (sql.startsWith("SELECT 1 FROM stopped_panes WHERE pane =")) checked++;
  return prepare.call(this, sql, ...rest);
};
const createGroup = Store.prototype.createGroup;
Store.prototype.createGroup = function (...args) {
  store = this;
  return createGroup.apply(this, args);
};
let channel;
const streams = new Map();
const write = ServerResponse.prototype.write;
const end = ServerResponse.prototype.end;
const log = (event) => appendFileSync(process.env.WIRE_LOG, JSON.stringify({ at: performance.now(), ...event }) + "\\n");
ServerResponse.prototype.write = function (chunk, ...rest) {
  if (this.req?.url?.includes("/stream") && String(chunk).startsWith("data: ")) {
    const room = this.req.url.split("/")[4];
    if (room) streams.set(room, this);
    const frame = JSON.parse(String(chunk).slice(6));
    if (["status", "entry", "state", "line"].includes(frame.kind)) log({ path: this.req.url, ...frame });
  }
  return write.call(this, chunk, ...rest);
};
ServerResponse.prototype.end = function (...args) {
  if (this.req?.url?.endsWith("/status")) log({ path: this.req.url, kind: "post", code: this.statusCode });
  return end.apply(this, args);
};
process.on("message", async (msg) => {
  if (msg?.seed) {
    const group = store.group(msg.seed);
    const botId = group.memberIds[0];
    const from = { botId, name: "Alpha", color: "teal" };
    const rows = msg.panes.flatMap(pane => [
      { id: crypto.randomUUID(), role: "bot", kind: "launch", text: "Launched Job\\nLabel: Job\\nSession: " + pane, from, workerActivity: { state: msg.open ? "working" : "ended", open: msg.open, at: Date.now() } },
      { id: crypto.randomUUID(), role: "bot", kind: "note", workerSessionId: pane, text: "[pane " + pane.slice(0, 8) + "] DONE Job branch=main sha=1111111 dirty=no", roomWorker: { botId, delivered: true } },
    ]);
    const emit = store.emit;
    try {
      store.emit = () => {};
      store.appendTogether(group.threadId, rows, () => {});
    } finally { store.emit = emit; }
    channel = msg.seed;
    log({ kind: "seeded", path: channel, rows: store.messagesFor(group.threadId).length });
  }
  if (msg?.measure) {
    checked = 0;
    log({ kind: "ready", path: channel });
  }
  if (msg?.offline) streams.get(msg.offline)?.destroy();
  if (msg?.check) log({ kind: "stopped", path: msg.check, value: paneStopped(msg.bot, msg.check) });
  if (!msg?.refresh) return;
  for (let i = 0; i < 100; i++) await pushRoomStatus(msg.refresh);
  log({ kind: "refreshed", path: msg.refresh });
});
import { ClaudeDriver } from ${JSON.stringify(pathToFileURL(join(server, "drivers", "claude.ts")).href)};
const create = ClaudeDriver.create.bind(ClaudeDriver);
ClaudeDriver.create = async (input) => {
  const instance = await create(input);
  const send = instance.adapter.sendTurn.bind(instance.adapter);
  instance.adapter.sendTurn = (turn) => {
    if (channel) log({ kind: "sent", path: channel, time: Date.now(), checked });
    appendFileSync(process.env.TURN_LOG, JSON.stringify({ text: turn.text, env: turn.integrations?.terminal?.env }) + "\\n");
    return send(turn);
  };
  return instance;
};`);

function pc(name: string, server: string) {
  const home = createFixtureHome("omb-group-helper-");
  const log = join(home, "turns.ndjson");
  const wire = join(home, "wire.ndjson");
  const owner = { id: 1, mainFrame: {}, isDestroyed: () => false, send() {} };
  const generation = new Map<string, number>();
  const panes = new Map<string, Env>();
  const labels = new Map<string, string>();
  let child: ChildProcess;
  let base: string;
  let host: ReturnType<typeof createTerminalHost>;
  let bridge: ReturnType<typeof createTerminalBridge>;
  let access: { url: string; token: string };
  let stderr = "";
  const api = async (method: string, path: string, body?: Json) => {
    const res = await harnessFetch(base + "/api/" + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = JSON.parse(await res.text());
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)} ${stderr}`);
    return data;
  };
  const openTerminals = async () => {
    host = createTerminalHost({
      authorize() {}, owner: () => owner, resolveCwd: async () => home, setPriority() {}, platform: process.platform,
      mailbox: async () => ({ url: base, token: await readMailboxSecret(join(home, "user-data")) }),
      env: { PATH: process.env.PATH ?? "", PATHEXT: process.env.PATHEXT ?? "", SHELL: "/bin/sh" },
      workerLaunch: async (input: object) => resolveWorkerLaunch({ url: base, token: await harnessToken(base) }, bridge.credentials(), input),
      loadPty: () => ({ spawn: (_shell: string, _args: string[], { env }: { env: Env }) => {
        panes.set(env.ORBIT_PANE!, env);
        return { onData() {}, onExit: () => ({ dispose() {} }), write() {}, resize() {}, kill() {} };
      } }),
    });
    bridge = createTerminalBridge({ host });
    access = await bridge.start();
  };
  const closeTerminals = async () => {
    await bridge.close();
    await host.dispose();
  };
  const boot = async () => {
    child = spawnHarness(process.execPath, ["--import", pathToFileURL(join(server, "testing", "team-room-hook.ts")).href, "--import", capture(server), join(server, "index.ts")], {
      cwd: join(server, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map((key) => [key, process.env[key]])),
        HOME: home, USERPROFILE: home, OMB_PORT: new URL(base).port, OMB_USER_DATA: join(home, "user-data"), TURN_LOG: log, WIRE_LOG: wire,
        OMB_TERMINAL_URL: access.url, OMB_TERMINAL_TOKEN: access.token,
        APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      },
    });
    child.stdout!.resume();
    child.stderr!.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    await vi.waitFor(async () => expect((await harnessFetch(base + "/api/health").catch(() => null))?.ok, stderr).toBe(true), { timeout: 20_000, interval: 100 });
  };
  const turn = (hold: string) => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).findLast((each) => each.text.includes("hold:" + hold));
  return {
    name, api,
    frames: (id: string) => readFileSync(wire, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(event => event.path.includes(id)),
    refresh: (id: string) => child.send({ refresh: id }),
    async stopped(bot: string, pane: string) {
      child.send({ bot, check: pane });
      await until(() => this.frames(pane).some(f => f.kind === "stopped")).toBe(true);
      return this.frames(pane).at(-1).value;
    },
    async seed(group: string, open: boolean) {
      const panes = Array.from({ length: 250 }, () => crypto.randomUUID());
      await resolveWorkerLaunch({ url: base, token: await harnessToken(base) }, bridge.credentials(), { mode: "panes", at: Date.now(), open: open ? panes : [] });
      child.send({ seed: group, panes, open });
      await until(() => this.frames(group).find(f => f.kind === "seeded")?.rows).toBeGreaterThanOrEqual(500);
    },
    measure: () => child.send({ measure: true }),
    offline: (id: string) => child.send({ offline: id }),
    close: (id: string) => host.close({ sender: owner, senderFrame: owner.mainFrame }, id),
    reuse(hold: string, sessionId: string) {
      const { env } = turn(hold);
      return host.sendBot(env.OMB_BOT_ID, { sessionId, generation: generation.get(sessionId), text: "Check this one too.\r", caller: env.OMB_COMMS_TOKEN });
    },
    replies(text: string) {
      writeFileSync(join(home, "reply.json"), JSON.stringify([
        { type: "assistant", message: { id: "reply-" + text.length + Date.now(), content: [{ type: "text", text }] } },
        { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: text, total_cost_usd: 0 },
      ]));
    },
    began: (hold: string) => existsSync(join(home, hold + ".argv")) && Boolean(turn(hold)),
    finish: (hold: string) => writeFileSync(join(home, hold), ""),
    async spawn(hold: string, label: string, command = "claude fixture"): Promise<string> {
      const { env } = turn(hold);
      const { sessionId, generation: version } = await host.openForBot(env.OMB_BOT_ID, { label, command, caller: env.OMB_COMMS_TOKEN });
      const note = await fetch(env.OMB_HARNESS_URL + "/api/internal/launch-note", {
        method: "POST", headers: { authorization: "Bearer " + env.OMB_COMMS_TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: env.OMB_BOT_ID, sessionId }),
      });
      expect(note.status, await note.text()).toBe(201);
      labels.set(sessionId, label);
      generation.set(sessionId, version);
      return sessionId;
    },
    async report(pane: string, permission?: "open" | "closed") {
      const env = panes.get(pane)!;
      const messageId = crypto.randomUUID();
      const text = permission === "open" ? "PERMISSION: Review" : permission === "closed" ? "PERMISSION CLOSED: Done" : `DONE ${labels.get(pane)} branch=main sha=1111111 dirty=no`;
      const grant = permission && permissionGrant(messageId, permission, text)(await readMailboxSecret(join(home, "user-data")), pane, env.ORBIT_BOT!, env.ORBIT_TEACHER!);
      const sent = await fetch(env.ORBIT_URL + "/api/mailbox", {
        method: "POST",
        headers: { authorization: "Bearer " + env.ORBIT_MSG_AUTH, "content-type": "application/json", "x-orbit-pane": env.ORBIT_PANE!, "x-orbit-bot": env.ORBIT_BOT!, "x-orbit-teacher": env.ORBIT_TEACHER!, ...(grant && { "x-orbit-permission": "Bearer " + grant }) },
        body: JSON.stringify({ text, messageId, ...(permission ? { permission } : { kind: "report" }) }),
      });
      expect(sent.status, await sent.text()).toBe(200);
    },
    async lost(pane: string) {
      const env = panes.get(pane)!;
      const mail = { url: base, token: await readMailboxSecret(join(home, "user-data")) };
      await postPaneNote(mail, { pane, bot: env.ORBIT_BOT, teacher: env.ORBIT_TEACHER }, restartNoteText([{ id: pane, label: labels.get(pane), cwd: home, spawnedAt: Date.now() }]), undefined, { messageId: crypto.randomUUID() });
    },
    async start(ca: TestCa, domain: string, port: number, peer: number) {
      const { keyPem, certPem } = await ca.issue(domain);
      writeFileSync(log, "");
      writeFileSync(wire, "");
      writeFileSync(join(home, "relay.json"), JSON.stringify({ host: domain, key: keyPem, cert: certPem, ca: ca.certPem, port: port + 2, peer: peer + 2 }));
      mkdirSync(join(home, ".orbit"), { recursive: true });
      writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
        instances: { claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_REPLY_FIXTURE: join(home, "reply.json") }, config: { cli: join(server, "testing", "fake-claude-cli.ts") } } },
        profile: { name }, features: { memoryNotes: false },
      }));
      base = `http://127.0.0.1:${port}`;
      this.replies("Ready.");
      await openTerminals();
      await boot();
    },
    async restartPc() {
      await stopHarness(child);
      await closeTerminals();
      await openTerminals();
      await boot();
      await host.shareOpen();
    },
    async stop() {
      await stopHarness(child);
      await closeTerminals();
      removeTestData(home);
    },
  };
}

const ada = pc("Ada", serverAt(process.env.LOOK_B_HOST));
const ben = pc("Ben", serverAt(process.env.LOOK_B_MEMBER));
const legacy = [process.env.LOOK_B_HOST, process.env.LOOK_B_MEMBER].some(rev => ["8e61dbc46d", "v1.0.367"].includes(rev!));
let relay: { ca: string; port: number; lookup: typeof loopbackLookup };
beforeAll(async () => {
  const port = await freePortBlock([0, 1, 2, 3, 4, 5]);
  const ca = await TestCa.create();
  relay = { ca: ca.certPem, port: port + 2, lookup: loopbackLookup };
  await Promise.all([ada.start(ca, "abcdefghijklmnop.wink.test", port, port + 3), ben.start(ca, "ponmlkjihgfedcba.wink.test", port + 3, port)]);
}, 60_000);
afterAll(async () => { await Promise.all([ada.stop(), ben.stop()]); });

async function phone(roomId: string) {
  const { url } = await ada.api("POST", `rooms/${roomId}/guest-link`, {});
  const [id, secret] = new URL(url).hash.slice(1).split(".");
  const host = "abcdefghijklmnop.wink.test";
  const headers = { host, origin: "https://" + host };
  const response = await httpsRequest({
    method: "POST", url: headers.origin + "/room/v1/guest/join", headers, maxBytes: 1_000_000, timeoutMs: 10_000,
    body: JSON.stringify({ id, secret, name: "Chris" }),
  }, relay);
  expect(response.status).toBe(200);
  const { key } = JSON.parse(response.body.toString("utf8"));
  const events: string[] = [];
  let close = () => {};
  get({ ...relay, hostname: host, path: "/room/v1/guest/stream", headers: { ...headers, authorization: "Bearer " + key } }, res => {
    const reader = createInterface({ input: res });
    close = () => { reader.close(); res.destroy(); };
    reader.on("line", line => {
      if (!line.startsWith("data: ")) return;
      const frame = JSON.parse(line.slice(6));
      if (frame.state) events.push(frame.state.working.length ? "on" : "off");
      if (frame.line) events.push(frame.line.text);
    });
  });
  await until(() => events.includes("off")).toBe(true);
  return { events, close };
}

let count = 0;
async function crew() {
  const id = "job" + ++count;
  const bots = await Promise.all([ada, ben].map(async (side) => {
    const { bot } = await side.api("POST", "bots", { notifications: false });
    await side.api("PATCH", "bots/" + bot.id, { name: side === ada ? "Alpha" : "Beta", autoApprove: true, modelSelection: { instanceId: "claude", model: "claude-sonnet-5-5", mode: "pinned" } });
    return bot.id as string;
  }));
  const { group } = await ada.api("POST", "groups", { name: "Crew " + id, memberIds: [bots[0]!], hosted: true });
  const roomId: string = group.hosted.roomId;
  const joined = "joined/rooms/" + roomId;
  const { code } = await ada.api("POST", `rooms/${roomId}/invites`);
  const person = (await ben.api("POST", "joined/join", { code })).room.me.id;
  await ben.api("POST", joined + "/bots", { botId: bots[1]! });
  const room = async () => (await ben.api("GET", joined)).room;
  await until(async () => (await room()).state?.teamBots?.[0]?.name).toBe("Beta");
  await ada.api("POST", `rooms/${roomId}/people/${person}/works`, { on: true });
  const beta = (await room()).myBots[0].id as string;
  await ben.api("POST", joined + "/people/host/works", { on: true });
  await ben.api("POST", joined + "/bots/" + beta + "/share", { on: true });
  const hosted = async () => (await ada.api("GET", "bots?messages=200")).groups.find((each: { id: string }) => each.id === group.id);
  const entries = async (): Promise<JoinedEntry[]> => (await room()).entries;
  const ask = (from: typeof ada, text: string) => from.api("POST", from === ada ? `groups/${group.id}/messages` : joined + "/send", { text });
  const said = async (text: string) => (await entries()).filter((line) => line.text === text).length;
  const crewed = {
    id, group, bots, entries, ask, said, hosted, room, beta, roomId, joined,
    wire: () => ada.frames(roomId),
    live: async () => (await room()).link,
    stop: async () => ben.api("POST", joined + "/stop", { seq: (await entries()).at(-1)!.seq }),
    async signs() {
      const [here, there] = await Promise.all([hosted(), room()]);
      return [Boolean(here.working || here.room?.working?.length), Boolean(there.working.length || there.myBots.some((bot: { working?: boolean }) => bot.working))];
    },
    async helped(from: typeof ada, bot: "Alpha" | "Beta", name: string, commands: Array<string | undefined> = [undefined]) {
      const side = bot === "Alpha" ? ada : ben;
      const hold = id + name;
      const first = "I'll check " + hold;
      side.replies(first);
      await ask(from, `@${bot} hold:${hold} look at it`);
      await until(() => side.began(hold)).toBe(true);
      const panes: string[] = [];
      for (const [at, command] of commands.entries()) panes.push(await side.spawn(hold, hold + at, command));
      side.finish(hold);
      await until(() => said(first)).toBe(1);
      return panes;
    },
    async answered(side: typeof ada, pane: string, text: string) {
      side.replies(text);
      await side.report(pane);
      await until(() => said(text)).toBe(1);
    },
  };
  return crewed;
}

type Crew = Awaited<ReturnType<typeof crew>>;
const live = (g: Crew) => g.wire().filter(f => f.kind === "status");
const track = (g: Crew) => g.wire().map(f => f.kind === "status"
  ? f.working.length ? "turn" : f.helping?.length ? "helper" : "idle"
  : f.kind === "entry" ? f.entry.text : f.kind);

async function quiet(g: Crew) {
  const seen = live(g).length;
  const done = () => g.wire().filter(f => f.kind === "refreshed").length;
  const before = done();
  ada.refresh(g.roomId);
  await until(done).toBe(before + 1);
  expect(live(g)).toHaveLength(seen);
}

it.each([["Alpha", ada], ["Beta", ben]] as const)("%s stays on through the reply without sending idle updates", async (bot, pc) => {
  const g = await crew();
  const p = await phone(g.roomId);
  try {
    await quiet(g);
    const [pane] = await g.helped(ben, bot, "one");
    const last = "Result for " + g.id;
    await g.answered(pc, pane!, last);
    await until(g.signs).toEqual([false, false]);
    const events = track(g);
    const entry = g.wire().find(f => f.entry?.text === last);
    const frames = live(g);
    const idle = frames.slice(frames.findLastIndex(f => f.working.length)).find(f => !f.working.length && !f.helping?.length);
    record(bot, "end before last ms", entry?.at - idle?.at);
    record(bot, events.join(" "), live(g).length, "frames,", events.filter(e => e === "post").length, "posts");
    expect((await g.entries()).map(e => e.text)).toEqual([`@${bot} hold:${g.id}one look at it`, "I'll check " + g.id + "one", last]);
    await until(() => p.events.includes(last) && p.events.lastIndexOf("off") > p.events.indexOf("on")).toBe(true);
    record("phone", bot, p.events);
    if (!legacy) {
      expect(events).toContain("turn");
      expect(events).toContain(last);
      expect(p.events).toContain("on");
      expect.soft(events.slice(events.indexOf("turn"), events.indexOf(last))).not.toContain("idle");
      expect.soft(p.events.slice(p.events.indexOf("on"), p.events.indexOf(last))).not.toContain("off");
    }
    expect(p.events.filter(line => line === last)).toHaveLength(1);
    expect(await g.live()).toBe("live");
    await quiet(g);
  } finally {
    p.close();
  }
});

it.skipIf(legacy)("removing a member's bot clears it on the host and the joined PC", async () => {
  const g = await crew();
  await g.helped(ben, "Beta", "remove");
  await until(() => live(g).at(-1)?.working.length).toBe(0);
  await ada.api("DELETE", `rooms/${g.roomId}/bots/${g.beta}`);
  await until(async () => (await g.room()).myBots.length).toBe(0);
  await quiet(g);
  expect(await g.signs()).toEqual([false, false]);
});

it.skipIf(legacy)("a helper that resumes after permission stays visible until it reports", async () => {
  const g = await crew();
  const [pane] = await g.helped(ben, "Alpha", "allow");
  ada.replies("Granted.");
  await ada.report(pane!, "open");
  await until(() => g.said("Granted.")).toBe(1);
  await until(async () => !(await g.hosted()).busyBotId && !live(g).at(-1)?.working.length).toBe(true);
  const waiting = await g.signs();
  await ada.report(pane!, "closed");
  await ada.api("PATCH", "bots/" + g.bots[0], { name: "Allowed" });
  await until(async () => (await g.room()).state.bots[0].name).toBe("Allowed");
  const resumed = await g.signs();
  await g.answered(ada, pane!, "Finished.");
  await until(g.signs).toEqual([false, false]);
  record("permission", waiting, resumed, track(g));
  expect(resumed).toEqual([true, true]);
});

it.skipIf(legacy)("after a member reconnects their bot stays visible and sends the result once", async () => {
  const g = await crew();
  const [pane] = await g.helped(ben, "Beta", "sleep");
  await until(() => live(g).at(-1)?.working.length).toBe(0);
  const before = await g.signs();
  ada.offline(g.roomId);
  await until(async () => !(await g.hosted()).room.online?.length).toBe(true);
  await until(g.live).toBe("offline");
  await until(g.live).toBe("live");
  await until(g.signs).toEqual(before);
  expect.soft(before).toEqual([true, true]);
  await g.answered(ben, pane!, "Back.");
  await until(g.signs).toEqual([false, false]);
  expect((await g.entries()).filter(e => e.author.kind === "bot").map(e => e.text)).toEqual(["I'll check " + g.id + "sleep", "Back."]);
});

it.skipIf(legacy)("a rename and closing one of two helpers by hand leave the other one working", async () => {
  const g = await crew();
  const [one, two] = await g.helped(ben, "Alpha", "close", [undefined, undefined]);
  await ada.api("PATCH", "bots/" + g.bots[0], { name: "Delta" });
  await until(async () => (await g.room()).state.bots[0].name).toBe("Delta");
  ada.replies("First tab closed.");
  await ada.close(one!);
  await until(async () => (await g.hosted()).messages.some((m: { text?: string; workerActivity?: { open?: boolean } }) => m.text?.includes(one!) && m.workerActivity?.open === false)).toBe(true);
  await until(() => g.said("First tab closed.")).toBe(1);
  expect.soft(await g.signs()).toEqual([true, true]);
  await g.answered(ada, two!, "Only one left.");
  await until(g.signs).toEqual([false, false]);
  expect((await g.entries()).at(-1)?.author.name).toBe("Delta");
});

it.skipIf(legacy)("the first asker cannot stop a helper the host gave a new job", async () => {
  const g = await crew();
  const [pane] = await g.helped(ben, "Alpha", "member");
  const hold = g.id + "owner";
  ada.replies("Working on the second job.");
  await g.ask(ada, `@Alpha hold:${hold} change the job`);
  await until(() => ada.began(hold)).toBe(true);
  try {
    await ada.reuse(hold, pane!);
  } finally {
    ada.finish(hold);
  }
  await until(() => g.said("Working on the second job.")).toBe(1);
  const before = await g.signs();
  await g.ask(ben, "@Alpha hold:" + g.id + "later and the next job");
  await until(() => ada.began(g.id + "later")).toBe(true);
  await g.stop();
  ada.finish(g.id + "later");
  await quiet(g);
  record("reused", before, await g.signs(), track(g));
  expect(await ada.stopped(g.bots[0]!, pane!)).toBe(false);
});

it.skipIf(legacy)("host Stop spares the helper of a member who asked Alpha", async () => {
  const g = await crew();
  const [his] = await g.helped(ben, "Alpha", "ben");
  const [hers] = await g.helped(ada, "Alpha", "ada");
  await ada.api("POST", `groups/${g.group.id}/interrupt`, {});
  expect(await ada.stopped(g.bots[0]!, hers!)).toBe(true);
  expect(await ada.stopped(g.bots[0]!, his!)).toBe(false);
  await g.answered(ada, his!, "Ben's answer.");
});

it.skipIf(legacy)("host Stop leaves a member's report that just came in its answer", async () => {
  const g = await crew();
  const [his] = await g.helped(ben, "Alpha", "ben");
  ada.replies("Ben's answer.");
  await ada.report(his!);
  await ada.api("POST", `groups/${g.group.id}/interrupt`, {});
  await until(() => g.said("Ben's answer.")).toBe(1);
  await until(g.signs).toEqual([false, false]);
});

it.skipIf(legacy)("two separate questions answered together retain both links", async () => {
  const g = await crew();
  const [one] = await g.helped(ada, "Alpha", "one");
  const [two] = await g.helped(ada, "Alpha", "two");
  const questions = (await g.entries()).filter(e => e.author.kind === "host");
  expect(questions).toHaveLength(2);
  ada.replies("Both checked.");
  await Promise.all([ada.report(one!), ada.report(two!)]);
  await until(() => g.said("Both checked.")).toBe(1);
  await until(g.signs).toEqual([false, false]);
  const answers = (await g.entries()).filter(e => e.text === "Both checked.");
  record("burst", track(g), answers);
  expect(answers.flatMap(e => [e.turnRootId, e.replyToId, ...(e.requestIds ?? [])])).toEqual(expect.arrayContaining(questions.map(e => e.id)));
});

it.skipIf(legacy)("a member's bot answers each of two questions whose helpers report together", async () => {
  const g = await crew();
  const [one] = await g.helped(ada, "Beta", "one");
  const [two] = await g.helped(ben, "Beta", "two");
  const questions = (await g.entries()).filter(e => e.author.kind !== "bot");
  expect(questions).toHaveLength(2);
  ben.replies("Both checked.");
  await Promise.all([ben.report(one!), ben.report(two!)]);
  await until(() => g.said("Both checked.")).toBe(2);
  await until(g.signs).toEqual([false, false]);
  expect((await g.entries()).filter(e => e.text === "Both checked.").map(e => e.replyToId ?? e.turnRootId).sort()).toEqual(questions.map(e => e.id).sort());
});

it.skipIf(legacy)("the note Wink posts for a helper a reboot lost gets the asker an answer", async () => {
  const g = await crew();
  const [pane] = await g.helped(ben, "Alpha", "lost");
  const [ask] = await g.entries();
  await ada.restartPc();
  await until(g.live).toBe("live");
  ada.replies("The helper is gone, I start again.");
  await ada.lost(pane!);
  await until(() => g.said("The helper is gone, I start again.")).toBe(1);
  await until(g.signs).toEqual([false, false]);
  expect((await g.entries()).at(-1)).toMatchObject({ turnRootId: ask!.id });
}, 90_000);

// The app posts the note of a lost helper, which the case above sends; this rig starts the server alone.
it.skipIf(legacy).fails("a host reboot that loses the helper tells the asker their job failed", async () => {
  const g = await crew();
  await g.helped(ben, "Alpha", "reboot");
  const [ask] = await g.entries();
  await ada.restartPc();
  await until(g.live).toBe("live");
  await until(g.signs).toEqual([false, false]);
  const hold = g.id + "after";
  ada.replies("After restart.");
  ada.finish(hold);
  await g.ask(ben, "@Alpha hold:" + hold + " are you back?");
  await until(() => g.said("After restart.")).toBe(1);
  const replies = (await g.entries()).filter(e => e.author.kind === "bot");
  record("reboot", replies);
  expect(replies.some(e => e.askEnd === "failed" && (e.replyToId === ask!.id || e.turnRootId === ask!.id))).toBe(true);
}, 90_000);

it.skipIf(legacy).each([false, true])("new questions with 500 old helper rows, tabs open %s", async open => {
  const g = await crew();
  const id = g.group.id;
  await ada.seed(id, open);
  for (let round = 1; round <= 4; round++) {
    const hold = g.id + "fresh" + round;
    const last = "Fresh " + hold;
    ada.replies(last);
    ada.measure();
    await until(() => ada.frames(id).filter(f => f.kind === "ready").length).toBe(round);
    const start = Date.now();
    try {
      await g.ask(ada, `@Alpha hold:${hold} check this`);
      const accepted = Date.now() - start;
      await until(() => ada.began(hold)).toBe(true);
      const sent = ada.frames(id).findLast(f => f.kind === "sent");
      record({ open, round, accepted, started: sent.time - start, paneChecks: sent.checked });
      // One pass can check each of the 250 old panes once.
      expect.soft(sent.checked).toBeLessThanOrEqual(250);
    } finally {
      ada.finish(hold);
    }
    await until(() => g.said(last)).toBe(1);
    await until(g.signs).toEqual([false, false]);
  }
}, 120_000);
