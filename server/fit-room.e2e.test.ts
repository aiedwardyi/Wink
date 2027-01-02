// Every way a turn starts on Jennova, over the real server and a chat as full as a real one: her room holds what is sent.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { GLIMMER_CHAT_SHARE } from "./drivers/local-inject.ts";
import { KEEP_GOING_INTERVAL_MS } from "./keep-going.ts";
import { mailboxGrant, mailboxSecretFor } from "./mailbox.ts";
import { loadProfileSyncSettings, saveProfileSyncSettings } from "./profile-sync.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { startSmallRoom, type RoomAsk } from "./testing/small-room.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { winkToolsIn } from "./testing/wink-tools.ts";

const CLI = join(import.meta.dirname, "testing", "fake-claude-cli.ts");
const BASE = `http://127.0.0.1:${await freePort()}`;
const ROOM = 16_384;
const NOTE = "DONE: the tide table is checked, the blue boat can leave at six.";
const ALARM = "Look at the tide table and say when the boats leave.";
const WEEKLY = "Count the lids every Monday.";
const STUCK = "pnpm install fails with EPERM on node_modules";
const JENNOVA = { instanceId: "glimmer", model: "glimmer-1.5" };
const CLAUDE = { instanceId: "other", model: "claude-opus-5-6" };
const starts = ["typed", "note", "alarm", "asked", "going", "resumed", "room", "lost", "late"] as const;
type Way = typeof starts[number];
/** Chats that stay on her for a while and then go on with Claude. */
const stays = ["by-note", "by-alarm", "by-ask", "in-a-group", "twice", "for-a-day", "over-a-restart"] as const;
type Stay = typeof stays[number];
const never = (stay: Stay) => (stay === "in-a-group" ? "never-in-a-group" : stay === "for-a-day" ? "never-for-a-day" : "never");
const nevers: readonly string[] = [...new Set(stays.map(never))];
/** What her server really takes from these chats: all it says, or less than any start. */
const holds: Record<string, number> = {
  "no-tools": ROOM, "no-big": ROOM, "no-space": 5_000, "no-space-room": 5_000, "quiet-note": 5_000, "quiet-alarm": 5_000, "quiet-ask": 5_000, "quiet-going": 5_000, "quiet-later": 5_000, "long-note": ROOM,
  "own-alarm": 5_000, "own-ask": 5_000, "own-note": 5_000, "own-report": 5_000,
  "one-report": 5_000, "two-reports": 5_000, "second-report": 5_000,
};
/** Groups where a helper's report waits for each of these bots from the first start on. */
const reports: Record<string, string[]> = { "group-one": ["one-report"], "group-two": ["two-reports", "second-report"], "group-own": ["own-report"] };
const bots: readonly string[] = [...starts, ...stays, ...nevers, ...Object.keys(holds), "cut-short", "own-line", "own-room", "own-join", "own-echo", "own-forum", "own-more", "own-reply", "own-second", "own-waited", "own-thumb", "own-talk", "own-group-reply", "own-group-second", "asker"];
const groups = { group: "room", "group-stay": "in-a-group", "group-never": "never-in-a-group", "group-space": "no-space-room", "group-one": "one-report", "group-two": "two-reports", "group-own": "own-report", "group-line": "own-room", "group-talk": "own-talk", "group-reply": "own-group-reply", "group-second": "own-group-second" };
const now = Date.now();
const day = 24 * 60 * 60_000;
const DOCK = "The harbor crew counted every crate twice and wrote the number on its lid. ";
const LONG_SUMMARY = Array.from({ length: 480 }, (_, crate) => `Crate ${crate} stands on the north dock, counted twice and signed for.`).join("\n");
const ROLE = `Keeps the lids in order and speaks in short lines. ${DOCK.repeat(100)}`;

let home: string;
let data: string;
let child: ChildProcess;
let env: NodeJS.ProcessEnv;
let terminal: Server;
let served = (): string | Promise<string> => "muse-15";
let room: Awaited<ReturnType<typeof startSmallRoom>>;

const api = async (method: string, path: string, body?: object, headers: Record<string, string> = {}): Promise<any> => {
  const res = await harnessFetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
  const answer = await res.json();
  expect(res.status, `${path}: ${JSON.stringify(answer)}`).toBeLessThan(300);
  return answer;
};
const say = (bot: string, text: string) => api("POST", `/api/bots/${bot}/messages`, { text });

const speaker = (botId: string) => ({ botId, name: `Harbor ${botId}`, color: "blue" });

