// A hidden wake that shows nothing leaves its chat as it was; one that shows something marks it and pops up once.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR, showToolCallsEnabled } from "./config.ts";
import { buildNotification, type Notification } from "./notify.ts";
import { RoutineManager, routineRunCard, type RoutineManagerOptions } from "./routines.ts";
import { setWake } from "./self-wake.ts";
import { Store, type Message } from "./store.ts";
import { evalSlice } from "./testing/source-slice.ts";
import { turnAddedMessage } from "./turn-reply.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
function find(node: ts.Node, test: (node: ts.Node) => boolean): ts.Node | undefined {
  return test(node) ? node : ts.forEachChild(node, (child) => find(child, test));
}
const text = (test: (node: ts.Node) => boolean) => find(parsed, test)?.getText(parsed) ?? "";
const fn = (name: string) => text((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
const option = (name: string) => text((node) => ts.isPropertyAssignment(node) && node.name.getText(parsed) === name);

const START = Date.UTC(2026, 10, 14, 1, 0, 0);
let files = 0;
beforeEach(() => {
  mkdirSync(DATA_DIR, { recursive: true });
  vi.useFakeTimers({ toFake: ["Date"], now: START });
});
afterEach(() => { vi.useRealTimers(); });

type Row = Omit<Message, "id" | "at">;
const tool = (name: string, ok = true): Row => ({ role: "bot", kind: "activity", tool: { name, ok } });
const SILENT: Row[] = [tool("Read"), tool("memory.save"), tool("mcp__agents__update_task_state"), tool("Bash", false)];
const SHOWN: Array<[string, Row]> = [
  ["words", { role: "bot", kind: "text", text: "The report is ready." }],
  ["a card", { role: "bot", kind: "options", card: { title: "Choose", subtitle: "Continue?", options: ["Yes", "No"] } }],
  ["a picture", { role: "bot", kind: "screen", image: "result.png", shown: true }],
  ["an error row", tool("error: turn failed", false)],
];

async function rig(chat: "1:1" | "group", ordinary = false, sameMoment = false) {
  vi.setSystemTime(START);
  const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
  const bot = store.createBot({ name: "Echo" }, { seedMessages: false })!;
  const group = chat === "group" ? store.createGroup("Team", [bot.id])! : undefined;
  const threadId = (group ?? bot).threadId;
  const popups: Notification[] = [];
  const deps = {
    store, bot, routineRunCard, turnAddedMessage, buildNotification, showToolCallsEnabled, cfg: {}, profileSyncSettings: { deviceId: "pc" },
    notify: (popup: Notification | null) => { if (popup) popups.push(popup); },
    turnStartedAtMs: new Map(), paneNoteTurnThreads: new Set(), joinedRoomThreads: new Set(),
  };
  const body = [
    ...["routineSourceOwner", "routineSourceThread", "routineRunFallbackText", "wakeShown", "syncRoutineRunToSource"].map(fn),
    `function ended(event, routineRun, settledReply, addedMessage) {
      const reply = settledReply?.text ?? "";
      const routineHeld = false, routineReportThread = routineRun && routineSourceThread(routineRun);
      const routineReportGroup = routineReportThread ? store.groupByThread(routineReportThread) : undefined;
      ${text((node) => ts.isIfStatement(node) && node.expression.getText(parsed) === "!routineHeld")}
    }`,
    `return { ended, options: { onRunChanged: syncRoutineRunToSource, ${[option("onRunFailed"), option("wakeShown") || (fn("wakeShown") && "wakeShown")].filter(Boolean).join(", ")} } };`,
  ].join("\n");
  const js = ts.transpileModule(`function make() {${body}}`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  const index = evalSlice<any>(deps, `${js}\nreturn make();`, "rig deps in server/quiet-wake.test.ts");
  let elapsed = 0;
  const options: RoutineManagerOptions = {
    now: Date.now, uptime: () => elapsed,
    file: join(DATA_DIR, `quiet-${++files}.json`), emit: () => {}, botState: () => "ready",
    createTask: () => ({ threadId }), startTurn: async () => {}, startChatTurn: async () => {}, ...index.options,
  };
  let routines = new RoutineManager(options);
  const at = START + 10 * 60_000;
  if (ordinary) routines.create(
    { name: "Check in", prompt: "Look", botId: bot.id, durationMinutes: 60, schedule: { type: "once", at } },
    { requestId: "ask", messageId: "card", botId: bot.id, threadId, action: "create", fingerprintVersion: 1, fingerprint: "ask" },
  );
  else expect(setWake(routines, { botId: bot.id, threadId, at: new Date(at).toISOString(), note: "look again" }).ok).toBe(true);
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "An earlier answer.", ...(group ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}) });
  elapsed = at - START;
  vi.setSystemTime(at);
  if (sameMoment) store.appendMessage(threadId, { role: "bot", kind: "text", text: "An answer in the same millisecond." });
  await routines.tick();
  const id = routines.listRuns()[0]!.id;
  expect(routines.listRuns()[0]!.status).toBe("running");
  if (chat === "1:1") routines.commitWakeChat(id, threadId);
  const rows: Message[] = [];
  return {
    popups, store, bot, threadId, rows,
    unread: () => Boolean(group ? store.group(group.id)!.unread : store.bot(bot.id)!.unread),
    run: () => routines.listRuns()[0]!,
    miss: () => index.options.onRunChanged({ ...routines.listRuns()[0]!, status: "missed", startedAt: undefined }),
    cancel: () => routines.cancelRun(id),
    typedTurn: (reply: string, addedMessage: boolean) => index.ended({ threadId, turnId: "typed" }, null, { text: reply }, addedMessage),
    clock: (move: number) => vi.setSystemTime(at + move),
    show(row: Row, botId = bot.id) {
      vi.setSystemTime(Date.now() + 1000);
      rows.push(store.appendMessage(threadId, group ? { ...row, from: { botId, name: "Bot", color: "blue" } } : row));
    },
    end(how: "completed" | "failed" | "restart") {
      vi.setSystemTime(at + 45 * 60_000);
      if (how === "restart") {
        routines.stop();
        routines = new RoutineManager(options);
        return;
      }
      const ok = how === "completed";
      const event = { type: "turn.completed", eventId: "e", provider: "claudeAgent", threadId, turnId: "turn", createdAt: "", ok, ...(ok ? {} : { stopReason: "interrupted" }) } as never;
      const reply = rows.findLast((row) => row.kind === "text");
      const run = routines.handleRuntimeEvent(event, bot.id, reply?.id);
      if (!group) index.ended(event, run, reply, turnAddedMessage(rows, 0));
    },
  };
}

