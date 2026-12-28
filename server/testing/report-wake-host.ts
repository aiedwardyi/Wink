// The real server with fake engines for the report-wake suites. Helpers are opened over the terminal host's own launch route.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, vi } from "vitest";
import { mailboxGrant, mailboxSecretFor } from "../mailbox.ts";
import { harnessFetch, harnessToken, spawnHarness, spawnTestNode, stopHarness } from "./harness-auth.ts";
import { freePortBlock } from "./ports.ts";
import { createFixtureHome, removeTestData } from "./test-home.ts";

const NOTICE = "Bot messaging paused. Send a message to reset it.";
const HOST_TOKEN = "fake-terminal-host";
const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
export const until = <T>(check: () => T | Promise<T>, timeout = 25_000) => vi.waitFor(check, { timeout, interval: 50 });
export const SENT = { ask: "sent", delegate: "sent" };
export const REFUSED = { ask: "refused", delegate: "refused" };

export type Bot = { id: string; threadId: string };
export type Group = { id: string; threadId: string; hosted?: { roomId: string } };
export type Turn = { name: string; env: Record<string, string>; command: string; args: string[]; terminal: { env: Record<string, string> } };

export let home: string, dir: string;
let holds: string;
let child: ChildProcess | undefined;
let port = 0, output = "", calls = 0;
export let lead: Bot, mate: Bot, side: Bot;
const bridge = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url?.endsWith("/terminal") ? { panes: [], closedPanes: [] } : { ok: true, enabled: true, count: 0, unknown: 0, counts: {}, panes: {}, runs: [], generations: {} }));
});

export const api = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}): Promise<any> => {
  const res = await harnessFetch(`http://127.0.0.1:${port}/api/${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result: any = await res.json();
  if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(result)}`);
  return result;
};

async function boot() {
  port = await freePortBlock([0, 1]);
  const entry = join(home, "start.mjs");
  writeFileSync(entry, `process.on("message", async (m) => {
  if (!m?.call) return;
  try {
    const { hostedSend, teamBotSend } = await import(${url("../rooms/send.ts")}), { roomAskDeps } = await import(${url("../rooms/asks.ts")});
    const group = roomAskDeps().store.group(m.group);
    let result;
    if (m.chat) {
      const { store } = roomAskDeps();
      const { threadId, append, patch, id } = m.chat;
      if (m.chat.settle) {
        const { watchPeerTurn } = await import(${url("../peer-takeover.ts")});
        const { beginPeerUserReply } = await import(${url("../peer-user-reply.ts")});
        const release = watchPeerTurn(threadId);
        const row = store.row(threadId, id);
        const input = beginPeerUserReply(m.chat.settle, threadId, row.text, "pending");
        input.accept(row);
        input.consumed(true);
        release();
      } else if (append) result = store.appendMessage(threadId, append).id;
      else if (patch) store.patchMessage(threadId, id, patch);
      else store.deleteThreadRecord(threadId);
    } else if (m.joinedWorks) (await import(${url("../rooms/joined.ts")})).setJoinedWorks(m.joinedWorks, m.person, true);
    else if (m.bot) {
      const { roomPeople } = await import(${url("../rooms/db.ts")}), { addTeamBot, teamBots } = await import(${url("../rooms/team-bots.ts")});
      const room = group.hosted.roomId, owner = roomPeople(room, true).find((person) => person.id === m.person);
      const bot = teamBots(room).find((each) => each.name === m.bot) ?? addTeamBot(room, owner.id, m.bot, "blue", []);
      if (m.text) teamBotSend(group, owner, bot, m.text, m.replyToId, undefined, [], false);
    } else result = hostedSend(group, { kind: "person", id: m.person }, m.text).entry.id;
    process.send({ call: m.call, result });
  } catch (error) { process.send({ call: m.call, error: String(error?.stack ?? error) }); }
});
await import(${url("../index.ts")});`);
  output = "";
  mkdirSync(join(home, "door", "in"), { recursive: true });
  // the door to groups this PC joined stays on this PC
  const hooks = ["./joined-room-hook.ts", ...(process.env.COLD_TURN_LOG ? ["./cold-turn-hook.ts"] : [])].flatMap((name) => ["--import", new URL(name, import.meta.url).href]);
  child = spawnHarness(process.execPath, [...hooks, entry], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, JOINED_ROOM_CTL: join(home, "door"), HOME: home, USERPROFILE: home, OMB_DATA_DIR: dir, OMB_USER_DATA: join(home, "user-data"), OMB_PORT: String(port),
      OMB_TERMINAL_URL: `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`, OMB_TERMINAL_TOKEN: HOST_TOKEN },
  });
  child.stdout!.on("data", (data) => (output += data));
  child.stderr!.on("data", (data) => (output += data));
  await until(() => { if (!output.includes("wink server on http:")) throw new Error("not up: " + output.slice(-800)); }, 60_000);
}

