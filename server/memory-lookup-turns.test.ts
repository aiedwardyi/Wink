import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { beforeAll, expect, it, vi } from "vitest";

import { isSentByPerson, takenBack } from "../shared/open-question.ts";
import { DATA_DIR } from "./config.ts";
import { buildBrief } from "./live-call.ts";
import * as lookup from "./memory-lookup.ts";
import { pickMark, renderResting, RESTING_FILE } from "./note-rest.ts";
import { applyPicks, currentPicks, PICKS_FILE, promptTokens, REST } from "./picks.ts";
import { attachmentLabels } from "./replies.ts";
import type { BotRecord } from "./store.ts";
import { sliceBetween } from "./testing/source-slice.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { TurnRegistry } from "./turn-registry.ts";
import * as workspace from "./workspace.ts";

const bot = { id: randomUUID(), name: "Fern", modelSelection: { instanceId: "i", model: "m" } };
const query = "foyer glare";
const answer = "ivory vinyl";
const standing = "lilac stubs";
const memoryLookup = lookup.createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => join(DATA_DIR, "notes.md"), clock: () => 0 });
const take = vi.spyOn(memoryLookup, "take");

async function fixture(id: string, tweaks: string[] = [], older?: string) {
  workspace.ensureWorkspace(id);
  const save = (name: string, text: string) => writeFileSync(join(workspace.workspaceDir(id), "memory", name), text);
  const at = new Date(2026, 3, 2, 12).getTime();
  const text = applyPicks("", [
    ...(older ? [{ kind: "pick" as const, key: "Workshop access", picked: older, said: "", at: at - 60_000 }] : []),
    { kind: "pick", key: "Sign material", picked: `${answer} with ${"a matte border and ".repeat(18)}rounded corners`, said: "", at },
    ...tweaks.map((said, n) => ({ kind: "tweak" as const, key: "Sign material", said, at: at + (n + 1) * 60_000 })),
    { kind: "pick", key: "Ticket colour", picked: standing, said: "", at: at + 600_000 },
  ])!.text;
  const entry = currentPicks(text).find((each) => each.picked.startsWith(answer))!;
  save(PICKS_FILE, text);
  save(RESTING_FILE, renderResting([{ runId: "night-1-choices", at: at + 720_000, lines: [{
    kind: "pick", id: entry.id, text: `${entry.key}: ${entry.picked}`, why: "small-unused", back: false, mark: pickMark(entry), about: "entrance sign", keys: [query],
  }] }]));
  save("suppliers.md", [`- ${query} private supplier details`, ...Array.from({ length: 40 }, (_, n) => `- bracket ${n} weight ${n} grams`)].join("\n"));
  expect(workspace.restingNow(id).map((line) => line.id)).toEqual([entry.id]);
  await memoryLookup.refresh(id);
}

