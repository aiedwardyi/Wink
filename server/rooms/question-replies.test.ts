import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import ts from "typescript";
import { expect, it, vi } from "vitest";

import { createGroupRoutes } from "../group-routes.ts";
import { RoomTurnDeadline, RoomTurnStallRegistry, roomTurnTimeoutMessage } from "../room-turn-timeout.ts";
import { ownTurnReply } from "../turn-reply.ts";
import { TurnRegistry } from "../turn-registry.ts";
import { messageDatabase } from "../message-db.ts";
import { RepeatDetector, repeatCall } from "../repeat-detector.ts";
import { Store } from "../store.ts";
import { RoomReplies, taggedQuestion } from "./question-replies.ts";
import { ownLineDeps } from "../testing/own-lines.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

function fixture(count = 2) {
  const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
  const bots = Array.from({ length: count }, (_, i) => store.patchBot(store.createBot().id, { name: "Bot" + i })!);
  const group = store.createGroup("Discussion", bots.map(bot => bot.id));
  const thread = group.threadId;
  const line = store.appendMessage(thread, { role: "user", kind: "text", text: "@Bot0 @Bot1 Which?" });
  const update = vi.fn();
  const replies = new RoomReplies(store, update);
  const roots = (id: string) => [id];
  return { store, bots, group, thread, line, replies, roots, update };
}

it("keeps the trigger on named members in the typed question", () => {
  const { bots, group, line } = fixture();
  expect(taggedQuestion(group, bots, line.text!)).toBe(true);
  for (const text of ["@everyone Which?", "@Bot0 @Bot1 go", "@Bot0 <pasted-text>\n@Bot1\n</pasted-text> ?", "@Bot0 @Bot0 ?"]) {
    expect(taggedQuestion(group, bots, text)).toBe(false);
  }
  expect(taggedQuestion({ ...group, dm: true }, bots, line.text!)).toBe(false);
});

it.each([false, true])("runs independent responders against one snapshot, shared folder %s", async shared => {
  const { replies, group, bots, line, roots, store, thread } = fixture();
  const first = deferred();
  const second = deferred();
  const unblock = deferred();
  const started: string[] = [];
  const done = replies.run(group, line, bots, shared ? () => ["work"] : roots, () => false, async run => {
    started.push(run.bot.id);
    if (run.bot.id === bots[0].id) {
      first.resolve();
      await unblock.promise;
    } else second.resolve();
    expect(run.snapshot!.messages.at(-1)?.id).toBe(line.id);
    expect(run.snapshot!.messages.some(m => m.role === "bot")).toBe(false);
    run.save({ role: "bot", kind: "text", text: run.bot.name });
    run.finish();
  });
  await first.promise;
  store.appendMessage(thread, { role: "user", kind: "text", text: "next question?" });
  if (!shared) await second.promise;
  expect(started).toHaveLength(shared ? 1 : 2);
  unblock.resolve();
  await done;
  const saved = new Store(() => ({ instanceId: "fake", model: "fake" })).messagesFor(thread).filter(row => row.roomReplyId);
  expect(saved.map(row => row.text).sort()).toEqual(bots.map(bot => bot.name));
  expect(saved.every(row => row.turnLineId === line.id)).toBe(true);
  expect(new Set(saved.map(row => row.roomReplyId)).size).toBe(2);
});

it("isolates duplicate driver request IDs, Stop, timeout, reconnect and late completions", async () => {
  const { replies, group, bots, line, roots, store, thread } = fixture();
  const ids: string[] = [];
  const gate = deferred();
  await replies.run(group, line, bots, roots, () => false, async run => {
    run.delta("partial " + run.bot.name + " ", "fake");
    ids.push(run.request("r1"));
    if (ids.length === 2) {
      expect(replies.route(thread, ids[0])?.slot).not.toBe(replies.route(thread, ids[1])?.slot);
      expect(replies.route("other", ids[0])).toBeUndefined();
      gate.resolve();
    }
    await gate.promise;
    run.finish(run.bot === bots[0] ? "cancelled" : "failed");
    run.finish();
    run.delta("late", "fake");
  });
  expect(replies.route(thread, ids[0])).toBeUndefined();
  const rows = store.messagesFor(thread).filter(row => row.stopped);
  expect(rows.map(row => row.askEnd).sort()).toEqual(["cancelled", "failed"]);
  expect(rows.every(row => row.text === "partial " + row.from?.name + " ")).toBe(true);
  expect(replies.snapshot(thread)).toEqual([]);
});

