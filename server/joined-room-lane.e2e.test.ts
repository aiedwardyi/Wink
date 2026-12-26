// A room this PC joined, through the real server: a teammate's read-only @ to a bot busy in its own 1:1 is answered on
// the bot's room lane. joined-room-hook.ts keeps the room's door on this PC. Each held turn names hold:<name> and
// answers once the test writes that file.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const HOOK = pathToFileURL(join(SERVER_DIR, "testing", "joined-room-hook.ts")).href;
const SIGNED_OUT = "signed-out-ask";
const ME = { id: "p1", name: "Sam" };
const TEAMMATE = { kind: "person", id: "p2", name: "Kim" } as const;

let child: ChildProcess;
let base = "";
let home: string;
let holds: string;
let prompts: string;
let ctl: string;
let stderr = "";
let commands = 0;
let rooms = 0;
let lines = 0;

type Room = { roomId: string; teamId: string };
type Prompt = { pid: number; argv: string[]; text: string };

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const poll = (fn: () => unknown, timeout = 15_000) => expect.poll(fn, { timeout, interval: 100 });
const ndjson = (path: string): any[] => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const open = (name: string) => writeFileSync(join(holds, name), "");
/** The engine turns whose own ask (the prompt's last hold marker) is name. */
const ran = (name: string): Prompt[] => ndjson(prompts).filter((row: Prompt) => [...row.text.matchAll(/\bhold:([\w-]+)/g)].at(-1)?.[1] === name);
const readOnly = (argv: string[]) => argv.includes("--no-chrome") && String(argv[argv.indexOf("--disallowedTools") + 1]).includes("Write");
const fullAccess = (argv: string[]) => !argv.includes("--no-chrome") && !String(argv[argv.indexOf("--disallowedTools") + 1]).includes("Write");
/** The asks a bot here answered in the room, in the order it posted. */
const answers = (room: Room) => ndjson(join(ctl, "out.ndjson")).filter((line) => line.answer?.roomId === room.roomId).map((line) => line.answer.replyToId);
const activity = async (botId: string) => {
  const bot = (await api("GET", "/api/bots")).body.bots.find((each: any) => each.id === botId);
  return [bot.busy, bot.activity];
};
/** What the room shows for this PC's bot: working, waiting or its error; {} when none. */
const turnOf = async (room: Room) => {
  const shown = (await api("GET", "/api/joined/rooms")).body.rooms.find((each: any) => each.roomId === room.roomId)?.myBots.find((bot: any) => bot.id === room.teamId);
  const { id: _id, botId: _botId, ...turn } = shown ?? {};
  return turn;
};
const door = async (command: Record<string, unknown>) => {
  commands += 1;
  const name = `${String(commands).padStart(5, "0")}.json`;
  writeFileSync(join(ctl, `${name}.tmp`), JSON.stringify(command));
  renameSync(join(ctl, `${name}.tmp`), join(ctl, "in", name));
  await poll(() => ndjson(join(ctl, "out.ndjson")).find((line) => line.ack === name)).toBeTruthy();
  expect(ndjson(join(ctl, "out.ndjson")).find((line) => line.ack === name).error).toBeUndefined();
};

const newBot = async (name: string, instanceId = "claude") => {
  const bot = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { name, modelSelection: { instanceId, model: "claude-fake" } })).status).toBe(200);
  return bot as { id: string };
};
/** A room this PC joined, with the bot in it as teamName. */
const joinRoom = async (bot: { id: string }, teamName: string): Promise<Room> => {
  rooms += 1;
  const room = { roomId: `room${rooms}`, teamId: `tb-${String(rooms).padStart(16, "A")}` };
  await door({ op: "seed", roomId: room.roomId, bots: [{ id: room.teamId, botId: bot.id }], state: {
    version: 1, roomName: `Team ${rooms}`, instructions: "", host: "Host", me: ME, people: [ME, { id: TEAMMATE.id, name: TEAMMATE.name }],
    bots: [{ id: "b1", name: "HostBot", color: "blue" }], teamBots: [{ id: room.teamId, name: teamName, color: "teal", owner: ME.id }],
  } });
  return room;
};
/** A line in the room; mine: this PC's person sent it. */
const hear = async (room: Room, author: Record<string, unknown>, text: string, mine = false) => {
  lines += 1;
  const id = `e${lines}`;
  await door({ op: "line", roomId: room.roomId, entry: { id, author, text }, mine });
  return id;
};
/** A 1:1 turn the engine has taken and holds open. */
const holdOneOnOne = async (bot: { id: string }, name: string) => {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `hold:${name} keep working` })).status).toBe(202);
  await poll(() => ran(name).length).toBe(1);
  await poll(() => activity(bot.id)).toEqual([true, "working"]);
};

