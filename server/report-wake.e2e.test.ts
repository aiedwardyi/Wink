// Who may start the host's other bots from a group turn that a helper's report wakes, on the
// real server with fake engines. Helpers are opened over the terminal host's own launch route.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { mailboxGrant, mailboxSecretFor } from "./mailbox.ts";
import type { JoinedEntry, JoinedState } from "./rooms/joined.ts";
import { harnessFetch, harnessToken, spawnHarness, spawnTestNode, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const NOTICE = "Bot messaging paused. Send a message to reset it.";
const HOST_TOKEN = "fake-terminal-host";
const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
const until = <T>(check: () => T | Promise<T>, timeout = 25_000) => vi.waitFor(check, { timeout, interval: 50 });
const SENT = { ask: "sent", delegate: "sent" };
const REFUSED = { ask: "refused", delegate: "refused" };

type Bot = { id: string; threadId: string };
type Group = { id: string; threadId: string; hosted?: { roomId: string } };
type Turn = { name: string; env: Record<string, string>; command: string; args: string[]; terminal: { env: Record<string, string> } };

let home: string, dir: string, holds: string;
let child: ChildProcess | undefined;
let port = 0, output = "", calls = 0;
let lead: Bot, mate: Bot, side: Bot;
const bridge = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url?.endsWith("/terminal") ? { panes: [], closedPanes: [] } : { ok: true, enabled: true, count: 0, unknown: 0, counts: {}, panes: {}, runs: [], generations: {} }));
});

