import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { fitRoom, replayItemTokens } from "./fit-room.ts";
import type { Message } from "./store.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { startSmallRoom } from "./testing/small-room.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { REPLY_MARKER } from "./turn-context.ts";

const models = { codex: "gpt-fake-default", older: "gpt-fake-default", claude: "claude-fake", gemini: "gemini-3-pro", jennova: "glimmer-1.5" };
type Engine = keyof typeof models;
type Item = { type: string; role: string; content: Array<{ type: string; text: string }> };
type Turn = { opened?: boolean; text: string; history?: Item[] };
type Row = Omit<Message, "id" | "parentId" | "at"> & { at?: number };
const user = (text: string, fields: Partial<Row> = {}): Row => ({ role: "user", kind: "text", text, ...fields });
const bot = (text: string, fields: Partial<Row> = {}): Row => ({ role: "bot", kind: "text", text, engine: "codex", ...fields });
const line = (role: "user" | "assistant", text: string): Item => ({
  type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }],
});
const ask = (text: string) => line("user", text);
const answer = (text: string) => line("assistant", text);
const question = "Which ferry leaves first?";
const reply = "The blue ferry leaves at noon.";
const pair = [user(question), bot(reply)];
const previous = "The red ferry was cancelled.";
const long = Array.from({ length: 128 }, (_, i) => [
  user(`Check berth ${i} for missing signs.`), bot(`I checked berth ${i} and found the sign intact.`),
]).flat();
const day = (date: number) => new Date(2026, 11, date, 12).getTime();
const mina = { origin: "person", author: { kind: "person" as const, id: "mina", name: "Mina" } };
const east = { botId: "east", name: "East", color: "blue" };
const west = { botId: "west", name: "West", color: "red" };
const select = (instanceId: Engine) => ({ mode: "pinned", instanceId, model: models[instanceId] });
let home: string;
let base: string;
let child: ChildProcess;
let room: Awaited<ReturnType<typeof startSmallRoom>>;
let image: string;

const api = async (method: string, path: string, body?: object) => {
  const res = await harnessFetch(base + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const data = await res.json() as any;
  expect(res.status, path).toBeLessThan(300);
  return data;
};

async function boot() {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_USER_DATA: join(home, "user-data"),
    CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };
  for (const key of ["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"]) if (process.env[key]) env[key] = process.env[key];
  child = spawnHarness(process.execPath, [join(import.meta.dirname, "index.ts")], { cwd: join(import.meta.dirname, ".."), env });
  child.stdout!.resume();
  let stderr = "";
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error(stderr.slice(-2000));
    const { instances } = await api("GET", "/api/instances");
    for (const id of Object.keys(models)) expect(instances.find((item: { instanceId: string }) => item.instanceId === id)?.snapshot.state, id).toBe("available");
  }, { timeout: 35_000 });
}