beforeAll(async () => {
  home = createFixtureHome("omb-joined-lane-");
  holds = join(home, "holds");
  prompts = join(home, "prompts.ndjson");
  ctl = join(home, "door");
  for (const dir of [holds, join(ctl, "in"), join(home, ".orbit")]) mkdirSync(dir, { recursive: true });
  const instance = (environment: Record<string, string> = {}) => ({
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_PROMPT_LOG: prompts, ...environment },
    config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
  });
  const codex = {
    driver: "codex",
    environment: { FAKE_CODEX_MODE: "resume", FAKE_CODEX_TURN_LOG: join(home, "codex.ndjson"), FAKE_CODEX_MESSAGES: JSON.stringify([{ text: "Room answer" }]) },
    config: { cli: `"${process.execPath}" "${join(SERVER_DIR, "testing", "fake-codex-app-server.ts")}"` },
  };
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude: instance(), signedOut: instance({ FAKE_CLAUDE_SIGNED_OUT: SIGNED_OUT }), codex } }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["--import", HOOK, join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(port),
      JOINED_ROOM_CTL: ctl,
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  await vi.waitFor(async () => {
    if (!(await fetch(`${base}/api/health`).catch(() => null))?.ok) throw new Error(`server not up (exit ${child.exitCode}). stderr:\n${stderr}`);
  }, { timeout: 60_000, interval: 150 });
  // a joined-room route starts the door, which reads the test's commands
  expect((await api("GET", "/api/joined/rooms")).status).toBe(200);
}, 90_000);

afterAll(async () => {
  for (const name of ["typed1", "one1", "lane1", "one2", "own2", "own3", "one3", "one4", "l4a", "l4b", "one9", "privateAuto", "read-theirs", "read-mine"]) if (holds) open(name);
  child?.kill();
  await new Promise<void>((resolve) => (!child || child.exitCode !== null ? resolve() : child.once("close", () => resolve())));
  removeTestData(home);
});