const api = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}): Promise<any> => {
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
    const { hostedSend, teamBotSend } = await import(${url("./rooms/send.ts")}), { roomAskDeps } = await import(${url("./rooms/asks.ts")});
    const group = roomAskDeps().store.group(m.group);
    let result;
    if (m.joinedWorks) (await import(${url("./rooms/joined.ts")})).setJoinedWorks(m.joinedWorks, m.person, true);
    else if (m.bot) {
      const { roomPeople } = await import(${url("./rooms/db.ts")}), { addTeamBot, teamBots } = await import(${url("./rooms/team-bots.ts")});
      const room = group.hosted.roomId, owner = roomPeople(room, true).find((person) => person.id === m.person);
      const bot = teamBots(room).find((each) => each.name === m.bot) ?? addTeamBot(room, owner.id, m.bot, "blue", []);
      if (m.text) teamBotSend(group, owner, bot, m.text, m.replyToId, undefined, [], false);
    } else result = hostedSend(group, { kind: "person", id: m.person }, m.text).entry.id;
    process.send({ call: m.call, result });
  } catch (error) { process.send({ call: m.call, error: String(error?.stack ?? error) }); }
});
await import(${url("./index.ts")});`);
  output = "";
  mkdirSync(join(home, "door", "in"), { recursive: true });
  // the door to groups this PC joined stays on this PC
  child = spawnHarness(process.execPath, ["--import", new URL("./testing/joined-room-hook.ts", import.meta.url).href, entry], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, JOINED_ROOM_CTL: join(home, "door"), HOME: home, USERPROFILE: home, OMB_DATA_DIR: dir, OMB_USER_DATA: join(home, "user-data"), OMB_PORT: String(port),
      OMB_TERMINAL_URL: `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`, OMB_TERMINAL_TOKEN: HOST_TOKEN },
  });
  child.stdout!.on("data", (data) => (output += data));
  child.stderr!.on("data", (data) => (output += data));
  await until(() => { if (!output.includes("wink server on http:")) throw new Error("not up: " + output.slice(-800)); }, 60_000);
}

const newBot = async (name: string): Promise<Bot> => {
  const { bot } = await api("bots", "POST", { name });
  await api(`bots/${bot.id}`, "PATCH", { autoApprove: true, modelSelection: { instanceId: "claude", model: "claude-fake" } });
  return bot;
};
const newGroup = async (name: string, hosted = true, bots = [lead, mate]): Promise<Group> => {
  const { group } = await api("groups", "POST", { name, memberIds: bots.map((bot) => bot.id), ...(hosted && { hosted }) });
  await api(`groups/${group.id}`, "PATCH", { defaultResponder: { kind: "mentions" } });
  return group;
};
type InApp = { group: string; person: string; text?: string; bot?: string; replyToId?: string; joinedWorks?: string };
const inApp = (request: InApp) => new Promise<string>((resolve, reject) => {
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
const teammate = (group: Group, name = "Petra", ownersPc = false) => {
  const id = "person-" + name.toLowerCase();
  const db = new DatabaseSync(join(dir, "rooms.db"), { timeout: 5_000 });
  try {
    db.prepare("INSERT INTO people (room_id, id, name, level, joined_at, works) VALUES (?, ?, ?, 'member', ?, 1)").run(group.hosted!.roomId, id, name, Date.now());
    if (ownersPc) db.prepare("INSERT INTO room_host_seats (room_id, person_id, host_name) VALUES (?, ?, 'The host')").run(group.hosted!.roomId, id);
  } finally { db.close(); }
  return (text: string) => inApp({ group: group.id, person: id, text });
};
/** Nova, a bot on that person's PC, joins the group. Says a line that answers another. */
const nova = async (group: Group, owner: string) => {
  const bot = { group: group.id, person: "person-" + owner.toLowerCase(), bot: "Nova" };
  await inApp(bot);
  return (text: string, replyToId: string) => inApp({ ...bot, text, replyToId });
};
const hostSays = (group: Group, text: string) => api(`groups/${group.id}/messages`, "POST", { text });

const held = (name: string) => until((): Turn => {
  const record = join(holds, name + ".argv");
  if (!existsSync(record)) throw new Error("not held yet: " + name);
  const { argv } = JSON.parse(readFileSync(record, "utf8"));
  const { agents, terminal } = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers;
  return { name, ...agents, terminal };
});
const idle = () => until(async () => {
  const { bots, groups } = await api("bots?messages=0");
  if (bots.some((bot: any) => bot.busy) || groups.some((group: any) => group.working)) throw new Error("busy");
}, 40_000);
const letGo = (turn: Turn) => writeFileSync(join(holds, turn.name), "");
const end = async (turn: Turn) => { letGo(turn); await idle(); };
const prompts = () => (existsSync(join(home, "prompts")) ? readFileSync(join(home, "prompts"), "utf8") : "").split("\n").filter(Boolean).map((line) => String(JSON.parse(line).text));
const promptOf = (turn: Turn) => prompts().findLast((text) => text.includes("hold:" + turn.name))!;
const notices = async (group: Group) => (await api(`threads/${group.threadId}/messages`)).messages.filter((row: any) => row.tool?.name === NOTICE).length;

async function tool(turn: Turn, name: string, args: unknown): Promise<string> {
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
const messages = async (turn: Turn) => {
  const verdict = (text: string) => (/bot turn budget is no longer available|Only the owner can ask you to message other bots/.test(text) ? "refused" : /error|limit|can't|cannot|does not belong/i.test(text) ? text : "sent");
  return {
    ask: verdict(await tool(turn, "ask_bot", { bot_id: mate.id, message: `ask from ${turn.name}` })),
    delegate: verdict(await tool(turn, "delegate_bot", { bot_id: mate.id, message: `job from ${turn.name}` })),
  };
};

/** Restarts the app with its alarms changed while it was closed. */
async function rebootWith(change: (routines: any[]) => void) {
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
const claim = (turn: Turn, opened?: string, bot = lead) => launch({ botId: bot.id, caller: turn.terminal.env.OMB_COMMS_TOKEN, ...(!opened && { opening: true }) }, opened);
const recover = (recoveredFrom: string) => launch({ recoveredFrom, opening: true });
const report = async (pane: string, text: string, bot = lead) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/mailbox`, { method: "POST", body: JSON.stringify({ kind: "report", text }), headers: {
    "content-type": "application/json", "x-orbit-pane": pane, "x-orbit-bot": bot.id, "x-orbit-teacher": bot.id,
    authorization: "Bearer " + mailboxGrant(mailboxSecretFor(join(home, "user-data")), pane, bot.id, bot.id),
  } });
  expect(res.status).toBe(200);
};
const woken = async (pane: string, name: string, bot = lead) => {
  await report(pane, `DONE ${name} hold:${name}`, bot);
  return held(name);
};