beforeAll(async () => {
  const was = { ...REST };
  Object.assign(REST, { bytes: 0, newest: 1 });
  await fixture(bot.id);
  return () => void Object.assign(REST, was);
});

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const routes = readFileSync(new URL("./bot-chat-routes.ts", import.meta.url), "utf8");
const section = (from: string, to: string) => sliceBetween(source, from, to, "index.ts");
const line = (fragment: string) => section(fragment, "\n");
type Sent = { system: string; prompt: string };
const dispatch = (body: string) => new Function("scope", ts.transpile(`with (scope) { ${body} }`, { target: ts.ScriptTarget.ESNext })) as (scope: object) => Sent;
const solo = dispatch([
  "const folded = [];",
  section("  const webhook = opts?.automationSource", "\n  // an edit hands"),
  section("  const resumeCursor =", "\n  const closedAsk ="),
  section("      const worksInWorkspace = supportsWorkspaceFiles", "\n      const skillInstructions"),
  section("        const ownerTurn = ", "\n        let system ="),
  "if (busy) { let registration;",
  section("      registration = turnRegistry.prepare(", "\n      const started = await dispatchAdapterTurn"),
  'turnRegistry.started("active", threadId); take.mockClear();',
  "{ const input = nextMessage, text = input, human = true, notes = [], turnOpts = {}, consumable = false, covered = false, pressure = null, replyTo = null, promptWithReply = line => line;",
  sliceBetween(routes, "const quoting = (line: string) => consumable", "const queuedPrompt =", "bot-chat-routes.ts"),
  "return { system: turnMemory, prompt }; } }",
  'return { system: turnMemory, prompt: recallNotes.join("\\n") };',
].join("\n"));
const room = dispatch([
  section("  const worksInWorkspace = supportsWorkspaceFiles(instance.driverKind);\n  const workspace =", "\n  // The room's folder"),
  section("  const notesShare = memoryShareOf(instance, selection.model);", "\n  const roomSystem ="),
  `const system = ${line("    (workspace && !webhook ?").replace(/\s*\+$/, "")};`,
  `return { system, ${line("text: [accountNote?.text, topics, atWork,").replace(/^text:/, "prompt:")} };`,
].join("\n"));
const council = dispatch(`${line("const persona = [...roomPersona(")} return { system: persona, prompt: "" };`);

type Turn = { kind: string; omitted: boolean; searched: boolean; path?: "room" | "joined" | "council" | "call"; opts?: { [key: string]: unknown }; shared?: boolean; member?: boolean; hidden?: boolean };
const turns: Turn[] = [
  { kind: "private chat", omitted: true, searched: true },
  { kind: "busy chat", omitted: true, searched: true },
  { kind: "own group", omitted: true, searched: true, path: "room" },
  { kind: "shared group owner", omitted: true, searched: true, path: "room", shared: true },
  { kind: "shared group member", omitted: true, searched: true, path: "room", shared: true, member: true },
  { kind: "bot mention in a shared group", omitted: true, searched: true, path: "room", shared: true },
  { kind: "guest", omitted: false, searched: false, path: "room", shared: true },
  { kind: "helper report", omitted: true, searched: true, opts: { cardContinuation: true, paneNoteWake: true, webReader: true } },
  { kind: "routine", omitted: true, searched: true, opts: { automationSource: "schedule", asOwner: true } },
  { kind: "alarm", omitted: true, searched: true, opts: { automationSource: "schedule" } },
  { kind: "another bot", omitted: true, searched: true, opts: { commsDepth: 1 } },
  { kind: "another PC", omitted: true, searched: true, path: "joined", opts: { groupReply: true, asOwner: true, transcriptText: query } },
  { kind: "member on another PC", omitted: true, searched: true, path: "joined", opts: { groupReply: true, guest: true, transcriptText: query } },
  { kind: "guest on another PC", omitted: false, searched: false, path: "joined", opts: { groupReply: true, guest: true } },
  { kind: "webhook", omitted: false, searched: false, hidden: true, opts: { automationSource: "webhook" } },
  { kind: "council", omitted: false, searched: false, path: "council" },
];
const engines = ["claudeAgent", "codex", "grokAgent", "museAgent", "antigravityAgent", "glimmerAgent", "acp", "boxAgent"];
const table = engines.flatMap((driverKind) => turns.map((turn) => driverKind === "boxAgent"
  ? { ...turn, driverKind, omitted: false, searched: false, hidden: true } : { ...turn, driverKind }));
table.push({ kind: "live call", omitted: false, searched: false, path: "call", driverKind: "voice" });