/** As in the picture that started this: 59 asks with refs, a full record, 40 files, a long summary, notes past her share. */
function fullChat(thread: string, bot: string, record: object = {}, summary = DOCK.repeat(90), cutShort = false, waiting: object[] = []) {
  const rows: object[] = [];
  let parentId: string | null = null;
  const add = (row: object) => {
    const id = `${thread}-${rows.length}`;
    rows.push({ id, at: now - 40 * 60_000 + rows.length * 30_000, parentId, ...row });
    parentId = id;
  };
  for (let turn = 0; turn < 24; turn++) {
    add({ role: "user", kind: "text", text: `Line ${turn}: ${DOCK.repeat(turn % 3 + 1)}Crate ${turn} weighs ${turn + 40} kg.` });
    add({ role: "bot", kind: "text", text: `Answer ${turn}: ${DOCK.repeat(3)}`, ...(thread.startsWith("group") && bot.startsWith("own-") && { from: speaker(bot), turnLineId: parentId }), recorded: [0, 1].map((file) => ({ ref: `C:/Users/harbor/Desktop/Projects/dock-extras/dock-cards/day-12${turn}/CRATE-COUNT-${turn}-${file}.result.md`, label: "report" })) });
    if (turn === 12) add({ role: "bot", kind: "compaction", compaction: { v: 1, summary, coveredThroughId: parentId, firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 9_000, sourceMessageCount: 26 } });
  }
  if (cutShort) {
    for (let turn = 24; turn < 60; turn++) add({ role: turn % 2 ? "bot" : "user", kind: "text", text: `Line ${turn}: ${DOCK.repeat(24)}` });
    add({ role: "bot", kind: "compaction", compaction: { v: 1, summary: `Model summary unavailable; full transcript retained by Wink.\n${DOCK.repeat(120)}`, coveredThroughId: parentId, firstKeptId: null, contextWindow: ROOM, estimatedTokensBefore: 30_000, sourceMessageCount: 86, previousCompactionId: `${thread}-26` } });
  }
  for (const row of waiting) add({ role: "bot", kind: "note", ...row });
  writeFileSync(join(data, `messages-${thread}.json`), JSON.stringify({ activeLeafId: parentId, messages: rows }));
  writeFileSync(join(data, "task-state", `${thread}.json`), JSON.stringify({
    v: 1, threadId: thread, botId: bot, goal: DOCK.repeat(6), nextAction: DOCK.repeat(3),
    plan: Array.from({ length: 9 }, (_, step) => ({ step: `Step ${step}: ${DOCK}`, status: step < 5 ? "done" : "pending" })),
    completed: Array.from({ length: 12 }, (_, item) => ({ note: `Done ${item}: ${DOCK.repeat(3)}`, at: now - item * 60_000 })),
    evidence: Array.from({ length: 6 }, (_, item) => ({ kind: "file", ref: `D:/dock/lids-${item}.txt`, note: DOCK })),
    artifacts: Array.from({ length: 20 }, (_, item) => ({ ref: `C:/Users/harbor/Desktop/Projects/dock-extras/dock-cards/lists/LID-LIST-${item}.md`, label: `lid list ${item}` })),
    blockers: [], updatedAt: now - 60_000, updatedBy: "bot", flushReason: "turn-end", turnsAtWrite: 24, lastAskId: 59,
    asks: Array.from({ length: 59 }, (_, item) => ({
      id: `A${item + 1}`, ask: `Crate ${item + 1}: count it twice and write the number on the lid of the box`, ref: `day-1220/CRATE-COUNT-${item + 1}.md, waits for the tide of the ${item % 28 + 1}th`,
      ...(item === 2 && { shown: 0 }),
      status: item % 12 === 5 ? "waiting-for-user" : item % 9 === 4 ? "building" : "open", at: now - 9 * day + item * 60_000, changedAt: now - day + item * 60_000,
    })),
    ...record,
  }));
  return rows as Array<{ id: string }>;
}