beforeAll(async () => {
  home = createFixtureHome("report-wake-");
  dir = join(home, ".orbit");
  holds = join(home, "holds");
  for (const path of [dir, holds]) mkdirSync(path, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ instances: { claude: {
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts") },
    config: { cli: `"${process.execPath}" "${fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url))}"`, permissionMode: "acceptEdits" },
  } } }));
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

it.each([["a group with teammates", true], ["a group of only the host's bots", false]])("in %s, a bot woken by its helper's report can message the other bots", async (_where, hosted) => {
  const tag = hosted ? "shared" : "own";
  const group = await newGroup(tag, hosted);
  await hostSays(group, `@Lead open a helper hold:${tag}-typed`);
  const typed = await held(`${tag}-typed`);
  const pane = await claim(typed);
  await end(typed);
  // the same helper again: a second report is still the host's
  for (const name of [`${tag}-first`, `${tag}-second`]) {
    const turn = await woken(pane, name);
    expect(await messages(turn)).toEqual(SENT);
    await end(turn);
    await until(() => expect(prompts().filter((text) => text.includes(`ask from ${name}`) || text.includes(`job from ${name}`)).length).toBeGreaterThanOrEqual(2));
    await idle();
  }
  const turn = await woken(await recover(pane), `${tag}-recovered`);
  expect(await messages(turn)).toEqual(SENT);
  await end(turn);
  expect(await notices(group)).toBe(0);
}, 180_000);

it("gives the host's report its own request when a teammate's report waits with it, and the teammate's none", async () => {
  const group = await newGroup("both");
  const petra = teammate(group);
  await hostSays(group, "@Lead open a helper hold:both-host");
  const host = await held("both-host");
  const own = await claim(host);
  await end(host);
  await petra("@Lead count the files hold:both-petra");
  const theirs = await held("both-petra");
  const other = await claim(theirs);
  await end(theirs);
  await hostSays(group, "@Lead wait hold:both-busy");
  const busy = await held("both-busy");
  await report(own, "DONE own-report hold:both-own");
  await report(other, "DONE other-report hold:both-other");
  letGo(busy);
  const first = await held("both-own");
  expect(promptOf(first)).not.toContain("other-report");
  expect(await messages(first)).toEqual(SENT);
  letGo(first);
  const second = await held("both-other");
  expect(await messages(second)).toEqual(REFUSED);
  await end(second);
  expect(prompts().filter((text) => text.includes("from both-other") && !text.includes("hold:"))).toEqual([]);
}, 180_000);

it("starts none of the host's other bots for a teammate who can make bots work, from their line or from a helper's report after it", async () => {
  const group = await newGroup("petra");
  const petra = teammate(group);
  await petra("@Lead have Mate look hold:petra-typed");
  const typed = await held("petra-typed");
  expect(await messages(typed)).toEqual(REFUSED);
  const pane = await claim(typed);
  await end(typed);
  for (const name of ["petra-first", "petra-second"]) {
    const turn = await woken(pane, name);
    expect(await messages(turn)).toEqual(REFUSED);
    await end(turn);
  }
  expect(prompts().filter((text) => /(ask|job) from petra-/.test(text) && !text.includes("hold:"))).toEqual([]);
  expect(await notices(group)).toBe(0);
}, 180_000);

it.each([["a teammate's", REFUSED], ["the host's", SENT]])("an alarm that %s turn set in the group: its messages to the host's other bots are %o", async (who, expected) => {
  const tag = expected === SENT ? "alarm-host" : "alarm-petra";
  const group = await newGroup(tag);
  const line = `@Lead check back later hold:${tag}-typed`;
  if (expected === SENT) await hostSays(group, line);
  else await teammate(group)(line);
  const typed = await held(`${tag}-typed`);
  expect(await tool(typed, "wake_me", { at: new Date(Date.now() + 1_800_000).toISOString(), note: `check hold:${tag}-rings` })).not.toMatch(/error/i);
  await end(typed);
  await rebootWith((routines) => {
    const alarm = routines.find((routine) => routine.sourceThreadId === group.threadId);
    expect(Boolean(alarm.guest), who).toBe(expected === REFUSED);
    alarm.nextRunAt = alarm.schedule.at = Date.now();
  });
  const rings = await held(`${tag}-rings`);
  expect(await messages(rings)).toEqual(expected);
  await end(rings);
  expect(await notices(group)).toBe(0);
}, 180_000);

