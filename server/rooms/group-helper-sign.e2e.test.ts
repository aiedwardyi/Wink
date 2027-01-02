import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { TestCa } from "../phone-relay/testing/pki.ts";
import { harnessFetch, harnessToken, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";
import type { JoinedEntry } from "./joined.ts";

const electron = (file: string) => import(new URL("../../electron/" + file, import.meta.url).href);
const { createTerminalBridge } = await electron("terminal-bridge.mjs");
const { createTerminalHost } = await electron("terminal-host.mjs");
const { readMailboxSecret } = await electron("terminal-mailbox.mjs");
const { resolveWorkerLaunch } = await electron("terminal-worker.mjs");

const server = join(import.meta.dirname, "..");
type Json = string | number | boolean | Json[] | { [key: string]: Json };
type Env = Record<string, string>;
const until = <T>(fn: () => T | Promise<T>) => expect.poll(fn, { timeout: 20_000, interval: 50 });

/** Keeps what each turn was given to open terminals with. */
const CAPTURE = "data:text/javascript," + encodeURIComponent(`
import { appendFileSync } from "node:fs";
import { ClaudeDriver } from ${JSON.stringify(pathToFileURL(join(server, "drivers", "claude.ts")).href)};
const create = ClaudeDriver.create.bind(ClaudeDriver);
ClaudeDriver.create = async (input) => {
  const instance = await create(input);
  const send = instance.adapter.sendTurn.bind(instance.adapter);
  instance.adapter.sendTurn = (turn) => {
    appendFileSync(process.env.TURN_LOG, JSON.stringify({ text: turn.text, env: turn.integrations?.terminal?.env }) + "\\n");
    return send(turn);
  };
  return instance;
};`);

function pc(name: string) {
  const home = createFixtureHome("omb-group-helper-");
  const log = join(home, "turns.ndjson");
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
      authorize() {}, owner: () => ({ id: 1, isDestroyed: () => false, send() {} }), resolveCwd: async () => home, setPriority() {}, platform: process.platform,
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
    child = spawnHarness(process.execPath, ["--import", new URL("../testing/team-room-hook.ts", import.meta.url).href, "--import", CAPTURE, join(server, "index.ts")], {
      cwd: join(server, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map((key) => [key, process.env[key]])),
        HOME: home, USERPROFILE: home, OMB_PORT: new URL(base).port, OMB_USER_DATA: join(home, "user-data"), TURN_LOG: log,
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
    replies(text: string) {
      writeFileSync(join(home, "reply.json"), JSON.stringify([
        { type: "assistant", message: { id: "reply-" + text.length + Date.now(), content: [{ type: "text", text }] } },
        { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: text, total_cost_usd: 0 },
      ]));
    },
    began: (hold: string) => existsSync(join(home, hold + ".argv")) && Boolean(turn(hold)),
    finish: (hold: string) => writeFileSync(join(home, hold), ""),
    /** The turn held at `hold` opens a terminal, as terminal_spawn does. */
    async spawn(hold: string, label: string, command = "claude fixture"): Promise<string> {
      const { env } = turn(hold);
      const { sessionId } = await host.openForBot(env.OMB_BOT_ID, { label, command, caller: env.OMB_COMMS_TOKEN });
      const note = await fetch(env.OMB_HARNESS_URL + "/api/internal/launch-note", {
        method: "POST", headers: { authorization: "Bearer " + env.OMB_COMMS_TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: env.OMB_BOT_ID, sessionId }),
      });
      expect(note.status, await note.text()).toBe(201);
      labels.set(sessionId, label);
      return sessionId;
    },
    /** The helper reports and sits idle in its open terminal. */
    async report(pane: string) {
      const env = panes.get(pane)!;
      const sent = await fetch(env.ORBIT_URL + "/api/mailbox", {
        method: "POST",
        headers: { authorization: "Bearer " + env.ORBIT_MSG_AUTH, "content-type": "application/json", "x-orbit-pane": env.ORBIT_PANE!, "x-orbit-bot": env.ORBIT_BOT!, "x-orbit-teacher": env.ORBIT_TEACHER! },
        body: JSON.stringify({ text: `DONE ${labels.get(pane)} branch=main sha=1111111 dirty=no`, messageId: crypto.randomUUID(), kind: "report" }),
      });
      expect(sent.status, await sent.text()).toBe(200);
    },
    openPanes: (): number => host.liveWorkerCount(),
    shareOpen: (): Promise<void> => host.shareOpen(),
    async start(ca: TestCa, domain: string, port: number, peer: number) {
      const { keyPem, certPem } = await ca.issue(domain);
      writeFileSync(log, "");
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
    /** Only the server comes back: the terminals run on. */
    async restartServer() {
      await stopHarness(child);
      await boot();
    },
    async restartPc() {
      await stopHarness(child);
      await closeTerminals();
      await openTerminals();
      await boot();
    },
    async stop() {
      await stopHarness(child);
      await closeTerminals();
      removeTestData(home);
    },
  };
}

const ada = pc("Ada");
const ben = pc("Ben");
beforeAll(async () => {
  const port = await freePortBlock([0, 1, 2, 3, 4, 5]);
  const ca = await TestCa.create();
  await Promise.all([ada.start(ca, "abcdefghijklmnop.wink.test", port, port + 3), ben.start(ca, "ponmlkjihgfedcba.wink.test", port + 3, port)]);
}, 60_000);
afterAll(async () => { await Promise.all([ada.stop(), ben.stop()]); });

let count = 0;
/** Ada hosts Alpha, Ben joins with Beta. */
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
  const hosted = async () => (await ada.api("GET", "bots?messages=200")).groups.find((each: { id: string }) => each.id === group.id);
  const entries = async (): Promise<JoinedEntry[]> => (await room()).entries;
  const ask = (from: typeof ada, text: string) => from.api("POST", from === ada ? `groups/${group.id}/messages` : joined + "/send", { text });
  const said = async (text: string) => (await entries()).filter((line) => line.text === text).length;
  const crewed = {
    id, bots, entries, ask, said,
    live: async () => (await room()).link,
    stop: async () => ben.api("POST", joined + "/stop", { seq: (await entries()).at(-1)!.seq }),
    /** What Ada's PC shows, then Ben's. */
    async signs() {
      const [here, there] = await Promise.all([hosted(), room()]);
      return [Boolean(here.working || here.room?.working?.length), Boolean(there.working.length || there.myBots.some((bot: { working?: boolean }) => bot.working))];
    },
    /** `from` asks, the bot's turn opens these terminals, says its first line and ends. */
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
    /** The helper reports and its bot answers with `text`. */
    async answered(side: typeof ada, pane: string, text: string) {
      side.replies(text);
      await side.report(pane);
      await until(() => said(text)).toBe(1);
    },
  };
  return crewed;
}

it("after the server restarts, the sign is on again once the terminals name the helper that works on", async () => {
  const group = await crew();
  const [pane] = await group.helped(ben, "Alpha", "a");
  await until(group.signs).toEqual([true, true]);
  await ada.restartServer();
  await until(group.live).toBe("live");
  await until(group.signs).toEqual([false, false]);
  await ada.shareOpen();
  await until(group.signs).toEqual([true, true]);
  await group.answered(ada, pane!, group.id + " is fine");
  await until(group.signs).toEqual([false, false]);
}, 90_000);

it("after the PC restarts, no sign stays for a helper that went with it", async () => {
  const group = await crew();
  await group.helped(ben, "Alpha", "a");
  await until(group.signs).toEqual([true, true]);
  await ada.restartPc();
  await until(group.live).toBe("live");
  await until(group.signs).toEqual([false, false]);
  await ada.shareOpen();
  expect(await group.signs()).toEqual([false, false]);
}, 90_000);

it("a helper that sits idle after its report holds no sign", async () => {
  const group = await crew();
  const before = ada.openPanes();
  const [pane] = await group.helped(ben, "Alpha", "a");
  await until(group.signs).toEqual([true, true]);
  await group.answered(ada, pane!, group.id + " is fine");
  await until(group.signs).toEqual([false, false]);
  expect(ada.openPanes()).toBe(before + 1);
}, 60_000);

it("a script that runs on holds no sign", async () => {
  const group = await crew();
  const before = ada.openPanes();
  await group.helped(ben, "Alpha", "a", ["node watch.js"]);
  await until(group.signs).toEqual([false, false]);
  expect(ada.openPanes()).toBe(before + 1);
}, 60_000);

it("with two helpers the sign stays until the second one is answered", async () => {
  const group = await crew();
  const [one, two] = await group.helped(ben, "Alpha", "a", [undefined, undefined]);
  await group.answered(ada, one!, group.id + " first half");
  await until(async () => (await group.signs()).join()).toBe("true,true");
  await group.answered(ada, two!, group.id + " second half");
  await until(group.signs).toEqual([false, false]);
}, 60_000);

it("a helper from the bot's own chat shows nothing in the group", async () => {
  const group = await crew();
  const hold = group.id + "own";
  ada.replies("I'll check " + hold);
  await ada.api("POST", `bots/${group.bots[0]}/messages`, { text: `hold:${hold} look at it` });
  await until(() => ada.began(hold)).toBe(true);
  await ada.spawn(hold, hold);
  ada.finish(hold);
  const bot = async () => (await ada.api("GET", "bots?messages=50")).bots.find((each: { id: string }) => each.id === group.bots[0]);
  await until(async () => (await bot()).busy).toBe(false);
  expect(await group.signs()).toEqual([false, false]);
}, 60_000);

it.each([["the host's bot", ada, "Alpha"], ["a member's bot", ben, "Beta"]] as const)("a new line to %s starts at once while only its helper works", async (_, side, bot) => {
  const group = await crew();
  const [pane] = await group.helped(ben, bot, "a");
  await until(group.signs).toEqual([true, true]);
  const next = group.id + "b";
  side.replies("Here is " + next);
  await group.ask(ada, `@${bot} hold:${next} and this`);
  await until(() => side.began(next)).toBe(true);
  side.finish(next);
  await until(() => group.said("Here is " + next)).toBe(1);
  expect(await group.signs()).toEqual([true, true]);
  await group.answered(side, pane!, group.id + " is fine");
  await until(group.signs).toEqual([false, false]);
}, 60_000);

it("a member's Stop leaves the helper of someone else's question alone", async () => {
  const group = await crew();
  const [hers] = await group.helped(ada, "Alpha", "a");
  const [his] = await group.helped(ben, "Alpha", "b");
  await group.stop();
  expect(await group.signs()).toEqual([true, true]);
  await group.answered(ada, hers!, group.id + " is fine");
  await until(group.signs).toEqual([false, false]);
  await ada.report(his!);
  const next = group.id + "c";
  ada.replies("Here is " + next);
  await group.ask(ben, `@Alpha hold:${next} and this`);
  ada.finish(next);
  await until(() => group.said("Here is " + next)).toBe(1);
  await until(group.signs).toEqual([false, false]);
  expect((await group.entries()).filter((line) => line.author.kind === "bot").map((line) => line.text)).toEqual(["I'll check " + group.id + "a", "I'll check " + group.id + "b", group.id + " is fine", "Here is " + next]);
}, 60_000);