beforeAll(async () => {
  room = await startSmallRoom({ room: ROOM, holds: (system) => holds[Object.keys(holds).find((bot) => named(system, bot)) ?? ""], models: () => served() });
  terminal = createServer((request, response) => {
    response.statusCode = request.url === "/v1/terminal/pane-counts" ? 200 : 404;
    response.end(JSON.stringify({ counts: {}, panes: {}, sessions: {} }));
  });
  await new Promise<void>((resolve) => terminal.listen(0, "127.0.0.1", resolve));
  home = createFixtureHome("omb-fit-room-");
  data = join(home, ".orbit");
  for (const dir of ["task-state", "holds", "sessions"]) mkdirSync(join(dir === "task-state" ? data : home, dir), { recursive: true });
  const cli = `"${process.execPath}" "${CLI}"`;
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
    glimmer: { driver: "glimmerAgent", config: { cli }, environment: { GLIMMER_BASE_URL: room.url, OPENMAUSBOT_PROBE_LOCAL_INJECT: "1", FAKE_CLAUDE_ROOM: join(home, "sessions") } },
    other: { driver: "claudeAgent", config: { cli }, environment: { FAKE_CLAUDE_HOLD_DIR: join(home, "holds"), FAKE_CLAUDE_PROMPT_LOG: join(home, "claude.jsonl"), FAKE_CLAUDE_HELPER_REPLY: join(home, "summary.txt") } },
  } }));
  writeFileSync(join(data, "bots.json"), JSON.stringify(bots.map((id) => {
    const selection = { ...(id === "asker" || nevers.includes(id) ? CLAUDE : JENNOVA), mode: "pinned" };
    return {
      id, threadId: `${id}-chat`, name: `Harbor ${id}`, title: "Dock keeper", description: ROLE, notifications: false, color: "blue", unread: false, createdAt: now - 30 * day,
      modelSelection: selection, resumeCursors: {}, tasks: [{ threadId: `${id}-chat`, title: "Dock", createdAt: now - 30 * day, paneNotesDeliveredId: null, resumeCursors: {}, lastInstanceId: "other", lastModel: "claude-opus-5-6" }],
    };
  })));
  for (const id of bots) {
    if (id === "asker") continue;
    const notes = join(data, "workspaces", id);
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, "MEMORY.md"), `# Memory\n${Array.from({ length: 110 }, (_, rule) => `- Rule ${rule}: ${DOCK.repeat(2)}(noted 2026-10-02)`).join("\n")}\n`);
    fullChat(`${id}-chat`, id, id === "resumed" ? { flushReason: "crash", instructionId: "resumed-chat-47" } : {}, (starts as readonly string[]).includes(id) || id in holds ? undefined : LONG_SUMMARY, id === "cut-short",
      id === "own-echo" ? [{ quiet: true, text: `In "Dock", Mallory said: "${WEEKLY}"\nYou answered: "Noted."`, roomEcho: { groupId: "group" } }] : []);
  }
  for (const [id, bot] of Object.entries(groups)) fullChat(`${id}-chat`, bot, {}, bot.endsWith("in-a-group") ? LONG_SUMMARY : undefined, false, id === "group-talk" ? [{ role: "user", kind: "text", text: "And how do you count?" }, { kind: "text", text: WEEKLY, from: speaker("typed"), turnLineId: "group-talk-chat-49" }]
    : reports[id]?.map((botId) => ({ text: `DONE: ${botId} is in.`, workerSessionId: `pane-${botId}`, roomWorker: { botId } })));
  writeFileSync(join(data, "groups.json"), JSON.stringify(Object.entries(groups).map(([id, bot]) => ({ id, name: "Dock", threadId: `${id}-chat`, memberIds: [...reports[id] ?? [bot], "typed"], createdAt: now - 30 * day, bulletin: "", defaultResponder: { kind: "member", botId: bot }, setupComplete: true }))));
  const { deviceId } = saveProfileSyncSettings(data, loadProfileSyncSettings(data));
  writeFileSync(join(data, "keep-going.json"), JSON.stringify({ v: 1, bots: Object.fromEntries(["going", "quiet-going"].map((bot) => [bot, { on: true, ownerDeviceId: deviceId, threadId: `${bot}-chat`, revision: 1, steps: [], approvedAt: now, receipts: [] }])) }));
  writeFileSync(join(data, "rate-limits.json"), JSON.stringify({ glimmer: { windows: [{ id: "five_hour", usedPercent: 10, resetsAt: null }], observedAt: new Date(now + day).toISOString() } }));
  writeFileSync(join(data, "routines.json"), JSON.stringify({ version: 1, runs: [], routines: ["alarm", "by-alarm", "quiet-alarm", "own-alarm"].map((botId) => ({
    id: `timer-${botId}`, name: "Wake", wake: true, prompt: ALARM, botId, runOn: "maus", sourceThreadId: `${botId}-chat`, durationMinutes: 30,
    enabled: true, schedule: { type: "once", at: now }, nextRunAt: now, createdAt: now - 1_000, updatedAt: now - 1_000,
  })) }));
  env = {
    HOME: home, USERPROFILE: home, OMB_PORT: new URL(BASE).port, OMB_USER_DATA: join(home, "user-data"), CLOCK_FILE: join(home, "clock"),
    OMB_TERMINAL_URL: `http://127.0.0.1:${(terminal.address() as AddressInfo).port}`, OMB_TERMINAL_TOKEN: "terminal", WINK_ROUTINES_AT_ONCE: "1",
    // each turn reads its session from the engine's folder again
    OMB_CLAUDE_SESSION_IDLE_MIN_MS: "1", OMB_CLAUDE_SESSION_IDLE_MS: "1",
  };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
  await boot();
  // helpers only the person's own turns ever gave work
  const store = new DatabaseSync(join(data, "messages.db"), { timeout: 5_000 });
  store.exec("CREATE TABLE IF NOT EXISTS owner_panes (pane TEXT PRIMARY KEY, bot TEXT NOT NULL)");
  for (const bot of ["own-note", "own-join", "own-report"]) store.prepare("INSERT INTO owner_panes VALUES (?, ?)").run(`pane-${bot}`, bot);
  store.close();
}, 60_000);