it("gives no report of the host's helper a request once a teammate's turn used it, also under a new id", async () => {
  const group = await newGroup("used");
  const petra = teammate(group);
  await hostSays(group, "@Lead open a helper hold:used-host");
  const host = await held("used-host");
  const pane = await claim(host);
  await end(host);
  const before = await woken(pane, "used-before");
  expect(await messages(before)).toEqual(SENT);
  await end(before);
  await petra("@Lead have the helper count hold:used-petra");
  const theirs = await held("used-petra");
  await claim(theirs, pane);
  await end(theirs);
  for (const name of ["used-first", "used-second", "used-third"]) {
    const turn = await woken(pane, name);
    expect(await messages(turn)).toEqual(REFUSED);
    // the host's own work on it later doesn't make it theirs alone again
    if (name === "used-second") await claim(turn, pane);
    await end(turn);
  }
  const turn = await woken(await recover(pane), "used-recovered");
  expect(await messages(turn)).toEqual(REFUSED);
  await end(turn);
}, 180_000);

it("gives a webhook's helper no request, nor the host's helper a webhook used", async () => {
  const group = await newGroup("hook");
  await hostSays(group, "@Lead open a helper hold:hook-host");
  const host = await held("hook-host");
  const own = await claim(host);
  await end(host);
  const now = Date.now();
  await rebootWith((routines) => routines.push({ id: "hook-wake", name: "Wake", prompt: "hold:hook-turn", botId: lead.id, runOn: "maus", enabled: true, schedule: { type: "once", at: now },
    durationMinutes: 30, sourceThreadId: group.threadId, wake: true, webhook: true, nextRunAt: now, createdAt: now, updatedAt: now }));
  const hook = await held("hook-turn");
  const theirs = await claim(hook);
  await claim(hook, own);
  await end(hook);
  for (const [pane, name] of [[theirs, "hook-report"], [own, "hook-used"]] as const) {
    const turn = await woken(pane, name);
    expect(await messages(turn)).toEqual(REFUSED);
    await end(turn);
  }
}, 180_000);

const started = (name: string) => ["ask", "job"].map((kind) => prompts().filter((text) => new RegExp(`${kind} from ${name}(?![\\w-])`).test(text) && !text.includes("hold:")).length);
/** The turn may message the other bots, both start, and the group shows no line about it. */
const reaches = async (group: Group, turn: Turn) => {
  expect(await messages(turn), turn.name).toEqual(SENT);
  await end(turn);
  await until(() => expect(started(turn.name), turn.name).toEqual([1, 1]));
  await idle();
  expect(await notices(group)).toBe(0);
};
const reachesNobody = async (turn: Turn) => {
  expect(await messages(turn), turn.name).toEqual(REFUSED);
  await end(turn);
  expect(started(turn.name), turn.name).toEqual([0, 0]);
};
/** A helper opened on the owner's typed line. */
const ownHelper = async (group: Group, name: string, bot = lead) => {
  await hostSays(group, `@${bot === side ? "Side" : "Lead"} open a helper hold:${name}`);
  const turn = await held(name);
  const pane = await claim(turn, undefined, bot);
  await end(turn);
  return pane;
};
/** The owner's helper that a teammate's turn gave work too. */
const sharedHelper = async (tag: string) => {
  const group = await newGroup(tag);
  const pane = await ownHelper(group, tag + "-host");
  await teammate(group)(`@Lead give the helper work hold:${tag}-petra`);
  const theirs = await held(tag + "-petra");
  await claim(theirs, pane);
  await end(theirs);
  return { group, pane };
};
const routine = (group: Group, id: string, at: number, extra: { wake?: true; webhook?: true }) => ({ id, name: id, prompt: `look hold:${id}`, botId: lead.id, runOn: "maus", enabled: true, schedule: { type: "once", at },
  durationMinutes: 30, sourceThreadId: group.threadId, nextRunAt: at, createdAt: Date.now(), updatedAt: Date.now(), ...extra });