const ENDS = ["completed", "failed", "restart"] as const;

it.each(ENDS.flatMap((how) => [["1:1", how], ["group", how]] as const))("a wake in a %s that shows nothing and ends %s leaves no mark", async (chat, how) => {
  const r = await rig(chat);
  for (const row of SILENT) r.show(row);
  if (chat === "group") r.show({ role: "bot", kind: "text", text: "Another bot's answer." }, "other");
  r.end(how);
  expect(r.run().status).toBe(how === "completed" ? "completed" : "failed");
  expect({ unread: r.unread(), popups: r.popups }).toEqual({ unread: false, popups: [] });
  if (chat === "1:1" && how === "completed") expect(r.run().seenAt).toBe(r.run().finishedAt);
});

it("shows the interruption if a restart cuts a wake before the bot answers", async () => {
  const r = await rig("1:1");
  r.end("restart");
  const card = r.store.routineRunRow(r.threadId, r.run().id)?.routineRun;
  expect(card).toMatchObject({ status: "failed", error: "Wink restarted while this alarm was running" });
  expect(card?.wake).toBeUndefined();
  expect(card?.instruction).toBeUndefined();
  expect(r.popups).toEqual([]);
});

it.each(["1:1", "group"] as const)("a missed or cancelled wake in a %s leaves no mark", async (chat) => {
  const missed = await rig(chat);
  missed.miss();
  const cancelled = await rig(chat);
  await cancelled.cancel();
  expect(cancelled.run().status).toBe("cancelled");
  for (const r of [missed, cancelled]) expect({ unread: r.unread(), popups: r.popups }).toEqual({ unread: false, popups: [] });
});