describe("a joined room's mention while the bot's own turn runs", () => {
  it("resumes the room on its own engine while Auto is working in private", async () => {
    const bot = await newBot("Lee");
    const select = async (modelSelection: Record<string, string>) => {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection })).status).toBe(200);
    };
    const selection = async () => (await api("GET", "/api/bots")).body.bots.find((each: any) => each.id === bot.id).modelSelection;
    const starts = (text: string) => ndjson(join(home, "codex.ndjson")).filter((row) => row.text.includes(text)).length;
    await select({ instanceId: "codex", model: "gpt-fake-default", mode: "pinned" });
    const room = await joinRoom(bot, "LeeBot");
    const first = await hear(room, TEAMMATE, "@LeeBot first question");
    await poll(() => answers(room)).toEqual([first]);
    expect(starts("first question")).toBe(1);
    await select({ instanceId: "claude", model: "claude-opus-5-5", mode: "automatic" });
    await holdOneOnOne(bot, "privateAuto");
    const before = await selection();
    expect(before.instanceId).toBe("claude");
    const next = await hear(room, TEAMMATE, "@LeeBot second question");
    await poll(() => answers(room)).toEqual([first, next]);
    await poll(() => turnOf(room)).toEqual({});
    expect(starts("second question")).toBe(1);
    expect(await selection()).toEqual(before);
    expect(await activity(bot.id)).toEqual([true, "working"]);
    open("privateAuto");
  }, 60_000);

  it("marks the room, not the bot's own chat, for an answer that went to the room", async () => {
    const bot = await newBot("Ivy");
    const room = await joinRoom(bot, "IvyBot");
    const ask = await hear(room, TEAMMATE, "@IvyBot is the deck ready?");
    await poll(() => answers(room)).toEqual([ask]);
    await poll(() => turnOf(room)).toEqual({});
    expect((await api("GET", "/api/joined/rooms")).body.rooms.find((each: any) => each.roomId === room.roomId).unread).toBe(2);
    expect(Boolean((await api("GET", "/api/bots")).body.bots.find((each: any) => each.id === bot.id).unread)).toBe(false);
  }, 60_000);

  it.each([["read-theirs", TEAMMATE, false], ["read-mine", { kind: "person", ...ME }, true]] as const)("keeps the bot's own chat unread when a line in the room starts it (%s)", async (read, author, mine) => {
    const bot = await newBot("Una");
    const room = await joinRoom(bot, "UnaBot");
    const unread = async () => (await api("GET", "/api/bots")).body.bots.find((each: any) => each.id === bot.id).unread;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { unread: true })).status).toBe(200);
    const ask = await hear(room, author, "@UnaBot is the deck ready?", mine);
    await poll(() => answers(room)).toEqual([ask]);
    await poll(() => turnOf(room)).toEqual({});
    expect(await unread()).toBe(true);
    await holdOneOnOne(bot, read);
    expect(await unread()).toBe(false);
    open(read);
  }, 60_000);

  it("takes the bot's project folder from its person's own words only", async () => {
    const project = join(home, "kim-project");
    mkdirSync(project);
    const bot = await newBot("Fay");
    const room = await joinRoom(bot, "FayBot");
    const folder = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((each: any) => each.id === bot.id).rememberedProjectCwd;
    const asks: string[] = [];
    const say = async (author: Record<string, unknown>, text: string, mine: boolean) => {
      asks.push(await hear(room, author, `@FayBot ${text}`, mine));
      await poll(() => answers(room)).toEqual(asks);
      await poll(() => turnOf(room)).toEqual({});
      return folder();
    };
    expect(await say(TEAMMATE, `what is in ${project}?`, false)).toBeNull();
    expect(await say({ kind: "person", ...ME }, "and in short?", true)).toBeNull();
    expect(await say({ kind: "person", ...ME }, `look in ${project}`, true)).toBe(project);
  }, 60_000);

  it("answers a teammate's read-only ask on the room lane, once", async () => {
    const bot = await newBot("Ann");
    const room = await joinRoom(bot, "AnnBot");
    await holdOneOnOne(bot, "one1");
    const ask = await hear(room, TEAMMATE, "@AnnBot hold:lane1 is the deck ready?");
    await poll(() => ran("lane1").length).toBe(1);
    const [lane, own] = [ran("lane1")[0]!, ran("one1")[0]!];
    expect({ readOnly: readOnly(lane.argv), fullAccess: fullAccess(own.argv), apart: lane.pid !== own.pid }).toEqual({ readOnly: true, fullAccess: true, apart: true });
    expect(await turnOf(room)).toMatchObject({ working: true });
    open("lane1");
    await poll(() => answers(room)).toEqual([ask]);
    await poll(() => turnOf(room)).toEqual({});
    expect(await activity(bot.id)).toEqual([true, "working"]);
    open("one1");
    await poll(() => activity(bot.id)).toEqual([false, "idle"]);
    expect({ runs: ran("lane1").length, answers: answers(room), turn: await turnOf(room) }).toEqual({ runs: 1, answers: [ask], turn: {} });
  }, 60_000);

  it("gives the owner full access while private work continues", async () => {
    const bot = await newBot("Bea");
    const room = await joinRoom(bot, "BeaBot");
    await holdOneOnOne(bot, "one2");
    const ask = await hear(room, { kind: "person", ...ME }, "@BeaBot hold:own2 ship it", true);
    await poll(() => ran("own2").length).toBe(1);
    expect(fullAccess(ran("own2")[0]!.argv)).toBe(true);
    expect(await activity(bot.id)).toEqual([true, "working"]);
    open("one2");
    await poll(() => activity(bot.id)).toEqual([false, "idle"]);
    expect(await turnOf(room)).toMatchObject({ working: true });
    open("own2");
    await poll(() => answers(room)).toEqual([ask]);
    await poll(() => activity(bot.id)).toEqual([false, "idle"]);
    expect({ runs: ran("own2").length, turn: await turnOf(room) }).toEqual({ runs: 1, turn: {} });
  }, 60_000);

  it("starts private work while the joined room is working", async () => {
    const bot = await newBot("Sky");
    const room = await joinRoom(bot, "SkyBot");
    const ask = await hear(room, { kind: "person", ...ME }, "@SkyBot hold:own3 ship it", true);
    await poll(() => ran("own3").length).toBe(1);
    await holdOneOnOne(bot, "one3");
    expect(fullAccess(ran("one3")[0]!.argv)).toBe(true);
    open("own3");
    await poll(() => answers(room)).toEqual([ask]);
    expect(await activity(bot.id)).toEqual([true, "working"]);
    open("one3");
    await poll(() => activity(bot.id)).toEqual([false, "idle"]);
  }, 60_000);

  it("answers two mentions once each, in order", async () => {
    const bot = await newBot("Eve");
    const room = await joinRoom(bot, "EveBot");
    await holdOneOnOne(bot, "one4");
    const first = await hear(room, TEAMMATE, "@EveBot hold:l4a first?");
    const second = await hear(room, TEAMMATE, "@EveBot hold:l4b second?");
    await poll(() => ran("l4a").length).toBe(1);
    expect(ran("l4b")).toEqual([]);
    open("l4a");
    await poll(() => ran("l4b").length).toBe(1);
    expect(answers(room)).toEqual([first]);
    expect([readOnly(ran("l4a")[0]!.argv), readOnly(ran("l4b")[0]!.argv)]).toEqual([true, true]);
    expect(await activity(bot.id)).toEqual([true, "working"]);
    open("l4b");
    await poll(() => answers(room)).toEqual([first, second]);
    open("one4");
    await poll(() => activity(bot.id)).toEqual([false, "idle"]);
    expect({ runs: [ran("l4a").length, ran("l4b").length], answers: answers(room), turn: await turnOf(room) }).toEqual({ runs: [1, 1], answers: [first, second], turn: {} });
  }, 60_000);

  it("leaves the bot working when its lane turn finds the engine signed out", async () => {
    const bot = await newBot("Wes", "signedOut");
    const room = await joinRoom(bot, "WesBot");
    await holdOneOnOne(bot, "one9");
    await hear(room, TEAMMATE, `@WesBot ${SIGNED_OUT} status?`);
    await poll(() => turnOf(room)).toEqual({ error: "failed" });
    const signedOut = () => ndjson(prompts).filter((row: Prompt) => row.text.includes(SIGNED_OUT));
    expect(signedOut().map((row) => readOnly(row.argv))).toEqual([true]);
    expect(await activity(bot.id)).toEqual([true, "working"]);
    open("one9");
    await poll(() => activity(bot.id)).toEqual([false, "idle"]);
    expect({ runs: signedOut().length, turn: await turnOf(room) }).toEqual({ runs: 1, turn: { error: "failed" } });
  }, 60_000);
});