async function boot() {
  child = spawnHarness(process.execPath, ["--import", pathToFileURL(join(import.meta.dirname, "testing", "clock-hook.ts")).href, join(import.meta.dirname, "index.ts")], { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  child.stdout!.resume();
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error(stderr.slice(-2000));
    expect((await api("GET", "/api/instances")).instances.find((row: { instanceId: string }) => row.instanceId === "glimmer")?.snapshot.state).toBe("available");
  }, { timeout: 40_000, interval: 150 });
}
let checked = 0;
afterEach(() => {
  for (const { system, messages, tools } of room.asks.slice(checked)) {
    const text = system + "\n" + JSON.stringify([messages, tools]).replaceAll("\\n", "\n");
    expect.soft(winkToolsIn(text), system.match(/Harbor [\w-]+/)?.[0]).toEqual([]);
  }
  checked = room.asks.length;
});
afterAll(async () => {
  await stopHarness(child);
  await room?.close();
  await new Promise((resolve) => terminal.close(resolve));
  removeTestData(home);
});

const named = (system: string, bot: string) => new RegExp(`Harbor ${bot}(?![\\w-])`).test(system);
const heard = (way: string): RoomAsk[] => room.asks.filter((ask) => named(ask.system, way));
const spoken = (ask: RoomAsk) => ask.messages.map((message) => String(message.content)).join("\n");
const chat = async (way: string) => {
  const all = await api("GET", "/api/bots?messages=200");
  const group = Object.entries(groups).find(([, bot]) => bot === way)?.[0];
  return group ? all.groups.find((row: { id: string }) => row.id === group) : all.bots.find((row: { id: string }) => row.id === way);
};
const rows = async (way: string) => (await chat(way)).messages;
const summaries = async (way: string) => (await rows(way)).filter((row: { kind: string }) => row.kind === "compaction");
const post = (bot: string, text: string, pane = "pane-1") => api("POST", "/api/mailbox", { text, kind: "report" }, {
  "x-orbit-pane": pane, "x-orbit-bot": bot, "x-orbit-teacher": bot, authorization: `Bearer ${mailboxGrant(mailboxSecretFor(join(home, "user-data")), pane, bot, bot)}`,
});
/** What the turn held there signs its own calls with. */
const signed = async (hold: string) => {
  const held = join(home, "holds", `${hold}.argv`);
  await vi.waitFor(() => expect(existsSync(held)).toBe(true), { timeout: 20_000 });
  const { argv } = JSON.parse(readFileSync(held, "utf8"));
  const { env } = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers.agents;
  return { authorization: `Bearer ${env.OMB_COMMS_TOKEN}` };
};
const ask = async (bot: string, message: string) => {
  await say("asker", `Ask the dock keeper hold:${bot}`);
  void api("POST", "/api/internal/ask-bot", { toBotId: bot, message }, await signed(bot));
  await vi.waitFor(() => expect(heard(bot)).not.toEqual([]), { timeout: 20_000 });
  writeFileSync(join(home, "holds", bot), "");
};

const goOn = async (bot: string) => {
  // its first look only sets the mark, so the clock moves on until the second one
  let looks = 0;
  await vi.waitFor(() => {
    writeFileSync(join(home, "clock"), `+${++looks * (KEEP_GOING_INTERVAL_MS + 60_000)}`);
    expect(heard(bot)).not.toEqual([]);
  }, { timeout: 40_000, interval: 5_000 });
};