export const newBot = async (name: string): Promise<Bot> => {
  const { bot } = await api("bots", "POST", { name });
  await api(`bots/${bot.id}`, "PATCH", { autoApprove: true, modelSelection: { instanceId: "claude", model: "claude-fake" } });
  return bot;
};
export const newGroup = async (name: string, hosted = true, bots = [lead, mate]): Promise<Group> => {
  const { group } = await api("groups", "POST", { name, memberIds: bots.map((bot) => bot.id), ...(hosted && { hosted }) });
  await api(`groups/${group.id}`, "PATCH", { defaultResponder: { kind: "mentions" } });
  return group;
};
type InApp = { group: string; person: string; text?: string; bot?: string; replyToId?: string; joinedWorks?: string };
type ChatChange = { threadId: string; settle?: string; append?: Partial<import("../store.ts").Message>; id?: string; patch?: Partial<import("../store.ts").Message> };
export const inApp = (request: InApp | { chat: ChatChange }) => new Promise<string>((resolve, reject) => {
  const call = ++calls;
  const on = (reply: any) => {
    if (reply?.call !== call) return;
    child!.off("message", on);
    if (reply.error) reject(new Error(reply.error)); else resolve(reply.result);
  };
  child!.on("message", on);
  child!.send({ call, ...request });
});
/** A teammate the bots work for, or the owner on another of their PCs. Says a line, and gives its id. */
export const teammate = (group: Group, name = "Petra", ownersPc = false) => {
  const id = "person-" + name.toLowerCase();
  const db = new DatabaseSync(join(dir, "rooms.db"), { timeout: 5_000 });
  try {
    db.prepare("INSERT INTO people (room_id, id, name, level, joined_at, works) VALUES (?, ?, ?, 'member', ?, 1)").run(group.hosted!.roomId, id, name, Date.now());
    if (ownersPc) db.prepare("INSERT INTO room_host_seats (room_id, person_id, host_name) VALUES (?, ?, 'The host')").run(group.hosted!.roomId, id);
  } finally { db.close(); }
  return (text: string) => inApp({ group: group.id, person: id, text });
};
/** Nova, a bot on that person's PC, joins the group. Says a line that answers another. */
export const nova = async (group: Group, owner: string) => {
  const bot = { group: group.id, person: "person-" + owner.toLowerCase(), bot: "Nova" };
  await inApp(bot);
  return (text: string, replyToId: string) => inApp({ ...bot, text, replyToId });
};
export const hostSays = (group: Group, text: string) => api(`groups/${group.id}/messages`, "POST", { text });

export const held = (name: string) => until((): Turn => {
  const record = join(holds, name + ".argv");
  if (!existsSync(record)) throw new Error("not held yet: " + name);
  const { argv } = JSON.parse(readFileSync(record, "utf8"));
  const { agents, terminal } = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers;
  return { name, ...agents, terminal };
});
export const idle = () => until(async () => {
  const { bots, groups } = await api("bots?messages=0");
  if (bots.some((bot: any) => bot.busy) || groups.some((group: any) => group.working)) throw new Error("busy");
}, 40_000);
/** What bots on the scripted engine answer from now on. */
export const answers = (text: string) => writeFileSync(join(home, "answer.json"), JSON.stringify([
  { type: "assistant", message: { content: [{ type: "text", text }] } },
  { type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0 },
]));
export const letGo = (turn: Turn) => writeFileSync(join(holds, turn.name), "");
export const end = async (turn: Turn) => { letGo(turn); await idle(); };
export const prompts = () => (existsSync(join(home, "prompts")) ? readFileSync(join(home, "prompts"), "utf8") : "").split("\n").filter(Boolean).map((line) => String(JSON.parse(line).text));
export const promptOf = (turn: Turn) => prompts().findLast((text) => text.includes("hold:" + turn.name))!;
export const notices = async (group: Group) => (await api(`threads/${group.threadId}/messages`)).messages.filter((row: any) => row.tool?.name === NOTICE).length;