async function send({ path, opts, shared, member, kind, driverKind, id, max }: Turn & { driverKind: string; id?: string; max?: number }, memory = memoryLookup): Promise<Sent> {
  if (path === "call") {
    // SAFETY: buildBrief reads only the identity and model selection here.
    return { system: await buildBrief(bot as unknown as BotRecord, [], "Sam", Date.now()), prompt: "" };
  }
  const joined = path === "joined";
  const busy = kind === "busy chat";
  const guest = kind.startsWith("guest");
  const threadId = randomUUID();
  const side = joined || kind === "routine" ? new Set([threadId]) : new Set();
  const message = { id: "now", kind: "text", role: "user", text: query, guest: guest || opts?.guest, roomEntryId: "entry" };
  const mention = kind === "bot mention in a shared group";
  const history = mention ? [
    { ...message, text: "checking in" },
    { ...message, id: "tag", roomEntryId: "tagged", role: "bot", from: { botId: "author" } },
    { ...message, id: "later", roomEntryId: "other", role: "bot", from: { botId: "peer" }, text: "unrelated reply" },
  ] : [message];
  const group = { hosted: shared ? { roomId: "shared" } : undefined };
  const scope = {
    ...workspace, ...lookup, memoryLookup: memory, bot: id ? { ...bot, id } : bot, botId: id ?? bot.id, threadId, opts, instance: { driverKind }, instanceId: "i", cfg: {}, memoryNotesEnabled: () => true,
    task: { resumeCursors: {} }, rewound: false, fresh: true, recycled: false, resume: false, live: {}, model: "m", memoryShareOf: () => max === undefined ? undefined : { picks: max },
    turnStartedByUser, ownChat: !path, ownTools: false, lane: false, beside: false, commsDepth: opts?.commsDepth ?? 0, attachmentLabels, isSentByPerson, takenBack,
    notOwnerChats: () => side, roomTaskThreads: () => joined ? side : new Set(), joinedRoomThreads: joined ? side : new Set(), guestRoster: guest ? new Set([bot.id]) : undefined,
    text: busy ? "What time is it?" : joined || path === "room" ? `previous conversation\n${query}` : opts?.paneNoteWake ? "report ready" : query, paneNotes: opts?.paneNoteWake ? [query] : [],
    busy, nextMessage: query, take, turnRegistry: new TurnRegistry(), isUnattended: () => false, integrations: {}, rootId: null, verifyDoc: { fixTurn: () => undefined }, importOpen: false, resumedLine: () => undefined,
    activeMessages: [{ ...message, id: "before", text: "private history", tool: { ok: true, verb: "read", detail: { input: "prior.md" } } }, message],
    userMessage: message, store: { toldSession: () => undefined, row: () => message }, restBack: { opens: () => undefined }, supportsPrivateForumRecall: () => false,
    guest, forGuests: guest, guestChain: guest || member, guestAsked: member, webhook: false, group, authority: member ? "ask" : undefined, answering: message.id,
    cardContinuation: undefined, hop: mention ? 1 : 0, history, chainAnswer: mention ? "tagged" : undefined, PANE_WAKE_PROMPT: "wake", workers: { text: [] },
    latestUser: message, selection: bot.modelSelection, parallel: false, slot: threadId, roomThreadId: threadId, accountNote: undefined, topics: "", atWork: "", restNote: undefined,
    duoNote: () => "", guests: {}, finishedNotice: "", roomPauseNotice: () => "", detailedRepliesEnabled: () => true, member: undefined, sharing: [],
    roomPersona: () => [], userName: "Sam", bulletinLine: () => "", guestsHere: () => "", heard: [], owner: false,
  };
  return (path === "room" ? room : path === "council" ? council : solo)(scope);
}

it.each(table)("$kind on $driverKind (left out $omitted, looked up $searched)", async (turn) => {
  take.mockClear();
  const { system, prompt } = await send(turn);
  const omitted = system.includes(standing) && !system.includes(answer);
  const searched = take.mock.calls.length > 0;
  expect(omitted && !searched, "never leave out a choice without lookup").toBe(false);
  expect({ omitted, searched }).toEqual({ omitted: turn.omitted, searched: turn.searched });
  expect(system.includes(standing)).toBe(!turn.hidden);
  expect(system.includes(answer)).toBe(!turn.hidden && !turn.omitted);
  expect(prompt.includes(answer)).toBe(turn.searched);
  if (turn.searched && turn.kind === "private chat") expect(prompt).toContain("private supplier details");
  if (turn.searched && (turn.path === "joined" || turn.path === "room")) {
    const call = take.mock.calls[0]!;
    expect(call[3]).toBe(query);
    expect(call[6]?.recent ?? []).toEqual([]);
    expect(call[6]?.file).toBeUndefined();
    expect(prompt).not.toContain("private supplier details");
  }
});