/** What starts a turn, and the words that must reach her whole. */
const ways: Record<Way, { words: string[]; start: () => Promise<unknown> }> = {
  typed: { words: ["Which boat leaves first?"], start: () => say("typed", "Which boat leaves first?") },
  note: { words: [NOTE], start: () => post("note", NOTE) },
  alarm: { words: [ALARM], start: async () => {} },
  asked: { words: ["How many lids are left?"], start: () => ask("asked", "How many lids are left?") },
  resumed: { words: ["The previous turn was interrupted. Continue from the conversation."], start: () => api("POST", "/api/bots/resumed/tasks/resumed-chat/resume", {}) },
  room: { words: ["Who counts the red crates?"], start: () => api("POST", "/api/groups/group/messages", { text: "Who counts the red crates?" }) },
  lost: { words: ["[The provider session could not be resumed.", "Is the red boat back?"], start: async () => {
    await say("lost", "Is the harbor open?");
    await vi.waitFor(async () => expect((await rows("lost")).at(-1)).toMatchObject({ role: "bot", text: "Noted." }), { timeout: 20_000, interval: 100 });
    for (const file of readdirSync(join(home, "sessions"))) if (readFileSync(join(home, "sessions", file), "utf8").includes("Is the harbor open?")) rmSync(join(home, "sessions", file));
    await say("lost", "Is the red boat back?");
  } },
  late: { words: ["Which boat leaves first?", "And which one last?"], start: async () => {
    const waiting: Array<(id: string) => void> = [];
    served = () => new Promise((resolve) => waiting.push(resolve));
    const first = say("late", "Which boat leaves first?");
    await vi.waitFor(() => expect(waiting).toHaveLength(1), { timeout: 1_000, interval: 5 });
    const both = [first, say("late", "And which one last?")];
    // answered after the server has the second one too
    await api("GET", "/api/health");
    served = () => "muse-15";
    for (const answer of waiting) answer("muse-15");
    await Promise.all(both);
  } },
  going: { words: ["[Agentic Mode] Start the first pending step"], start: () => goOn("going") },
};

it.each(Object.keys(ways) as Way[])("fits her room when it starts as %s", async (way) => {
  await ways[way].start();
  const start = await vi.waitFor(async () => {
    const sent = heard(way).find((ask) => spoken(ask).includes(ways[way].words.at(-1)!));
    const last = (await rows(way)).at(-1);
    expect([last.role, last.kind, Boolean(sent)]).toEqual(["bot", expect.stringMatching(/^(text|activity)$/), true]);
    return sent!;
  }, { timeout: 40_000, interval: 100 });
  expect.soft(start.refused).toBe(false);
  expect.soft(start.tokens).toBeLessThanOrEqual(ROOM * GLIMMER_CHAT_SHARE);
  for (const words of ways[way].words) expect.soft(spoken(start).includes(words), words).toBe(true);
  expect.soft(start.system.includes(ROLE.trim()), "her role").toBe(true);
  expect((await rows(way)).filter((row: { tool?: { name: string } }) => row.tool?.name.startsWith("error:"))).toEqual([]);
}, 90_000);

const use = (bot: string, modelSelection: object) => api("PATCH", `/api/bots/${bot}`, { modelSelection });
const toClaude = (bot: string): string[] => (existsSync(join(home, "claude.jsonl")) ? readFileSync(join(home, "claude.jsonl"), "utf8").trim().split("\n") : [])
  .map((row) => JSON.parse(row)).filter((row) => named(row.systemPrompt, bot)).map((row) => row.text);