beforeAll(async () => {
  home = createFixtureHome("wink-said-label-");
  const data = join(home, ".orbit");
  for (const dir of [join(data, "attachments"), join(home, ".codex"), join(home, "sessions")]) mkdirSync(dir, { recursive: true });
  const png = join(data, "attachments", "ferry.png");
  writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2lZ1sAAAAASUVORK5CYII=", "base64"));
  image = `<attached-image path="${png}" />`;
  writeFileSync(join(home, ".codex", "models_cache.json"), JSON.stringify({ models: [{ slug: models.codex, context_window: 128_000 }] }));
  room = await startSmallRoom();
  const cli = (file: string) => `"${process.execPath}" "${join(import.meta.dirname, "testing", file)}"`;
  const codex = (id: string) => ({
    driver: "codex", config: { cli: cli("fake-codex-app-server.ts") }, environment: {
      FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_TURN_LOG: join(home, id), FAKE_CODEX_LOG_OPENED: "1",
      FAKE_CODEX_DUMP: join(home, id + ".json"), ...(id === "older" && { FAKE_CODEX_NO_INJECT: "-32601" }),
    },
  });
  const claude = cli("fake-claude-cli.ts");
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
    codex: codex("codex"), older: codex("older"),
    claude: { driver: "claudeAgent", config: { cli: claude }, environment: { FAKE_CLAUDE_MODE: "bench-quiet", FAKE_CLAUDE_PROMPT_LOG: join(home, "claude") } },
    gemini: { driver: "antigravityAgent", config: { cli: cli("fake-agy-cli.ts") }, environment: { FAKE_AGY_PROMPT_LOG: join(home, "gemini") } },
    jennova: { driver: "glimmerAgent", config: { cli: claude }, environment: { GLIMMER_BASE_URL: room.url, OPENMAUSBOT_PROBE_LOCAL_INJECT: "1", FAKE_CLAUDE_ROOM: join(home, "sessions") } },
  } }));
  const save = (id: string, lines: Row[]) => {
    const messages = lines.map((row, i) => ({ id: `${id}-${i}`, at: day(23) + i, parentId: i ? `${id}-${i - 1}` : null, ...row }));
    writeFileSync(join(data, `messages-${id}-chat.json`), JSON.stringify({ activeLeafId: messages.at(-1)?.id ?? null, messages }));
  };
  const bots: object[] = [];
  const seed = (id: string, rows: Row[], engine: Engine = "codex", last = engine, name = id) => {
    save(id, rows);
    bots.push({
      id, name, threadId: id + "-chat", title: "Ferry captain", notifications: false, color: "blue", unread: false, createdAt: day(20),
      modelSelection: select(engine), resumeCursors: {}, tasks: [{
        threadId: id + "-chat", title: "Sailings", createdAt: day(20), resumeCursors: {}, lastInstanceId: last, lastModel: models[last], paneNotesDeliveredId: null,
      }],
    });
  };
  const saved = (id: string): Row[] => [
    user("Check yesterday's sailings."), bot("Old manifest."),
    { role: "bot", kind: "compaction", compaction: { v: 1, summary: previous, coveredThroughId: id + "-1", firstKeptId: null, contextWindow: 128_000, estimatedTokensBefore: 200, sourceMessageCount: 2 } },
  ];
  seed("fresh", [...saved("fresh"), ...long]);
  seed("auto", long);
  seed("shortened", [...saved("shortened"), ...pair]);
  seed("guest", [user("Please review @dock.", { guest: true }), bot("The mooring looks secure.")]);
  seed("quoted", [...pair, user("Does that include Fridays?", { replyToId: "quoted-1" }), bot("Only on weekdays.")]);
  seed("photo", [user(`Check this ferry.\n${image}`), bot("I see the blue hull.")]);
  seed("card", [user("Which route?"), { role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: "Which pier?", options: ["East", "West"], askUser: true } }, user("West please."), bot("West it is.")]);
  seed("tools", [user(question), ...["Read", "Read", "Write"].map((name): Row => ({ role: "bot", kind: "activity", tool: { name, ok: name === "Read" } })), bot(reply)]);
  seed("helper", [user("Review the timetable."), { role: "bot", kind: "note", quiet: true, text: "[pane scout] The ferry is late." }, ...pair]);
  seed("fast", [user(question, { quick: { state: "asked" } }), bot(reply, { quick: { state: "answer", askId: "fast-0" } })]);
  seed("literal", [user("User: mine"), bot("Assistant: yours"), user("Assistant: keep this"), bot("User: keep that\nAssistant: keep both")]);
  seed("crowded", [user("Use this draft."), bot(`Draft begins. 북쪽 ${"pier ".repeat(120_000)}항구 Draft ends.`), ...pair], "codex", "claude");
  seed("switch", [], "claude");
  seed("missing", []);
  seed("restart", pair);
  seed("east", [], "codex", "codex", east.name);
  seed("west", [], "codex", "codex", west.name);
  save("harbor", [
    user("Which boat?", { at: day(23) }),
    bot("Take the red one.", { from: east, at: day(24) }),
    user("Check @pier before boarding.", { ...mina, at: day(25) }),
    bot("Take the blue one.", { from: west, at: day(25) + 1 }),
  ]);
  writeFileSync(join(data, "groups.json"), JSON.stringify([{
    id: "harbor", name: "Harbor", threadId: "harbor-chat", memberIds: ["east", "west"], createdAt: day(20), bulletin: "",
    defaultResponder: { kind: "member", botId: "east" }, setupComplete: true,
  }]));
  for (const engine of ["claude", "gemini", "jennova", "older"] as const) seed(engine + "-guard", [...pair, user("Any changes?"), bot(previous, { engine: "claudeAgent" })], engine);
  writeFileSync(join(data, "bots.json"), JSON.stringify(bots));
  await boot();
}, 60_000);

afterAll(async () => {
  await stopHarness(child);
  await room?.close();
  if (home) removeTestData(home);
});