export async function tool(turn: Turn, name: string, args: unknown): Promise<string> {
  const system = Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : [])));
  const proc = spawnTestNode(turn.command, turn.args, { env: { ...system, HOME: home, USERPROFILE: home, ...turn.env } as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const send = (value: Record<string, unknown>) => proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  let said = "";
  proc.stdout!.on("data", (data) => (said += data));
  const reply = (id: number) => until(() => {
    const line = said.split("\n").slice(0, -1).find((each) => each.trim() && JSON.parse(each).id === id);
    if (!line) throw new Error("no answer from " + name);
    return JSON.parse(line).result;
  }, 60_000);
  try {
    send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    await reply(1);
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name, arguments: args } });
    return (await reply(2)).content.map((part: any) => part.text).join("\n");
  } finally { proc.kill(); }
}
/** Uses both messaging tools from a held turn. */
export const messages = async (turn: Turn) => {
  const verdict = (text: string) => (/Only the owner can ask you to message other bots/.test(text) ? "refused" : /error|limit|can't|cannot|does not belong/i.test(text) ? text : "sent");
  return {
    ask: verdict(await tool(turn, "ask_bot", { bot_id: mate.id, message: `ask from ${turn.name}` })),
    delegate: verdict(await tool(turn, "delegate_bot", { bot_id: mate.id, message: `job from ${turn.name}` })),
  };
};

/** Restarts the app with its alarms changed while it was closed. */
export async function rebootWith(change: (routines: any[]) => void) {
  await stopHarness(child);
  const file = join(dir, "routines.json");
  const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, routines: [], runs: [] };
  change(data.routines);
  writeFileSync(file, JSON.stringify(data));
  await boot();
}