it("lets the owner's typed line message the other bots while a shared helper's report waits", async () => {
  const { group, pane } = await sharedHelper("fold");
  await report(pane, "DONE folded-report");
  await hostSays(group, "@Lead ask Mate hold:fold-typed");
  const typed = await held("fold-typed");
  expect(promptOf(typed)).toContain("folded-report");
  const opened = await claim(typed);
  await reaches(group, typed);
  // the shared report had a part in that turn, so its new helper is not the owner's alone
  for (const name of ["fold-child", "fold-later"]) await reachesNobody(await woken(opened, name));
}, 180_000);

it("gives a helper opened while two bots answer side by side no request when a shared helper's report is in that answer", async () => {
  const { group, pane } = await sharedHelper("side");
  const own = await ownHelper(group, "side-own");
  await report(pane, "DONE side-report hold:side-typed");
  await hostSays(group, "@Lead @Mate what did the helper find?");
  const typed = await held("side-typed");
  expect(promptOf(typed)).toContain("what did the helper find?");
  expect(typed.terminal.env.OMB_THREAD_ID).not.toBe(group.threadId);
  const opened = await claim(typed);
  await claim(typed, own);
  await reaches(group, typed);
  for (const name of ["side-child", "side-later"]) await reachesNobody(await woken(opened, name));
  await reachesNobody(await woken(own, "side-used"));
}, 180_000);

it("gives the report of a helper the owner's question opened while two bots answer side by side its own request", async () => {
  const group = await newGroup("pair");
  await report(await ownHelper(group, "pair-own"), "DONE pair-report hold:pair-typed");
  await hostSays(group, "@Lead @Mate what did the helper find?");
  const typed = await held("pair-typed");
  expect(typed.terminal.env.OMB_THREAD_ID).not.toBe(group.threadId);
  const opened = await claim(typed);
  await reaches(group, typed);
  await reaches(group, await woken(opened, "pair-child"));
}, 180_000);

it.each([["alarm", { wake: true }], ["routine", {}]] as const)("lets the owner's own %s message the other bots while a shared helper's report waits", async (kind, extra) => {
  const id = "waiting-" + kind;
  const { group, pane } = await sharedHelper(id);
  await rebootWith((routines) => routines.push(routine(group, id, Date.now() + 1_800_000, extra)));
  await report(pane, "DONE report-" + id);
  await api(`routines/${id}/run`, "POST", {});
  const turn = await held(id);
  expect(promptOf(turn)).toContain("report-" + id);
  await reaches(group, turn);
}, 180_000);

it("lets the owner's line from their other PC message the other bots, and the report of the helper it opened", async () => {
  const group = await newGroup("seat");
  await teammate(group, "Edna", true)("@Lead ask Mate hold:seat-typed");
  const typed = await held("seat-typed");
  const pane = await claim(typed);
  await reaches(group, typed);
  await reaches(group, await woken(pane, "seat-report"));
}, 180_000);

it("gives a helper opened on a shared helper's second report no request", async () => {
  const { pane } = await sharedHelper("twice");
  await reachesNobody(await woken(pane, "twice-first"));
  const second = await woken(pane, "twice-second");
  const next = await claim(second);
  await reachesNobody(second);
  await reachesNobody(await woken(next, "twice-child"));
}, 180_000);

it("gives a helper opened on the report of an owner's helper that a webhook used no request", async () => {
  const group = await newGroup("hooked");
  const pane = await ownHelper(group, "hooked-host");
  await rebootWith((routines) => routines.push(routine(group, "hooked-turn", Date.now(), { wake: true, webhook: true })));
  const hook = await held("hooked-turn");
  await claim(hook, pane);
  await end(hook);
  const first = await woken(pane, "hooked-first");
  const next = await claim(first);
  await reachesNobody(first);
  await reachesNobody(await woken(next, "hooked-child"));
}, 180_000);