it("a question typed in the chat a joined group made for the bot marks the bot once answered", async () => {
  const bot = await newBot("Ivy");
  const room = await joinRoom(bot, "IvyBot");
  const roomName = `Team ${rooms}`;
  const ask = await hear(room, TEAMMATE, "@IvyBot is the deck ready?");
  await poll(() => answers(room)).toEqual([ask]);
  await poll(() => turnOf(room)).toEqual({});
  const listed = async () => (await api("GET", "/api/bots")).body.bots.find((each: any) => each.id === bot.id);
  // the room's chat is one of the bot's own chats in the list the app gets
  const chat = (await listed()).tasks.find((task: any) => task.title === roomName);
  expect(chat?.threadId).toBeTruthy();
  expect(chat.threadId).not.toBe((await listed()).threadId);
  // the person opens that chat and asks the bot something there
  expect((await api("POST", `/api/bots/${bot.id}/tasks/${chat.threadId}?messages=0`)).status).toBe(200);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "hold:typed1 why did you answer that?", threadId: chat.threadId });
  expect([sent.status, sent.body?.error]).toEqual([202, undefined]);
  await poll(() => ran("typed1").length).toBe(1);
  // a typed message clears the mark; the person now looks at another chat
  expect(Boolean((await listed()).unread)).toBe(false);
  const before = (await listed()).tasks.find((task: any) => task.threadId === chat.threadId).lastMessageAt;
  open("typed1");
  await poll(() => activity(bot.id)).toEqual([false, "idle"]);
  const after = await listed();
  // the answer is in that chat, and nothing went to the room
  expect(after.tasks.find((task: any) => task.threadId === chat.threadId).lastMessageAt).toBeGreaterThan(before);
  expect(answers(room)).toEqual([ask]);
  expect(Boolean(after.unread)).toBe(true);
}, 60_000);