/** What her or Claude's turn on that line was sent, once it is over. */
const answered = (bot: string, line: string) => vi.waitFor(async () => {
  const sent = [...heard(bot).map(spoken), ...toClaude(bot)].find((text) => text.includes(line));
  expect(sent, `${bot}: ${line}`).toBeTruthy();
  const { busy, messages } = await chat(bot);
  const { role, turnEnd } = messages.findLast((row: { kind: string }) => row.kind === "text");
  // a group is never busy: its answer says itself that the turn is over
  expect([role, busy ?? !turnEnd]).toEqual(["bot", false]);
  return sent!;
}, { timeout: 30_000, interval: 100 });
/** What Claude hears when the chat goes on with it. */
async function onClaude(bot: string, line: string): Promise<string> {
  const group = Object.entries(groups).find(([, member]) => member === bot)?.[0];
  await use(bot, CLAUDE);
  await (group ? api("POST", `/api/groups/${group}/messages`, { text: line }) : say(bot, line));
  return answered(bot, line);
}
const noted = async (bot: string, text: string) => {
  await post(bot, text);
  await answered(bot, text);
};
const CREW = "Who counts the red crates?";
/** What brings her into the chat, and how long she stays. */
const stay: Record<Stay, () => Promise<unknown>> = {
  "by-note": () => noted("by-note", NOTE),
  "by-alarm": () => answered("by-alarm", ALARM),
  "by-ask": async () => {
    await ask("by-ask", "How many lids are left?");
    await answered("by-ask", "How many lids are left?");
  },
  "in-a-group": async () => {
    await api("POST", "/api/groups/group-stay/messages", { text: CREW });
    await answered("in-a-group", CREW);
  },
  twice: async () => {
    await noted("twice", NOTE);
    await onClaude("twice", "Is the blue boat back?");
    await use("twice", JENNOVA);
    await noted("twice", "DONE: the lids are painted.");
  },
  "over-a-restart": async () => {
    await noted("over-a-restart", NOTE);
    await stopHarness(child);
    await boot();
  },
  "for-a-day": async () => {
    await noted("for-a-day", NOTE);
    for (let hour = 2; hour <= 26; hour += 2) {
      writeFileSync(join(home, "clock"), `+${hour * 60 * 60_000}`);
      await say("for-a-day", `Hour ${hour}: ${DOCK.repeat(20)}`);
      await answered("for-a-day", `Hour ${hour}: `);
    }
  },
};

it.each(Object.keys(stay) as Stay[])("gives Claude the whole chat back after a stay on her: %s", async (name) => {
  await stay[name]();
  const line = "Which crate is next?";
  const came = await onClaude(name, line);
  const whole = toClaude(never(name))[0] ?? await onClaude(never(name), line);
  expect(came).toContain(LONG_SUMMARY);
  const history = (text: string) => text.slice(text.indexOf(LONG_SUMMARY), text.lastIndexOf(line)).split("\n");
  expect(history(whole).filter((row) => !history(came).includes(row))).toEqual([]);
  expect(await summaries(name)).toHaveLength(1);
}, 150_000);

it("gives a chat its summary back that a stay on her had cut short", async () => {
  const whole = `Every crate has a number and a lid. ${DOCK.repeat(80)}`;
  writeFileSync(join(home, "summary.txt"), `SUMMARY\n${whole}`);
  await onClaude("cut-short", "Which crate is next?");
  await vi.waitFor(async () => expect(await summaries("cut-short")).toHaveLength(3), { timeout: 30_000, interval: 200 });
  await use("cut-short", JENNOVA);
  await noted("cut-short", NOTE);
  const came = await onClaude("cut-short", "And the one after that?");
  expect(came).toContain(whole.trim());
}, 120_000);

const errors = async (bot: string) => (await rows(bot)).filter((row: { tool?: { name: string } }) => row.tool?.name.startsWith("error:")).map((row: { tool: { name: string } }) => row.tool.name);
/** The chat once she has answered that often. */
const replied = (bot: string, times: number) => vi.waitFor(async () => {
  const now = await rows(bot);
  expect(now.filter((row: { role: string; text?: string }) => row.role === "bot" && row.text === "Noted.")).toHaveLength(times);
  return now;
}, { timeout: 30_000, interval: 100 });
const refusals = (bot: string) => heard(bot).map((asked) => asked.refused);

it("says in one line that a step filled her room, and answers the next message", async () => {
  await say("no-tools", "Look through the tide table read:20000 and name the first boat");
  await vi.waitFor(async () => expect([await errors("no-tools"), (await chat("no-tools")).busy]).toEqual([["error: This turn grew too long for Jennova 0.1"], false]), { timeout: 30_000, interval: 100 });
  await say("no-tools", "Which boat leaves first?");
  const all = await replied("no-tools", 1);
  expect(refusals("no-tools")).toEqual([false, true, false]);
  expect(all.filter((row: { tool?: { name: string } }) => row.tool?.name === "Read")).toHaveLength(1);
  expect(await errors("no-tools")).toHaveLength(1);
}, 60_000);

it("says in one line that a message alone is too big for her and takes the next one", async () => {
  await say("no-big", "crate ".repeat(11_000));
  await vi.waitFor(async () => expect(await errors("no-big")).toEqual(["error: This message is too big for Jennova 0.1"]), { timeout: 30_000, interval: 100 });
  await say("no-big", "Which boat leaves first?");
  await replied("no-big", 1);
  expect(refusals("no-big")).toEqual([true, false]);
  expect(await errors("no-big")).toHaveLength(1);
}, 60_000);