it.each([["the owner's other PC", true], ["a teammate's PC", false]])("gives no request to a bot of %s that hands Lead a teammate's work, nor to the helpers Lead uses for it", async (_whose, ownersPc) => {
  const tag = ownersPc ? "handed-own" : "handed-petra";
  const group = await newGroup(tag);
  const earlier = await ownHelper(group, tag + "-host");
  teammate(group, "Petra", ownersPc);
  const robin = teammate(group, "Robin");
  const bot = await nova(group, "Petra");
  await bot(`@Lead check the notes hold:${tag}-turn`, await robin("@Nova have Lead check the notes"));
  const turn = await held(tag + "-turn");
  const opened = await claim(turn);
  await claim(turn, earlier);
  await reachesNobody(turn);
  await reachesNobody(await woken(opened, tag + "-opened"));
  await reachesNobody(await woken(earlier, tag + "-earlier"));
}, 180_000);

/** A guest of a group this PC joined has a bot here ask `bot`, whose turn uses the helper. */
const guestUses = async (tag: string, bot: Bot, line: string, pane: string) => {
  const clerk = await newBot("River");
  await api("joined/rooms");
  const roomId = tag + "-room", team = "tb-" + tag.padEnd(16, "A").slice(0, 15).replace(/[^A-Za-z]/g, "A") + "3", me = { id: "p1", name: "Sam" }, guest = { id: "p2", name: "Robin" };
  const door = async (name: string, command: { op: "seed"; roomId: string; bots: { id: string; botId: string }[]; state: JoinedState } | { op: "line"; roomId: string; entry: Omit<JoinedEntry, "seq" | "at"> }) => {
    const file = join(home, "door", name), log = join(home, "door", "out.ndjson");
    writeFileSync(file, JSON.stringify(command));
    renameSync(file, join(home, "door", "in", name));
    await until(() => {
      const ack = existsSync(log) && readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((line) => line.ack === name);
      expect(ack).toEqual({ ack: name });
    });
  };
  await door(tag + "-seed.json", { op: "seed", roomId, bots: [{ id: team, botId: clerk.id }], state: { version: 1, roomName: "Joined", instructions: "", host: "Host", me, people: [me, guest],
    bots: [{ id: "b1", name: "HostBot", color: "blue" }], teamBots: [{ id: team, name: "Clerk", color: "teal", owner: me.id }] } });
  await inApp({ group: line, joinedWorks: roomId, person: guest.id });
  await door(tag + "-line.json", { op: "line", roomId, entry: { id: tag + "-asked", author: { ...guest, kind: "person" }, text: `@Clerk ask them hold:${tag}-guest` } });
  const asked = await held(tag + "-guest");
  const answer = tool(asked, "ask_bot", { bot_id: bot.id, message: `give your helper work hold:${tag}-peer` });
  const peer = await held(tag + "-peer");
  await claim(peer, pane, bot);
  letGo(peer);
  expect(await answer).toContain("replied");
  await end(asked);
};

it("gives the owner's helper no request once a guest of a joined group had it work through another bot", async () => {
  const group = await newGroup("bridge");
  const pane = await ownHelper(group, "bridge-host");
  await guestUses("bridge", lead, group.id, pane);
  await reachesNobody(await woken(pane, "bridge-report"));
}, 180_000);

it("gives a helper opened on the second report of a helper from a teammate's alarm no request", async () => {
  const group = await newGroup("rings");
  await teammate(group)("@Lead check back later hold:rings-typed");
  const typed = await held("rings-typed");
  expect(await tool(typed, "wake_me", { at: new Date(Date.now() + 1_800_000).toISOString(), note: "check hold:rings-alarm" })).not.toMatch(/error/i);
  await end(typed);
  await rebootWith((routines) => {
    const alarm = routines.find((each) => each.sourceThreadId === group.threadId);
    alarm.nextRunAt = alarm.schedule.at = Date.now();
  });
  const alarm = await held("rings-alarm");
  const pane = await claim(alarm);
  await reachesNobody(alarm);
  await reachesNobody(await woken(pane, "rings-first"));
  const second = await woken(pane, "rings-second");
  const next = await claim(second);
  await reachesNobody(second);
  await reachesNobody(await woken(next, "rings-child"));
}, 180_000);