/** What the terminal host asks before a helper opens or gets work. */
const launch = async (request: Record<string, unknown>, paneId: string = randomUUID()) => {
  await api("internal/worker-launch", "POST", { mode: "pane", botId: lead.id, paneId, ...request },
    { authorization: `Bearer ${await harnessToken(`http://127.0.0.1:${port}`)}`, "x-orbit-terminal-host": HOST_TOKEN });
  return paneId;
};
/** This turn opens a helper, or gives an open one work. */
export const claim = (turn: Turn, opened?: string, bot = lead) => launch({ botId: bot.id, caller: turn.terminal.env.OMB_COMMS_TOKEN, ...(!opened && { opening: true }) }, opened);
// Older webhooks could open panes or use the owner's. The saved report can still arrive after an update.
export function earlierWebhookPane(turn: Turn, group: Group, opened?: string, bot = lead) {
  expect(turn.terminal).toBeUndefined();
  const pane = opened ?? randomUUID();
  const db = new DatabaseSync(join(dir, "messages.db"), { timeout: 5_000 });
  try {
    if (opened) {
      expect(db.prepare("SELECT thread FROM pane_origins WHERE pane = ? AND bot = ?").get(pane, bot.id)).toEqual({ thread: group.threadId });
      expect(db.prepare("DELETE FROM own_panes WHERE pane = ? AND bot = ?").run(pane, bot.id).changes).toBe(1);
      db.prepare("DELETE FROM owner_panes WHERE pane = ? AND bot = ?").run(pane, bot.id);
    } else {
      db.prepare("INSERT INTO pane_origins VALUES (?, ?, ?, NULL)").run(pane, bot.id, group.threadId);
      db.prepare("INSERT INTO webhook_panes VALUES (?, ?)").run(pane, bot.id);
    }
  } finally { db.close(); }
  return pane;
}
export const recover = (recoveredFrom: string) => launch({ recoveredFrom, opening: true });
export const report = async (pane: string, text: string, bot = lead) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/mailbox`, { method: "POST", body: JSON.stringify({ kind: "report", text }), headers: {
    "content-type": "application/json", "x-orbit-pane": pane, "x-orbit-bot": bot.id, "x-orbit-teacher": bot.id,
    authorization: "Bearer " + mailboxGrant(mailboxSecretFor(join(home, "user-data")), pane, bot.id, bot.id),
  } });
  expect(res.status).toBe(200);
};
export const woken = async (pane: string, name: string, bot = lead) => {
  await report(pane, `DONE ${name} hold:${name}`, bot);
  return held(name);
};

beforeAll(async () => {
  home = createFixtureHome("report-wake-");
  dir = join(home, ".orbit");
  holds = join(home, "holds");
  for (const path of [dir, holds]) mkdirSync(path, { recursive: true });
  const config = { cli: `"${process.execPath}" "${fileURLToPath(new URL("./fake-claude-cli.ts", import.meta.url))}"`, permissionMode: "acceptEdits" };
  const environment = { FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts") };
  writeFileSync(join(dir, "config.json"), JSON.stringify({ instances: {
    claude: { driver: "claudeAgent", environment, config },
    // answers what the test last wrote with `answers`
    scripted: { driver: "claudeAgent", environment: { ...environment, FAKE_CLAUDE_REPLY_FIXTURE: join(home, "answer.json") }, config },
  } }));
  await new Promise<void>((resolve) => { bridge.listen(0, "127.0.0.1", resolve); });
  await boot();
  lead = await newBot("Lead");
  mate = await newBot("Mate");
  side = await newBot("Side");
}, 90_000);

afterAll(async () => {
  await stopHarness(child);
  bridge.close();
  removeTestData(home);
});

// a failed case must not leave its turn holding the bot for the next one
afterEach(async () => {
  for (const name of readdirSync(holds)) if (name.endsWith(".argv")) writeFileSync(join(holds, name.slice(0, -5)), "");
  await idle();
});

export const started = (name: string) => ["ask", "job"].map((kind) => prompts().filter((text) => new RegExp(`${kind} from ${name}(?![\\w-])`).test(text) && !text.includes("hold:")).length);
/** The turn may message the other bots, both start, and the group shows no line about it. */
export const reaches = async (group: Group, turn: Turn) => {
  expect(await messages(turn), turn.name).toEqual(SENT);
  await end(turn);
  await until(() => expect(started(turn.name), turn.name).toEqual([1, 1]));
  await idle();
  expect(await notices(group)).toBe(0);
};
export const reachesNobody = async (turn: Turn) => {
  expect(await messages(turn), turn.name).toEqual(REFUSED);
  await end(turn);
  expect(started(turn.name), turn.name).toEqual([0, 0]);
};
/** A helper opened on the owner's typed line. */
export const ownHelper = async (group: Group, name: string, bot = lead) => {
  await hostSays(group, `@${bot === side ? "Side" : "Lead"} open a helper hold:${name}`);
  const turn = await held(name);
  const pane = await claim(turn, undefined, bot);
  await end(turn);
  return pane;
};
/** The owner's helper that a teammate's turn gave work too. */
export const sharedHelper = async (tag: string) => {
  const group = await newGroup(tag);
  const pane = await ownHelper(group, tag + "-host");
  await teammate(group)(`@Lead give the helper work hold:${tag}-petra`);
  const theirs = await held(tag + "-petra");
  await claim(theirs, pane);
  await end(theirs);
  return { group, pane };
};
export const routine = (group: Group, id: string, at: number, extra: { wake?: true; webhook?: true }) => ({ id, name: id, prompt: `look hold:${id}`, botId: lead.id, runOn: "maus", enabled: true, schedule: { type: "once", at },
  durationMinutes: 30, sourceThreadId: group.threadId, nextRunAt: at, createdAt: Date.now(), updatedAt: Date.now(), ...extra });