it("gives her a helper's long note whole, past her share", async () => {
  const long = `DONE: ${"한".repeat(4_000)} Do not ship this crate.`;
  await post("long-note", long);
  await replied("long-note", 1);
  expect(heard("long-note").map((asked) => [asked.refused, spoken(asked).includes(long)])).toEqual([[false, true]]);
}, 60_000);

it.each<[string, () => Promise<unknown>]>([
  ["quiet-note", () => post("quiet-note", NOTE)],
  ["quiet-alarm", async () => {}],
  ["quiet-ask", () => ask("quiet-ask", "How many lids are left?")],
  ["quiet-going", () => goOn("quiet-going")],
])("draws no error card on a turn nobody typed that she refuses: %s", async (bot, start) => {
  await start();
  await vi.waitFor(async () => expect([refusals(bot)[0], (await chat(bot)).busy]).toEqual([true, false]), { timeout: 30_000, interval: 100 });
  // the clock moved on for the tests before this one too, so Agentic Mode may have paused itself by now
  expect((await errors(bot)).filter((name: string) => !name.startsWith("error: Agentic Mode paused"))).toEqual([]);
  expect(JSON.stringify(await rows(bot))).not.toMatch(/too long|exceeds/i);
}, 60_000);

it.each<[string, () => Promise<unknown>]>([
  ["no-space", () => say("no-space", "Which boat leaves first?")],
  ["no-space-room", () => api("POST", "/api/groups/group-space/messages", { text: CREW })],
])("says in one line that she has no room for a chat somebody waits in: %s", async (bot, start) => {
  await start();
  await vi.waitFor(async () => expect(await errors(bot)).toEqual(["error: This chat needs more room than Jennova 0.1"]), { timeout: 30_000, interval: 100 });
  expect(refusals(bot)).toEqual([true]);
}, 60_000);

it("keeps a note she refused for the next turn, once", async () => {
  await post("quiet-later", NOTE);
  await vi.waitFor(async () => expect([refusals("quiet-later"), (await chat("quiet-later")).busy]).toEqual([[true], false]), { timeout: 30_000, interval: 100 });
  holds["quiet-later"] = ROOM;
  await say("quiet-later", "What did the helper say?");
  await replied("quiet-later", 1);
  await say("quiet-later", "And who counted?");
  await replied("quiet-later", 2);
  expect(refusals("quiet-later")).toEqual([true, false, false]);
  const last = heard("quiet-later").at(-1)!;
  expect(spoken(last).split(NOTE)).toHaveLength(2);
  expect(last.messages[1]!.content).toContain(NOTE);
  // her good turns here wake no other chat she refused
  expect(["quiet-note", "quiet-alarm", "quiet-ask"].map(refusals)).toEqual([[true], [true], [true]]);
}, 60_000);

/** A solved forum post by another bot, for a typed line with the same error. */
const solve = async () => {
  await say("asker", "Look around hold:forum");
  const signature = await signed("forum");
  const { id } = await api("POST", "/api/internal/board-post", { kind: "stuck", title: STUCK, body: STUCK }, signature);
  await api("POST", "/api/internal/board-post", { kind: "fix", title: "Fixed", body: `Close the dev server. ${WEEKLY}`, parent_id: id }, signature);
  writeFileSync(join(home, "holds", "forum"), "");
};

const OLDER = "Answer 23: The harbor";
/** A Reply to the bot's last answer there. */
const reply = (chat: string) => ({ replyToId: `${chat}-chat-48` });
const nothing = async () => {};