it("keeps the first commit and the unsaved draft when the next insert fails", async () => {
  const { replies, group, bots, line, store, thread, update } = fixture();
  const shown: string[] = [];
  store.onChange(change => {
    if (change.type === "message") {
      expect(messageDatabase().isTransaction).toBe(false);
      shown.push(change.message.text!);
    }
  });
  messageDatabase().exec("CREATE TEMP TRIGGER reject_reply BEFORE INSERT ON messages WHEN NEW.text = 'Bot1' BEGIN SELECT RAISE(ABORT, 'test fault'); END");
  await replies.run(group, line, bots, () => ["same"], () => false, async run => {
    run.delta(run.bot.name, "fake");
    run.save({ role: "bot", kind: "text", text: run.bot.name });
    run.finish();
  });
  expect(shown).toEqual(["Bot0"]);
  expect(replies.snapshot(thread)).toMatchObject([{ text: "Bot1", stopped: true }]);
  expect(update).toHaveBeenLastCalledWith(store.group(group.id));
  expect(new Store(() => ({ instanceId: "fake", model: "fake" })).messagesFor(thread).map(m => m.text)).toEqual([line.text, "Bot0"]);
});

const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8").replace(/\r/g, "");
const begin = source.indexOf("  let replyText =", source.indexOf("async function runClaimedGroupMemberTurn("));
const end = source.indexOf("  releaseLane?.(", begin);
if (begin < 0 || end < 0) throw new Error("Missing room dispatch");
const dispatch = new Function(ts.transpileModule(`
  async function send(scope) {
    with (scope) {
      let keepRoomTurnInstruction = false;
      ${source.slice(begin, end)}
      return outcome;
    }
  }
`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText + "\nreturn send;")();

it.each(["stop", "timeout", "timeout during insert failure"])("saves both streams on %s before the drivers settle", async reason => {
  const { replies, group, bots, line, roots, store, thread } = fixture();
  const ready = deferred();
  const captured = new Map<string, string>();
  const busy = new Set<string>();
  const calls: string[] = [];
  const listeners = new Set<(event: object) => void>();
  const interruptTurn = vi.fn(async (_slot: string) => {});
  const instance = { adapter: {
    interruptTurn,
    sendTurn: async ({ threadId }: { threadId: string }) => {
      calls.push(threadId);
      replies.get(threadId)!.delta("unfinished text ", "fake");
      return { turnId: "turn-" + threadId };
    },
  } };
  const noop = () => {};
  const turnRegistry = new TurnRegistry();
  const routes = createGroupRoutes({
    store, replies, registry: { get: () => instance }, cancelGroupTurnOperations: noop,
    taskResumes: { forgetThread: noop }, bumpTurnEpoch: () => 1, markThreadInterrupted: noop,
    flushInterruptedTask: noop, closeOpenApprovals: noop, releaseInterruptedBot: noop,
  } as unknown as Parameters<typeof createGroupRoutes>[0]);
  vi.useFakeTimers();
  try {
    const done = replies.run(group, line, bots, roots, () => false, async member => {
      member.active = true;
      return dispatch({
        ...ownLineDeps({ store }),
        post: undefined, turn: undefined, spoken: new Set(), asked: undefined,
        webhook: false, unshared: false, session: undefined, member, vote: member.snapshot, sharing: [], ownTurn: { from: { botId: member.bot.id }, ask: false }, group, slot: member.slot, bot: member.bot, store, groupId: group.id, turnRegistry,
        cardContinuation: undefined, dispatchedInstructionId: line.id,
        bus: { subscribe(fn: (event: object) => void) { listeners.add(fn); return () => listeners.delete(fn); } },
        instance, providerReload: {
          started(slot: string) { captured.set(slot, member.bot.id); return instance; }, settled: noop,
        },
        boardTurnStarted(id: string, slot: string) {
          if (captured.get(slot) === id) busy.add(id);
          if (busy.size === 2) ready.resolve();
        },
        cfg: {}, RoomTurnDeadline, roomTurnTimeoutMessage, roomTurnTimeoutMinutes: () => 1,
        roomStallCompletions: new RoomTurnStallRegistry(), watchdog: { watch: noop, settle: noop },
        ownTurnReply, staleTurnEvent: () => false, authority: undefined, chainAsk: undefined, requestId: undefined, workers: { delivered: noop }, deliverWake: false, lane: false, hop: 0,
        rootId: null, rootForStart: noop, verifyDoc: { fixTurn: noop }, text: line.text, typed: true,
        accountNotices: { forTurn: () => ({ commit: noop }) }, usageStats: { capturing: () => false },
        dispatchAdapterTurn: (_id: string, send: () => Promise<unknown>) => Promise.resolve().then(send),
        epoch: 0, currentTurnEpoch: () => 0, turnKey: member.bot.id, isCancelled: () => false,
        selection: { instanceId: "fake" }, paneOwners: { settled: noop }, workerTurns: { capture: noop, settled: noop }, works: true, access: {},
        pendingInterruptThreads: { started: noop, bind: noop }, cwd: undefined, turnCwdByThread: new Map(),
        wordlessReply: { dispatched: noop }, guestTurnInput: (input: object) => input,
        topics: "", voteInstruction: "Vote", detailedRepliesEnabled: () => true, roomSystem: "", isUnattended: () => false,
        integrations: {}, memberTurnSelection: noop, bindInterruptedTurn: noop, askPrs: { closing: noop },
        closes: { ids: [] }, roomMail: [], markMailRead: noop, roomContext: "", stampShownAsks: noop,
        releaseStarting: noop, liveTurnIdByThread: new Map(), finishedNotice: "", roomPauseNotice: () => "", roomLimit: undefined,
      });
    });
    await Promise.race([ready.promise, done]);
    expect(busy.size).toBe(2);
    expect(new Set(calls).size).toBe(2);
    const fault = reason === "timeout during insert failure";
    if (fault) messageDatabase().exec("CREATE TEMP TRIGGER reject_timeout BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'test fault'); END");
    const partials = () => fault ? replies.snapshot(thread).filter(row => row.stopped) : store.messagesFor(thread).filter(row => row.stopped);
    if (reason === "stop") {
      await routes.interrupt(Readable.from([]) as unknown as IncomingMessage, { writeHead: noop, end: noop } as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    } else {
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(interruptTurn.mock.calls.map(([slot]) => slot)).toEqual(calls);
    expect(partials().map(row => row.text)).toEqual(["unfinished text ", "unfinished text "]);
    expect(replies.active(thread)).toHaveLength(2);
    for (const slot of calls) {
      const member = replies.get(slot)!;
      member.finish();
      for (const listener of listeners) listener({ type: "turn.completed", threadId: slot, turnId: "turn-" + slot });
      member.release();
    }
    await done;
    expect(replies.active(thread)).toEqual([]);
    expect(partials().map(row => row.text)).toEqual(["unfinished text ", "unfinished text "]);
  } finally {
    vi.useRealTimers();
  }
});

it("releases only the settling member's cards and drains both continuation queues", async () => {
  const { store, group, bots, thread, replies, line, roots } = fixture();
  const cleanup = source.slice(source.indexOf("function settleRoomReply("), source.indexOf("function startGroupCardContinuation("));
  const lookup = new Map<string, string>();
  const drainConnectorResumes = vi.fn();
  const drainSecretResumes = vi.fn();
  const deps = {
    store, roomReplies: replies, groupSpeakers: new Map(), askMessageByRequest: lookup,
    closeOpenApprovals: vi.fn(), dispatchedThreads: new Map(), turnRegistry: new TurnRegistry(),
    roomTurnInstruction: new Map(), roomTurnLines: new Map(), roomTurnRoots: new Map(),
    lastReply: new Map(), runningTurnIdByThread: new Map(),
    turnCwdByThread: new Map(), statsTurns: new Map(), forgetTurnThread: vi.fn(), drainQueuedSends: vi.fn(),
    drainSecretResumes, drainConnectorResumes,
  };
  const settle = new Function(...Object.keys(deps), ts.transpileModule(cleanup, {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  }).outputText + "\nreturn settleRoomReply;")(...Object.values(deps));
  const hold = deferred();
  const both = deferred();
  const first = deferred();
  const done = replies.run(group, line, bots, roots, () => false, async run => {
    lookup.set(run.slot + ":ask", run.request("ask"));
    if (lookup.size === 2) both.resolve();
    await both.promise;
    if (run.bot.id === bots[1].id) await hold.promise;
    run.finish("cancelled");
  }, null, run => {
    settle(run);
    first.resolve();
  });
  await first.promise;
  expect(lookup.size).toBe(1);
  expect(replies.in(thread).map(run => run.bot.id)).toEqual([bots[1].id]);
  hold.resolve();
  await done;
  expect(lookup.size).toBe(0);
  expect(drainConnectorResumes).toHaveBeenCalledTimes(2);
  expect(drainSecretResumes).toHaveBeenCalledTimes(2);
});

it("attempts each bot once despite setup exceptions and rechecks membership", async () => {
  const { replies, group, bots, line, roots, store, thread } = fixture(7);
  store.patchGroup(group.id, { memberIds: bots.slice(0, 6).map(bot => bot.id) });
  const starts: string[] = [];
  await replies.run(group, line, bots, roots, () => false, async run => {
    starts.push(run.bot.id);
    if (bots.indexOf(run.bot) < 4) throw new Error("setup failed");
    run.save({ role: "bot", kind: "text", text: run.bot.name });
    run.finish();
  });
  expect(starts.sort()).toEqual(bots.slice(0, 6).map(bot => bot.id).sort());
  expect(store.messagesFor(thread).flatMap(row => row.role === "bot" ? row.text : []).sort()).toEqual(["Bot4", "Bot5"]);
});

it("saves one verdict below the last answer, using explicit votes from this question only", async () => {
  const { replies, thread, group, bots, line, roots, store } = fixture(3);
  await replies.run(group, line, bots, roots, () => false, async member => {
    const decision = member.bot === bots[1] ? "Bus" : "Train";
    member.save({ role: "bot", kind: "text", text: "**" + decision + "**\nIt gets there sooner." });
    member.finish();
  });
  const rows = store.messagesFor(thread);
  expect(rows.filter(row => row.verdict)).toHaveLength(1);
  expect(rows.at(-1)?.verdict).toMatchObject({
    eligibleIds: bots.map(bot => bot.id), votes: bots.map((bot, i) => ({ respondentId: bot.id, answerId: i === 1 ? "bus" : "train" })) });
  expect(new Store(() => ({ instanceId: "fake", model: "fake" })).messagesFor(thread).at(-1)?.verdict).toEqual(rows.at(-1)?.verdict);
});

it("shows the verdict when the bots looked something up before they chose", async () => {
  const { replies, thread, group, bots, line, roots, store } = fixture();
  await replies.run(group, line, bots, roots, () => false, async member => {
    member.save({ role: "bot", kind: "text", text: "I will check the page first.", replySource: "answer" });
    member.save({ role: "bot", kind: "activity", tool: { name: "Read index.html", ok: true } });
    member.save({ role: "bot", kind: "text", text: "**Train**\n\nFaster.", replySource: "answer" });
    member.finish();
  });
  const rows = store.messagesFor(thread);
  expect(rows.filter(row => row.verdict)).toEqual([rows.at(-1)]);
  expect(rows.at(-1)?.verdict?.answers).toEqual([{ id: "train", decision: "Train", reason: "Faster." }]);
});

it.each([
  ["no reply votes", ["I'm on the release.", "Reading the logs."]],
  ["one of three has no vote", ["**Train**\nFaster.", "**Train**\nCalmer.", "It depends on the day."]],
])("leaves the replies alone when %s", async (_case, texts) => {
  const { replies, thread, group, bots, line, roots, store } = fixture(texts.length);
  await replies.run(group, line, bots, roots, () => false, async member => {
    member.save({ role: "bot", kind: "text", text: texts[bots.indexOf(member.bot)]! });
    member.finish();
  });
  expect(store.messagesFor(thread).filter(row => row.role === "bot")).toHaveLength(texts.length);
  expect(store.messagesFor(thread).some(row => "verdict" in row)).toBe(false);
});

it("saves a repeated call notice in the room, not in the reply's own slot", async () => {
  const { store, bots, group, thread, line, replies, roots } = fixture();
  const at = source.indexOf("const call = repeatCall(event);");
  const start = source.lastIndexOf("bus.subscribe(", at);
  const code = ts.transpileModule(source.slice(start, source.indexOf("\n});", at) + 4), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  let emit!: (event: object) => void;
  new Function("scope", `with (scope) { ${code} }`)({
    bus: { subscribe: (fn: typeof emit) => { emit = fn; } }, replacedCompletions: new Set(),
    repeats: new RepeatDetector({ thresholds: [2] }), repeatCall, store, roomReplies: replies,
  });
  await replies.run(group, line, bots, roots, () => false, async run => {
    if (run.bot.id !== bots[0].id) return;
    for (let i = 0; i < 2; i++) emit({ type: "item.started", itemType: "tool", title: "Read notes.md", threadId: run.slot });
  });
  expect(store.messagesFor(thread).filter(row => row.kind === "activity").map(row => row.tool?.name)).toEqual([expect.stringContaining("Same call repeated 2×")]);
});