it("gives a helper from before this version no request", async () => {
  const group = await newGroup("older");
  const pane = randomUUID();
  const db = new DatabaseSync(join(dir, "messages.db"), { timeout: 5_000 });
  try { db.prepare("INSERT INTO pane_origins VALUES (?, ?, ?, NULL)").run(pane, lead.id, group.threadId); } finally { db.close(); }
  await reachesNobody(await woken(pane, "older-report"));
}, 180_000);

it.each(["a teammate's line", "a line of that PC's bot"])("gives a turn that answers the owner's line from their other PC together with %s no request", async (rider) => {
  const tag = rider === "a teammate's line" ? "one-petra" : "one-nova";
  const group = await newGroup(tag, true, [lead]);
  const owner = teammate(group, "Edna", true), petra = teammate(group);
  const bot = await nova(group, "Edna");
  await hostSays(group, `@Lead wait hold:${tag}-busy`);
  const busy = await held(tag + "-busy");
  await owner("@Lead count the owner-files");
  if (tag === "one-petra") await petra(`@Lead count the petra-files hold:${tag}-both`);
  else await bot(`@Lead count the petra-files hold:${tag}-both`, await petra("@Nova have Lead count"));
  letGo(busy);
  const both = await held(tag + "-both");
  expect(promptOf(both)).toMatch(/asked you: "[^"]*owner-files.*asked you: "[^"]*petra-files/);
  const pane = await claim(both);
  await reachesNobody(both);
  await reachesNobody(await woken(pane, tag + "-report"));
}, 180_000);

it("gives a report of the owner's helper no request while a shared helper's report comes with it, and one when it comes alone", async () => {
  const { group, pane } = await sharedHelper("mixed");
  const own = await ownHelper(group, "mixed-own");
  await report(pane, "DONE shared-one");
  await report(own, "DONE own-one hold:mixed-first");
  const first = await held("mixed-first");
  expect(promptOf(first)).toContain("shared-one");
  await reachesNobody(first);
  await report(own, "DONE own-two");
  await report(pane, "DONE shared-two hold:mixed-second");
  const second = await held("mixed-second");
  expect(promptOf(second)).toContain("own-two");
  await reachesNobody(second);
  const alone = await woken(own, "mixed-alone");
  expect(await messages(alone)).toEqual(SENT);
  await end(alone);
}, 180_000);

const asks = async (turn: Turn, expected: typeof SENT) => expect(await messages(turn), turn.name).toEqual(expected);
const works = (group: Group, bots: Bot[]) => until(async () => {
  const now = (await api("bots?messages=0")).groups.find((each: any) => each.id === group.id);
  expect([...new Set([now.busyBotId, ...now.replying.map((run: any) => run.id)].filter(Boolean))].sort()).toEqual(bots.map((bot) => bot.id).sort());
});

it("keeps each bot's own request while the owner's bot works and a teammate's line starts another beside it", async () => {
  const group = await newGroup("beside", true, [lead, side, mate]);
  const petra = teammate(group);
  await hostSays(group, "@Lead open a helper hold:beside-lead");
  const mine = await held("beside-lead");
  await petra("@Side open a helper hold:beside-side");
  const theirs = await held("beside-side");
  const own = await claim(mine), other = await claim(theirs, undefined, side);
  await asks(theirs, REFUSED);
  await asks(mine, SENT);
  letGo(theirs);
  await end(mine);

  // both helpers report in the same second
  await Promise.all([report(own, "DONE own hold:beside-own"), report(other, "DONE other hold:beside-other", side)]);
  const [first, second] = await Promise.all([held("beside-own"), held("beside-other")]);
  await Promise.all([asks(first, SENT), asks(second, REFUSED)]);
  const ownChild = await claim(first), otherChild = await claim(second, undefined, side);

  // the teammate's ends first, and its helper reports while the owner's works on
  letGo(second);
  await works(group, [lead]);
  const later = await woken(otherChild, "beside-other-later", side);
  await asks(later, REFUSED);
  await asks(first, SENT);
  // then the owner's ends first
  letGo(first);
  await works(group, [side]);
  const last = await woken(ownChild, "beside-own-later");
  await asks(last, SENT);
  await asks(later, REFUSED);
  letGo(later);
  await end(last);
  expect(await notices(group)).toBe(0);
  for (const name of ["beside-side", "beside-other", "beside-other-later"]) expect(started(name), name).toEqual([0, 0]);
}, 180_000);