it("keeps answers in front before an index is available", async () => {
  const cold = lookup.createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined });
  const { system } = await send({ ...turns[0]!, driverKind: "codex" }, cold);
  expect(system).toContain(answer);
});

it.each(["older edit", "clipped ending"])("keeps room-visible wording without showing the hidden %s", async (kind) => {
  const id = randomUUID();
  const hidden = "retired supplier";
  const latest = "bronze lettering";
  await fixture(id, kind === "older edit" ? [hidden, "white backing", "copper trim", latest] : [`${latest} ${"with trim ".repeat(10)}${hidden}`]);
  const original = workspace.picksPrompt(id, { nights: [] });
  expect(original).toContain(latest);
  expect(original).not.toContain(hidden);
  const { system, prompt } = await send({ ...turns.find((turn) => turn.member)!, driverKind: "codex", id });
  const shown = [system, prompt].join("\n");
  expect(shown).not.toContain(hidden);
  expect(shown).toContain(latest);
});

it("keeps a choice outside a room's original prompt budget private", async () => {
  const max = 1;
  expect(workspace.picksPrompt(bot.id, { nights: [], max })).not.toContain(answer);
  const { system, prompt } = await send({ ...turns.find((turn) => turn.member)!, driverKind: "codex", max });
  expect([system, prompt].join("\n")).not.toContain(answer);
});

it("tells a room how many of its answers rest, where its window has the space", async () => {
  const said = "[1 older choice rests in memory/decisions.md. Search there before you say something was never decided.]";
  const { system } = await send({ ...turns.find((turn) => turn.member)!, driverKind: "codex" });
  expect(system).toContain(said);
  expect(system.replace(said, "")).not.toMatch(/sign material/i);
  expect(workspace.picksPrompt(bot.id, { shared: true })).toBe(workspace.picksPrompt(bot.id, { shared: true, delivered: system }));
  const open = workspace.picksPrompt(bot.id, { nights: [] });
  expect(open).not.toContain(said);
  const max = promptTokens(workspace.picksPrompt(bot.id, { shared: true }));
  for (const [room, told] of [[max + 200, true], [max - 1, false]] as const) expect(workspace.picksPrompt(bot.id, { shared: true, max: room }).includes(said)).toBe(told);
});

it("does not fill a rested choice's space with a previously hidden room answer", async () => {
  const id = randomUUID();
  const hidden = "Always meet by the service entrance";
  await fixture(id, [], hidden);
  const max = 276;
  const original = workspace.picksPrompt(id, { nights: [], max });
  expect(original).toContain(answer);
  expect(original).not.toContain(hidden);
  const { system, prompt } = await send({ ...turns.find((turn) => turn.member)!, driverKind: "codex", id, max });
  const shown = [system, prompt].join("\n");
  expect(shown).not.toContain(hidden);
  expect(shown.split(answer)).toHaveLength(2);
});

it("takes the turn's memory prompt only from recallTurn", () => {
  const callers = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !/\.test\.ts$|^testing[\\/]/.test(file))
    .filter((file) => /\b(?:memorySystemPrompt|picksPrompt)\b/.test(readFileSync(join(import.meta.dirname, file), "utf8")));
  expect(callers.sort(), "use recallTurn, or keep every choice in front").toEqual(["index.ts", "live-call.ts", "memory-lookup.ts", "workspace.ts"]);
  expect(/\bimport\s*\{[^}]*\bmemorySystemPrompt\b/.test(source)).toBe(false);
  expect(source.match(/\bmemorySystemPrompt\(/g)).toHaveLength(2);
});