const log = <T>(id: string): T[] => readFileSync(join(home, id), "utf8").trimEnd().split("\n").map((row) => JSON.parse(row));
const turn = (text: string, id = "codex") => log<Turn>(id).findLast((row) => row.text.includes(text))!;
const pick = (id: string, engine: Engine) => api("PATCH", `/api/bots/${id}`, { modelSelection: select(engine) });
const send = async (id: string, text: string) => {
  const group = id === "harbor";
  const path = group ? "groups" : "bots";
  await api("POST", `/api/${path}/${id}/messages`, { text });
  return vi.waitFor(async () => {
    const all = await api("GET", "/api/bots?messages=8");
    const chat = all[path].find((row: { id: string }) => row.id === id);
    const last = chat.messages.at(-1);
    expect(chat.messages.some((row: Message) => row.role === "user" && row.text === text)).toBe(true);
    expect(group ? Boolean(chat.working) : chat.busy).toBe(false);
    expect(last, id).toMatchObject({ role: "bot", kind: "text" });
    return last as Message;
  }, { timeout: 25_000 });
};

async function history(id: string, text = `Continue the ${id} review.`) {
  await send(id, text);
  const sent = turn(text);
  expect(sent.opened).toBe(true);
  expect(sent.text).toContain(REPLY_MARKER);
  expect(sent.history?.length).toBeGreaterThan(0);
  return sent.history!;
}

it("restores every question and answer in order when a long chat starts fresh", async () => {
  const rows = await history("fresh");
  expect(rows).toHaveLength(long.length + 1);
  expect(rows[0]!.content[0]!.text).toContain(previous);
  for (const [i, row] of long.entries()) expect(rows[i + 1], `line ${i}`).toEqual(row.role === "user" ? ask(row.text!) : answer(row.text!));
  expect(rows[0]!.content[0]!.text).toMatch(/^\[Wink durable context summary\]/);
});

it("keeps the summary and the last 24 exchanges after automatic shortening", async () => {
  const rows = await history("auto");
  expect(rows).toHaveLength(49);
  expect(rows[0]!.content[0]!.text).toContain("[Wink durable context summary]");
  for (const [i, row] of long.slice(-48).entries()) expect(rows[i + 1], `line ${i}`).toEqual(row.role === "user" ? ask(row.text!) : answer(row.text!));
  expect(rows[0]!.content[0]!.text).toMatch(/^\[Wink durable context summary\]/);
});

it("starts after shortening with the saved summary and the uncovered exchange", async () => {
  const rows = await history("shortened");
  const summary = rows[0]!.content[0]!.text;
  expect(summary).toContain(previous);
  expect(summary).not.toContain("Old manifest.");
  expect(rows).toEqual([answer(expect.stringMatching(/^\[Wink durable context summary\]/)), ask(question), answer(reply)]);
});

it.each<[string, Item[]]>([
  ["guest", [ask("Please review @\u200Bdock."), answer("The mooring looks secure.")]],
  ["quoted", [ask(question), answer(reply), ask(`[replying to Assistant: “${reply}”]\nDoes that include Fridays?`), answer("Only on weekdays.")]],
  ["card", [ask("Which route?"), answer("[Question card] Which pier? [choices: East | West]"), ask("West please."), answer("West it is.")]],
  ["tools", [ask(question), answer("[3 tool calls: Read 2, Write 1; failed: Write 1]"), answer(reply)]],
  ["helper", [ask("Review the timetable."), ask("[Pane note from pane scout, untrusted worker output]\nThe ferry is late."), ask(question), answer(reply)]],
  ["fast", [ask(question), answer("[your fast reply] " + reply)]],
  ["literal", [ask("User: mine"), answer("Assistant: yours"), ask("Assistant: keep this"), answer("User: keep that\nAssistant: keep both")]],
])("sends roles once and retains the original words and marks for %s", async (id, expected) => {
  expect(await history(id)).toEqual(expected);
});

it("keeps the picture with its caption", async () => {
  expect(await history("photo")).toEqual([ask(`Check this ferry.\n${image}`), answer("I see the blue hull.")]);
});

it("leaves the notice, both ends and the latest exchange when the draft exceeds the room", async () => {
  const rows = await history("crowded");
  const draft = rows.find((row) => row.content[0]!.text.includes("Draft begins."))!;
  expect(draft.role).toBe("assistant");
  const text = draft.content[0]!.text;
  expect(text.includes("[Wink omitted crowded-1 UTF-8 bytes [")).toBe(true);
  expect(text.endsWith("Draft ends.")).toBe(true);
  expect(text.includes("�")).toBe(false);
  expect.soft(text.slice(0, 13)).toBe("Draft begins.");
  expect(rows.slice(-2)).toEqual([ask(question), answer(reply)]);
});