it("gives a line the owner adds to a working bot to that bot alone, never to a teammate's turn in the main chat", async () => {
  const group = await newGroup("joins", true, [lead, side, mate]);
  await teammate(group)("@Lead count the files hold:joins-lead");
  const theirs = await held("joins-lead");
  await hostSays(group, "@Side draw it hold:joins-side");
  const mine = await held("joins-side");
  await hostSays(group, "@Side make it blue");
  await until(() => expect(prompts().filter((text) => text.includes("make it blue")).length).toBe(1));
  const pane = await claim(theirs);
  await asks(theirs, REFUSED);
  await asks(mine, SENT);
  letGo(mine);
  await end(theirs);
  await reachesNobody(await woken(pane, "joins-report"));
}, 180_000);

it.each(["their bot", "a webhook", "an alarm a teammate set", "a helper two people used", "a guest of another group"])("gives a turn that %s starts beside the owner's bot none of the owner's request, nor its helper, and leaves the owner's whole", async (who) => {
  const tag = "next-" + who.replace(/\W/g, "").slice(-6);
  const group = await newGroup(tag, true, [lead, side, mate]);
  const petra = teammate(group);
  const name = tag + "-side";
  // the owner's own routine: it may message the bots itself, its helper may not
  const itself = who === "a webhook";
  let start = async () => {};
  if (who === "their bot") {
    const robin = teammate(group, "Robin");
    const bot = await nova(group, "Petra");
    start = async () => { await bot(`@Side check the notes hold:${name}`, await robin("@Nova have Side check the notes")); };
  } else if (who === "a webhook") {
    await rebootWith((routines) => routines.push({ ...routine(group, name, Date.now() + 1_800_000, { webhook: true }), botId: side.id }));
    start = () => api(`routines/${name}/run`, "POST", {});
  } else if (who === "an alarm a teammate set") {
    await petra(`@Side check back later hold:${tag}-typed`);
    const typed = await held(tag + "-typed");
    expect(await tool(typed, "wake_me", { at: new Date(Date.now() + 1_800_000).toISOString(), note: "check hold:" + name })).not.toMatch(/error/i);
    await end(typed);
    const alarm = JSON.parse(readFileSync(join(dir, "routines.json"), "utf8")).routines.find((each: any) => each.sourceThreadId === group.threadId);
    expect(alarm.guest).toBe(true);
    start = () => api(`routines/${alarm.id}/run`, "POST", {});
  } else {
    const pane = await ownHelper(group, tag + "-host", side);
    if (who === "a guest of another group") await guestUses(tag, side, group.id, pane);
    else {
      await petra(`@Side give the helper work hold:${tag}-petra`);
      const used = await held(tag + "-petra");
      await claim(used, pane, side);
      await end(used);
    }
    start = () => report(pane, "DONE again hold:" + name, side);
  }
  await hostSays(group, `@Lead open a helper hold:${tag}-lead`);
  const mine = await held(tag + "-lead");
  await start();
  const theirs = await held(name);
  await works(group, [lead, side]);
  const own = await claim(mine), other = await claim(theirs, undefined, side);
  await asks(theirs, itself ? SENT : REFUSED);
  await asks(mine, SENT);
  letGo(theirs);
  await works(group, [lead]);
  const child = await woken(other, tag + "-child", side);
  await asks(child, REFUSED);
  letGo(child);
  await end(mine);
  await asks(await woken(own, tag + "-own"), SENT);
  expect(started(name), name).toEqual(itself ? [1, 1] : [0, 0]);
  expect(started(tag + "-child")).toEqual([0, 0]);
}, 180_000);