it.each(ENDS.flatMap((how) => SHOWN.map(([name, row]) => [name, how, row] as const)))("a wake that shows %s and ends %s marks the chat and pops up once", async (name, how, row) => {
  const r = await rig("1:1");
  for (const each of SILENT) r.show(each);
  r.show(row);
  r.end(how);
  expect(r.unread()).toBe(true);
  expect(r.popups.map((popup) => popup.kind)).toEqual([how === "completed" ? "done" : "routine-failed"]);
  if (name === "words" && how === "completed") expect(r.popups[0]!.body).toBe("The report is ready.");
  expect(r.run().seenAt).toBeUndefined();
});

it("a group wake cut by a restart after it spoke still marks the group", async () => {
  const r = await rig("group");
  r.show(SHOWN[0]![1]);
  r.end("restart");
  expect({ unread: r.unread(), popups: r.popups.length }).toEqual({ unread: true, popups: 1 });
});

it.each(ENDS.flatMap((how) => [["1:1", how], ["group", how]] as const))("an ordinary routine in a %s that ends %s still marks its chat", async (chat, how) => {
  const r = await rig(chat, true);
  for (const row of SILENT) r.show(row);
  r.end(how);
  expect(r.unread()).toBe(true);
  expect(r.popups).toHaveLength(chat === "group" && how === "completed" ? 0 : 1);
});

const chip = (extra: Partial<NonNullable<Message["comm"]>>): Row => ({ role: "bot", kind: "activity", tool: { name: "Message" }, comm: { groupId: "pair", withBotId: "peer", withName: "Peer", withColor: "blue", ...extra } });
const OTHERS: Array<[string, Row]> = [
  ["the hidden note about a group answer", { role: "bot", kind: "note", quiet: true, text: "You answered in a group.", roomEcho: { groupId: "group" } }],
  ["a group line the person took home", { role: "bot", kind: "note", quiet: true, text: "Sam: hello", takenHome: true }],
  ["a teammate's message", chip({ peer: "from" })],
  ["a teammate's reply to an earlier ask", { ...chip({ peer: "reply", taskId: "ask", mailKey: "ask:reply:chat" }), text: "Here it is." }],
  ["another routine's card", { role: "bot", kind: "routine.run", text: "Routine completed", routineRun: { runId: "other", routineId: "other", routineName: "Other", status: "completed", runOn: "maus", scheduledFor: 1 } }],
];

it.each(ENDS.flatMap((how) => OTHERS.map(([name, row]) => [name, how, row] as const)))("%s in the chat of a silent wake that ends %s is not the wake's", async (_name, how, row) => {
  const r = await rig("1:1");
  r.show(tool("Read"));
  r.show(row);
  r.end(how);
  expect({ unread: r.unread(), popups: r.popups }).toEqual({ unread: false, popups: [] });
  if (how === "completed") expect(r.run().seenAt).toBe(r.run().finishedAt);
});