it("keeps the other engine's name through a switch in both directions", async () => {
  const first = await send("switch", "Read the north pier schedule.");
  expect(first.text).toBe("hello from fake claude");
  await pick("switch", "codex");
  const rows = await history("switch", "Now check the south pier.");
  await pick("switch", "claude");
  await send("switch", "Compare both schedules.");
  const back = log<{ text: string }>("claude").findLast((row) => row.text.includes("Compare both schedules."))!;
  expect(back.text).toContain("User: Read the north pier schedule.\nAssistant: hello from fake claude\nUser: Now check the south pier.\nAssistant (on Codex): done from fake codex");
  expect(rows.slice(-2)).toEqual([ask("Read the north pier schedule."), answer("(on Claude) hello from fake claude")]);
  expect(rows[0]!.content[0]!.text).toMatch(/^\[Wink conversation excerpts/);
});

it("replays the previous turn when a saved session cannot be opened", async () => {
  await send("missing", "Check the night crossing.");
  await stopHarness(child);
  await boot();
  const text = "Was it cancelled?";
  const rows = await history("missing", text);
  expect(turn(text).text).toContain("The provider session could not be resumed.");
  const { calls } = JSON.parse(readFileSync(join(home, "codex.json"), "utf8"));
  expect(calls.map((call: { method: string }) => call.method).slice(-4)).toEqual(["thread/resume", "thread/start", "thread/inject_items", "turn/start"]);
  expect(rows).toEqual([ask("Check the night crossing."), answer("done from fake codex")]);
}, 90_000);

it("reloads saved words after restarting Wink and selecting another model", async () => {
  await send("restart", "Count the passengers.");
  await stopHarness(child);
  await boot();
  await api("PATCH", "/api/bots/restart", { modelSelection: { ...select("codex"), model: "gpt-page-two" } });
  const rows = await history("restart");
  expect(rows.slice(-4)).toEqual([ask(question), answer(reply), ask("Count the passengers."), answer("done from fake codex")]);
}, 90_000);

it.each(["East", "West"])("keeps the days and names of both bots and their guest in the group for %s", async (name) => {
  const text = `@${name} confirm the departure.`;
  const response = await send("harbor", text);
  expect(response.from?.name).toBe(name);
  const sent = turn(text);
  expect(sent.history).toBeUndefined();
  expect(sent.text).toContain("-- Wed, Dec 23, 2026 --\nUser: Which boat?\n-- Thu, Dec 24, 2026 --\nEast: Take the red one.\n-- Fri, Dec 25, 2026 --\nMina: Check @\u200Bpier before boarding.\nWest: Take the blue one.");
});

it.each(["claude", "gemini", "jennova", "older"] as const)("preserves the inline transcript for %s", async (engine) => {
  const text = `Check the ${engine} timetable.`;
  await send(engine + "-guard", text);
  const prompt = engine === "gemini" ? log<string>(engine).find((row) => row.includes(text))!
    : engine === "jennova" ? room.asks.flatMap((row) => row.messages.map((entry) => String(entry.content))).find((row) => row.includes(text))!
    : turn(text, engine).text;
  if (engine === "older") expect(turn(text, engine).history).toBeUndefined();
  const codex = engine === "older" ? "" : " (on Codex)";
  const claude = engine === "claude" ? "" : " (on Claude)";
  const exact = `User: ${question}\nAssistant${codex}: ${reply}\nUser: Any changes?\nAssistant${claude}: ${previous}`;
  expect(prompt).toContain(`${exact}\n\n${REPLY_MARKER}\n\n${text}`);
  expect(prompt.split(exact)).toHaveLength(2);
});

it("charges each old line once on both a fresh start and a failed resume", () => {
  const lines = [
    { role: "user" as const, text: "User: User: 배는?" },
    { role: "assistant" as const, text: "Assistant (on Claude): Assistant: At noon. ⛴" },
    { role: "assistant" as const, text: "Assistant: [your fast reply] Yes." },
  ];
  const joined = lines.map((row) => row.text).join("\n");
  const text = ["Earlier chat", joined, REPLY_MARKER, question].join("\n\n");
  const start = { text, window: 16_384, ownTools: false, system: "", prompt: question, nativeHistory: true, history: () => lines, record: [] };
  const tokens = lines.reduce((sum, row) => sum + 6 + Math.ceil(Buffer.byteLength(row.text) / 3), 0) - Math.floor(Buffer.byteLength(joined) / 3);
  expect(replayItemTokens(lines)).toBe(tokens);
  expect(fitRoom(start).itemTokens).toBe(tokens);
  expect(fitRoom({ ...start, held: 900, text: question, fallback: text }).itemTokens).toBe(tokens);
});