it.each<[string, string, true | undefined, () => Promise<unknown>, object?, (() => Promise<unknown>)?]>([
  ["own-line", "", true, nothing],
  ["own-room", "", true, nothing],
  ["own-more", "", true, nothing, {}, () => say("own-more", "And the lids?")],
  ["own-alarm", ALARM, undefined, nothing],
  ["own-ask", WEEKLY, undefined, () => ask("own-ask", WEEKLY)],
  ["own-note", NOTE, true, () => post("own-note", NOTE, "pane-own-note")],
  ["own-join", NOTE, true, nothing, {}, () => post("own-join", NOTE, "pane-own-join")],
  ["own-report", "DONE: own-report is in.", true, nothing],
  ["own-echo", `Mallory said: "${WEEKLY}"`, true, nothing],
  ["own-forum", WEEKLY, true, solve],
  ["own-reply", `quoted excerpt ---\n${OLDER}`, true, nothing, reply("own-reply")],
  ["own-second", `quoted excerpt ---\n${OLDER}`, true, nothing, {}, () => api("POST", "/api/bots/own-second/messages", { text: "And this?", ...reply("own-second") })],
  ["own-waited", `quoted excerpt ---\n${OLDER}`, true, async () => {
    await use("own-waited", CLAUDE);
    await say("own-waited", "Look around hold:own-waited-first");
    await signed("own-waited-first");
  }, { deliver: "after", ...reply("own-waited") }],
  ["own-thumb", "On “", true, async () => {
    await onClaude("own-thumb", "Look around");
    const { id } = (await rows("own-thumb")).findLast((row: { role: string; kind: string }) => row.role === "bot" && row.kind === "text");
    await api("POST", `/api/threads/own-thumb-chat/messages/${id}/reactions`, { emoji: "👍" });
  }],
  ["own-talk", `Harbor typed: ${WEEKLY}`, true, nothing],
  ["own-group-reply", `replying to Harbor own-group-reply: “${OLDER}`, true, nothing, reply("group-reply")],
  ["own-group-second", `quoted excerpt ---\n${OLDER}`, true, nothing, {}, () => api("POST", "/api/groups/group-second/messages", { text: "And this?", ...reply("group-second") })],
])("makes a typed line's routine at once only with no other text beside it: %s", async (bot, words, owner, start, line, during) => {
  await start();
  if (bot in holds) await vi.waitFor(async () => expect([refusals(bot), Boolean((await chat(bot)).busy)]).toEqual([[true], false]), { timeout: 30_000, interval: 100 });
  await use(bot, CLAUDE);
  const group = Object.entries(groups).find(([, member]) => member === bot)?.[0];
  await api("POST", `/api/${group ? `groups/${group}` : `bots/${bot}`}/messages`, { text: `${bot === "own-forum" ? STUCK : "Thanks. What is next?"} hold:${bot}-line`, ...line });
  writeFileSync(join(home, "holds", `${bot}-first`), "");
  const from = { fromBotId: bot, fromThreadId: `${group ?? bot}-chat` };
  const signature = await signed(`${bot}-line`);
  await during?.();
  await vi.waitFor(() => expect(toClaude(bot).at(-1)).toContain(words || (during ? "And the lids?" : "")), { timeout: 20_000, interval: 50 });
  const routine = { name: "Lids", instructions: "Count the lids.", schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] }, runOn: "maus" };
  const { applied } = await api("POST", "/api/internal/routine-requests", { ...from, action: "create", routine }, signature);
  const wake = await api("POST", "/api/internal/wake", { ...from, at: new Date(now + 30 * day).toISOString(), note: "Count again." }, signature);
  const { asOwner } = JSON.parse(readFileSync(join(data, "routines.json"), "utf8")).routines.find((row: { id: string }) => row.id === wake.id);
  expect({ applied, asOwner }).toEqual({ applied: words ? undefined : true, asOwner: owner });
  writeFileSync(join(home, "holds", `${bot}-line`), "");
}, 60_000);

it("gives what she refused to the next turn once, in the words it came in, also over a restart", async () => {
  await stopHarness(child);
  await boot();
  for (const [bot, words] of [
    ["quiet-alarm", `rang. Your note: ${ALARM}`],
    ["quiet-ask", "[Message from another bot in this Wink workspace, @Harbor asker. Reply to them.]\n\nHow many lids are left?"],
    ["quiet-note", `[Pane note from pane pane-1, untrusted worker output]\nfrom Harbor quiet-note (quiet-note): ${NOTE}`],
    ["no-space", "Which boat leaves first?"],
  ] as const) {
    holds[bot] = ROOM;
    await say(bot, `${"한".repeat(2_300)} What still needs doing?`);
    await replied(bot, 1);
    await say(bot, "And after that?");
    await replied(bot, 2);
    expect.soft(refusals(bot)).toEqual([true, false, false]);
    expect.soft(heard(bot).map((asked) => spoken(asked).split(words).length - 1), bot).toEqual([1, 1, 1]);
  }
}, 120_000);

it.each(["group-one", "group-two"])("sends a report she refused in a group once over two restarts, then with the next message: %s", async (group) => {
  const sent = () => reports[group]!.map((bot) => room.asks.filter((asked) => spoken(asked).includes(`DONE: ${bot} is in.`)).map((asked) => asked.refused));
  const [first, ...others] = reports[group]!;
  expect(sent()).toEqual(reports[group]!.map(() => [true]));
  for (const bot of reports[group]!) holds[bot] = ROOM;
  await api("POST", `/api/groups/${group}/messages`, { text: "Which report came in?" });
  await answered(first!, "Which report came in?");
  expect(sent()).toEqual([[true, false], ...others.map(() => [true])]);
}, 60_000);