const ASKS: Array<[string, Row, Partial<Message>]> = [
  ["a question", { role: "bot", kind: "options", card: { title: "Choose", subtitle: "Continue?", options: ["Yes", "No"] } }, { card: { title: "Choose", subtitle: "Continue?", options: ["Yes", "No"], answered: "Yes" } }],
  ["a key request", { role: "bot", kind: "secret", secret: { target: "xaiApiKey", label: "Key", description: "Connect", placeholder: "Key", helpUrl: "https://example.com", requestKey: "k" } }, { secret: { target: "xaiApiKey", label: "Key", description: "Connect", placeholder: "Key", helpUrl: "https://example.com", requestKey: "k", provided: true } }],
  ["a connector request", { role: "bot", kind: "connector", connector: { slug: "github", label: "GitHub", description: "Connect", status: "required", resumeKey: "k" } }, { connector: { slug: "github", label: "GitHub", description: "Connect", status: "connected", resumeKey: "k" } }],
];
it.each(ASKS)("a wake that asked with %s is shown while it is open, and brings nothing once it is answered and the wake ends without a word", async (_name, ask, answered) => {
  const open = await rig("1:1");
  open.show(ask);
  open.end("completed");
  expect({ unread: open.unread(), popups: open.popups.length }).toEqual({ unread: true, popups: 1 });
  const r = await rig("1:1");
  r.show(ask);
  r.store.patchMessage(r.threadId, r.rows[0]!.id, answered);
  r.store.patchBot(r.bot.id, { unread: false });
  r.end("completed");
  expect({ unread: r.unread(), popups: r.popups, seen: r.run().seenAt }).toEqual({ unread: false, popups: [], seen: r.run().finishedAt });
});

it("an answer the person took back while the wake ran brings nothing", async () => {
  const r = await rig("1:1");
  r.show(SHOWN[0]![1]);
  const [answer] = r.rows;
  r.store.branchMessage(r.threadId, answer!.id, "Say it another way.");
  expect(r.store.activePath(r.threadId).some((row) => row.id === answer!.id)).toBe(false);
  r.rows.length = 0;
  r.end("completed");
  expect({ unread: r.unread(), popups: r.popups }).toEqual({ unread: false, popups: [] });
});

it("a row stored in the same millisecond, before the wake began, is not the wake's", async () => {
  const r = await rig("1:1", false, true);
  r.end("completed");
  expect({ unread: r.unread(), popups: r.popups }).toEqual({ unread: false, popups: [] });
});

it.each(ENDS)("what the same bot posted into the group from another chat is not a wake's that ends %s", async (how) => {
  const r = await rig("group");
  r.show({ role: "bot", kind: "text", text: "Posted from its own chat.", posted: true });
  r.end(how);
  expect({ unread: r.unread(), popups: r.popups }).toEqual({ unread: false, popups: [] });
});

it.each([[true, 1], [false, 0]])("the pop-up of a typed turn asks what the mark asks (%s)", async (added, count) => {
  const r = await rig("1:1");
  r.typedTurn("Here is the plan.", added);
  expect({ unread: r.unread(), popups: r.popups.length }).toEqual({ unread: added, popups: count });
});

it("a clock set back while the wake runs does not hide what it said", async () => {
  const r = await rig("1:1");
  r.clock(-120_000);
  r.show(SHOWN[0]![1]);
  r.end("completed");
  expect(r.popups[0]?.replyAt).toBe(r.rows[0]!.at);
  expect({ unread: r.unread(), said: r.popups.map((popup) => popup.body), seen: r.run().seenAt }).toEqual({ unread: true, said: ["The report is ready."], seen: undefined });
});

it("an older row from another PC that lands after the wake's words does not hide them", async () => {
  const r = await rig("1:1");
  const earlier = r.store.activePath(r.threadId)[0]!;
  r.show(SHOWN[0]![1]);
  const theirs: Message = { id: "from-other-pc", at: START + 60_000, role: "user", kind: "text", text: "Typed on the laptop.", parentId: earlier.id };
  r.store.applySyncChanges(r.bot.id, r.threadId, [{ cursor: 0, kind: "row", rowId: theirs.id, value: theirs, conflict: false }]);
  expect(r.store.messagesFor(r.threadId).at(-1)!.id).toBe(theirs.id);
  r.end("completed");
  expect({ unread: r.unread(), said: r.popups.map((popup) => popup.body), seen: r.run().seenAt }).toEqual({ unread: true, said: ["The report is ready."], seen: undefined });
});
