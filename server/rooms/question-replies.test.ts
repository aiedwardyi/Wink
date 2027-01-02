import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import ts from "typescript";
import { expect, it, vi } from "vitest";

import { createGroupRoutes } from "../group-routes.ts";
import { RoomTurnDeadline, RoomTurnStallRegistry, roomTurnTimeoutMessage } from "../room-turn-timeout.ts";
import { ownTurnReply } from "../turn-reply.ts";
import { mayUseTool } from "../tool-access.ts";
import { onlyTyped, TurnRegistry, unreadLines } from "../turn-registry.ts";
import { replayUnits } from "../context-compaction.ts";
import { messageDatabase } from "../message-db.ts";
import { RepeatDetector, repeatCall } from "../repeat-detector.ts";
import { Store } from "../store.ts";
import { councilView, type CouncilVerdict } from "../../shared/council.ts";
import { councilQuestion, RoomReplies, RoomReply, taggedQuestion, type ShortAnswer } from "./question-replies.ts";
import { countRows } from "../testing/count-rows.ts";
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

it("still answers for the bot that waits when the group moves to a new folder", async () => {
  const { replies, group, bots, line, store } = fixture();
  const started: string[] = [];
  await replies.run(group, line, bots, () => ["work"], () => false, async run => {
    started.push(run.bot.name);
    store.patchGroup(group.id, { cwd: "C:/moved" });
    run.finish();
  });
  expect(started).toEqual(["Bot0", "Bot1"]);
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
const begin = source.indexOf("  let answered =", source.indexOf("async function runClaimedGroupMemberTurn("));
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
  const restBack = { opens: vi.fn(), look: vi.fn(), waiting: vi.fn() };
  const listeners = new Set<(event: object) => void>();
  const interruptTurn = vi.fn(async (_slot: string) => {});
  const instance = { adapter: {
    capabilities: {},
    interruptTurn,
    sendTurn: async ({ threadId, noteBack }: { threadId: string; noteBack: () => void }) => {
      calls.push(threadId);
      noteBack();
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
        post: undefined, turn: undefined, spoken: new Set(), asked: undefined, guest: false, restBack, workspace: "room",
        webhook: false, unshared: false, session: undefined, member, vote: member.snapshot, sharing: [], ownTurn: { from: { botId: member.bot.id }, ask: false }, group, slot: member.slot, bot: member.bot, store, groupId: group.id, turnRegistry,
        cardContinuation: undefined, dispatchedInstructionId: line.id, answering: line.id, riders: [], roomNotes: [], roomRecall: { notes: [] }, onlyTyped, unreadLines, history: [],
        bus: { subscribe(fn: (event: object) => void) { listeners.add(fn); return () => listeners.delete(fn); } },
        instance, providerReload: {
          started(slot: string) { captured.set(slot, member.bot.id); return instance; }, settled: noop,
        },
        boardTurnStarted(id: string, slot: string) {
          if (captured.get(slot) === id) busy.add(id);
          if (busy.size === 2) ready.resolve();
        },
        limitedStarts: new Set(), cfg: {}, RoomTurnDeadline, roomTurnTimeoutMessage, roomTurnTimeoutMinutes: () => 1,
        roomStallCompletions: new RoomTurnStallRegistry(), watchdog: { watch: noop, settle: noop },
        ownTurnReply, staleTurnEvent: () => false, stoppedTurnEnd: () => undefined, authority: undefined, chainAsk: undefined, requestId: undefined, workers: { delivered: noop }, deliverWake: false, lane: false, hop: 0,
        rootId: null, rootForStart: noop, verifyDoc: { fixTurn: noop }, text: line.text, typed: true,
        accountNotices: { forTurn: () => ({ commit: noop }) }, usageStats: { capturing: () => false },
        dispatchAdapterTurn: (_id: string, send: () => Promise<unknown>) => Promise.resolve().then(send),
        epoch: 0, currentTurnEpoch: () => 0, turnKey: member.bot.id, isCancelled: () => false,
        selection: { instanceId: "fake" }, paneOwners: { settled: noop }, workerTurns: { capture: noop, settled: noop }, works: true, access: {},
        pendingInterruptThreads: { started: noop, bind: noop }, cwd: undefined, turnCwdByThread: new Map(),
        wordlessReply: { dispatched: noop }, guestTurnInput: (input: object) => input, fitRoom: ({ text }: { text: string }) => ({ text }), catalogWindow: 200_000, roomLines: [], roomRecord: null,
        topics: "", role: "owner", mayUseTool, forGuests: false, latestUser: undefined, duoNote: noop, voteInstruction: "Vote", detailedRepliesEnabled: () => true, roomSystem: "", isUnattended: () => false,
        integrations: {}, memberTurnSelection: noop, bindInterruptedTurn: noop, askPrs: { closing: noop },
        closes: { ids: [] }, roomMail: [], markMailRead: noop, roomContext: "", stampShownAsks: noop,
        releaseStarting: noop, liveTurnIdByThread: new Map(), settledTurnIdByThread: new Map(), finishedNotice: "", roomPauseNotice: () => "", roomLimit: undefined,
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
    for (const call of [restBack.opens, restBack.waiting, restBack.look]) {
      expect(call.mock.calls.map(([, id]) => id)).toEqual([thread, thread]);
    }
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

/** Several bots asked at once: `says` holds each bot's short answer by name. */
function council(says: Record<string, ShortAnswer | Promise<ShortAnswer>>, text = "@Bot0 @Bot1 Train or bus?", older = 0) {
  const count = Object.keys(says).length;
  const base = fixture(count);
  const { store, bots, group, thread, roots, replies } = base;
  for (let n = 0; n < older; n++) store.appendMessage(thread, { role: "bot", kind: "text", text: `Row ${n}` });
  const line = store.appendMessage(thread, { role: "user", kind: "text", text, council: { seats: bots.map(({ id: botId, name }) => ({ botId, name })) } });
  const over: string[] = [];
  const judged: string[][] = [];
  const signals: AbortSignal[] = [];
  let verdict: CouncilVerdict | undefined;
  const patched = vi.fn();
  store.onChange((change) => { if (change.type === "message.patch" && change.message.id === line.id) patched(); });
  const run = (opts: { cancelled?: () => boolean; dispatch?: (run: RoomReply) => Promise<unknown>; before?: Promise<unknown>; verdict?: CouncilVerdict } = {}) => {
    verdict = opts.verdict;
    return replies.run(group, line, bots, roots, opts.cancelled ?? (() => false), opts.dispatch ?? (async () => { throw new Error("no turn expected"); }), null, undefined, undefined, {
      answer: async (member) => { signals.push(member.abort.signal); return says[member.bot.name]!; },
      over: (member) => { over.push(`${member.bot.name} ${member.end}`); },
      judge: async (_line, answers) => { judged.push(answers.map(({ text: said }) => said)); return verdict; },
    }, opts.before);
  };
  const view = () => councilView(line.id, store.row(thread, line.id)!.council!, store.messagesFor(thread), replies.live(thread).find(({ id }) => id === line.id));
  const states = () => view().seats.map(({ state }) => state);
  return { ...base, line, run, view, states, over, judged, signals, patched };
}
const says = (choice: string, reason = "It fits."): ShortAnswer => ({ text: `**${choice}**\n\n${reason}`, engine: "fake", model: "fake-low" });

it("asks a council only for a view: tagged bots or everyone, no order and no status question", () => {
  const { bots, group } = fixture();
  for (const text of ["@Bot0 @Bot1 Train or bus?", "@everyone Train or bus?", "@everyone 기차가 나아, 버스가 나아?", "@Bot0 @Bot1 Red or blue? Pick one."]) {
    expect(councilQuestion(group, bots, text), text).toBe(true);
  }
  for (const text of ["@everyone Buy it now or wait?", "@everyone 전세를 2년 더 연장할까, 아니면 대출받아 아파트를 살까?", "@everyone Is it better to run in the morning or in the evening?", "@everyone What should we eat in the morning?"]) expect(councilQuestion(group, bots, text), text).toBe(true);
  for (const text of ["@everyone can you fix it or not?", "@everyone 로그인 버그 고쳐줄래?", "@Bot0 @Bot1 go", "@everyone thanks", "@everyone can you fix the login?", "@Bot0 @Bot1 what's the status?", "@everyone what is left for the release?", "@Bot0 Train or bus?", "Train or bus?"]) {
    expect(councilQuestion(group, bots, text), text).toBe(false);
  }
  expect(councilQuestion({ ...group, dm: true }, bots, "@everyone Train or bus?")).toBe(false);
});

it.each([
  "@Bot0 @Bot1 Which cover looks better? Export the winner as a PDF.", "@everyone Blue or red? Translate it into French.", "@everyone Blue or red? Email the winner to Pat.",
  "@everyone Run the tests and tell me: ship or roll back?", "@everyone Check the logs and pick one: retry or rollback?", "@everyone Check whether we should ship or wait?",
  "@everyone Is the build green or red?", "@everyone Did the tests pass or fail?", "@everyone Is cart.ts tracked or ignored?", "@everyone Who owns the login bug, Kim or Lee?",
  "@everyone 빌드가 성공했어 아니면 실패했어?", "@everyone 테스트 돌려 줘, 성공 아니면 실패?", "@everyone Did we merge the PR or not?", "@everyone Is the migration complete?", "@everyone What is in our README?",
  "@everyone Is it up or down?", "@everyone Run the script or skip it?", "@everyone Look up the forecast and tell me: train or bus?",
  "@Bot0 @Bot1 Run the build. Is it green?", "@everyone Read the incident report. Should we roll back?", "@everyone 장애 보고서를 읽어 줘. 롤백할까?", "@Bot0 @Bot1 Check our last two commits. Is the bug back?",
  "@Bot0 @Bot1 Can you fix the crash in cart.ts?", "@Bot0 @Bot1 Can you review cart.ts?", "@everyone Please read cart.ts and pick one: hotfix or rollback?", "@everyone Read cart.ts and pick one: hotfix or rollback?",
  "@everyone 로그인 버그는 누가 맡아?", "@everyone Who has the login bug?", "@Bot0 @Bot1 Is the build green?", "@everyone Is cart.ts safe?", "@everyone Two things\nReview auth.ts\nRed or blue?", "@everyone Should we roll back? Read the incident report first.", "@Bot0 @Bot1 Review auth.ts. Red or blue?",
])("gives a line that also orders work to the normal turns: %s", (text) => {
  const { bots, group } = fixture();
  expect(councilQuestion(group, bots, text)).toBe(false);
});

it.each(["@Bot0 @Bot1 Red or blue? Pick one.", "@Bot0 @Bot1 Is cart.ts or shop.ts the better name?", "@everyone We have eight guests. What should we cook? Give one reason.", "@everyone Read a book or watch a film tonight?", "@everyone Should we roll back?", "@everyone Red or blue?\nPick one.", "@everyone Is the site better in red or blue?"])("still asks for a view when the rest only tells or says how to answer: %s", (text) => {
  const { bots, group } = fixture();
  expect(councilQuestion(group, bots, text)).toBe(true);
});

it("keeps the first verdict when a later reading finds fewer who agree", async () => {
  const { view, bots, store, thread, line, replies, group, roots } = council({ Bot0: says("Pasta"), Bot1: says("Noodles"), Bot2: says("Rice") }, "@everyone What do we eat?");
  const [a, b, c] = bots.map(({ id }) => id);
  const verdicts = [{ decision: "Pasta", reason: "Quick.", agree: [a!, b!] }, { decision: "Rice", reason: "Late.", agree: [c!] }];
  await replies.run(group, line, bots, roots, () => false, async (member) => {
    await vi.waitFor(() => expect(replies.live(thread)[0]?.verdict).toBeTruthy());
    member.save({ role: "bot", kind: "text", text: "**Rice**\n\nThe shop is closed." });
    member.finish();
  }, null, undefined, undefined, { answer: async (member) => member.bot.id === c ? { turn: "lookup" } : says(member.bot.id === a ? "Pasta" : "Noodles"), over: () => {}, judge: async () => verdicts.shift() });
  expect(verdicts).toEqual([]);
  expect(store.row(thread, line.id)!.council!.verdict).toMatchObject({ decision: "Pasta", agree: [a, b] });
  expect(view()).toMatchObject({ decided: true, percent: 67 });
});

it("forgets the first verdict when later answers outvote it, for the bots' next turns too", async () => {
  const { view, bots, store, thread, line, replies, group, roots } = council({ Bot0: says("Morning"), Bot1: says("Dawn"), Bot2: says("Evening"), Bot3: says("Evening"), Bot4: says("Evening") }, "@everyone When do we run?");
  const [a, b] = bots.map(({ id }) => id);
  await replies.run(group, line, bots, roots, () => false, async (member) => {
    await vi.waitFor(() => expect(replies.live(thread)[0]?.verdict).toBeTruthy());
    member.save({ role: "bot", kind: "text", text: "**Evening**\n\nIt is cooler." });
    member.finish();
  }, null, undefined, undefined, { answer: async (member) => member.bot.id === a ? says("Morning") : member.bot.id === b ? says("Dawn") : { turn: "lookup" }, over: () => {}, judge: async () => ({ decision: "Morning", reason: "Quiet.", agree: [a!, b!] }) });
  expect(view()).toMatchObject({ decided: true, percent: 60, sides: [{ decision: "Evening" }, {}, {}] });
  expect(store.row(thread, line.id)!.council!.verdict).toBeUndefined();
  store.appendMessage(thread, { role: "user", kind: "text", text: "@Bot1 why that one?" });
  expect(replayUnits(store.activePath(thread), new Set(), "Sam", store.messagesFor(thread), true).some(({ text }) => text.includes("What most bots answered"))).toBe(false);
});

it("starts every short answer at once, before the lines ahead of the question, and saves each vote with its answer", async () => {
  const gates = [deferred(), deferred(), deferred()];
  const answers = ["Train", "Bus", "Train"].map(async (choice, i) => { await gates[i]!.promise; return says(choice); });
  const { run, states, view, signals, patched, store, thread, line, over } = council({ Bot0: answers[0]!, Bot1: answers[1]!, Bot2: answers[2]! });
  const ahead = deferred();
  const done = run({ before: ahead.promise });
  expect(states()).toEqual(["asked", "asked", "asked"]);
  await vi.waitFor(() => expect(signals).toHaveLength(3));
  gates[0]!.resolve();
  await vi.waitFor(() => expect(states()).toEqual(["in", "asked", "asked"]));
  expect(view()).toMatchObject({ decided: false, percent: 33 });
  gates[2]!.resolve();
  await vi.waitFor(() => expect(view()).toMatchObject({ decided: true, percent: 67 }));
  gates[1]!.resolve();
  await done;
  expect(view()).toMatchObject({ percent: 67, sides: [{ decision: "Train", reason: "It fits." }, { decision: "Bus" }] });
  expect(over).toHaveLength(3);
  const rows = store.messagesFor(thread).filter((row) => row.role === "bot");
  expect(rows.every((row) => row.turnLineId === line.id && row.turnEnd && row.engine === "fake" && row.vote?.model === "fake-low" && !row.vote.full)).toBe(true);
  // nothing the answers' own rows do not already say
  expect(patched).not.toHaveBeenCalled();
  expect(new Store(() => ({ instanceId: "fake", model: "fake" })).row(thread, line.id)?.council).toEqual(store.row(thread, line.id)?.council);
});

it("runs the normal turn of a bot that has to look something up, and counts what it finds", async () => {
  const { run, states, view, store, thread, signals } = council({ Bot0: says("Train"), Bot1: { turn: "lookup" }, Bot2: says("Bus") });
  const turn = deferred();
  const asked: string[] = [];
  const done = run({ dispatch: async (member) => {
    asked.push(member.bot.name);
    await turn.promise;
    member.save({ role: "bot", kind: "text", text: "I will check the times first.", replySource: "answer" });
    member.save({ role: "bot", kind: "text", text: "**Train**\n\nIt leaves every ten minutes.", replySource: "answer" });
    member.finish();
  } });
  await vi.waitFor(() => expect(states()).toEqual(["in", "lookup", "in"]));
  await vi.waitFor(() => expect(asked).toEqual(["Bot1"]));
  expect(view().decided).toBe(false);
  expect(signals).toHaveLength(3);
  turn.resolve();
  await done;
  expect(view()).toMatchObject({ decided: true, percent: 67 });
  expect(store.messagesFor(thread).flatMap((row) => row.vote?.full ? row.text : [])).toEqual(["**Train**\n\nIt leaves every ten minutes."]);
});

it("never counts a lookup whose last answer was cut off", async () => {
  const { run, view, store, thread } = council({ Bot0: says("Tea"), Bot1: { turn: "lookup" }, Bot2: says("Coffee") }, "@everyone Tea or coffee?");
  await run({ dispatch: async (member) => {
    member.save({ role: "bot", kind: "text", text: "**Tea**\n\nEasy." });
    member.delta("Correction, coffee.", "fake");
    member.finish();
  } });
  expect(view()).toMatchObject({ decided: false, total: 2, percent: 50 });
  expect(store.messagesFor(thread).find((row) => row.stopped)?.vote).toBeUndefined();
});

it("closes the card when most were asked to do something, and keeps their answers plain", async () => {
  const { run, replies, thread, store, line, patched } = council({ Bot0: { turn: "work" }, Bot1: { turn: "work" }, Bot2: says("Yes") });
  await run({ dispatch: async (member) => {
    expect(replies.live(thread)).toEqual([]);
    member.save({ role: "bot", kind: "text", text: "Done." });
    member.finish();
  } });
  expect(store.row(thread, line.id)?.council).toBeUndefined();
  expect(patched).toHaveBeenCalledTimes(1);
  expect(store.messagesFor(thread).filter((row) => row.role === "bot")).toHaveLength(3);
});

it("keeps the card when the one seat asked again after a restart has work to do", async () => {
  const { store, thread, line, bots, replies, group, roots } = council({ Bot0: says("Train"), Bot1: says("Bus"), Bot2: says("Bus") });
  await replies.run(group, line, [bots[2]!], roots, () => false, async (member) => {
    member.save({ role: "bot", kind: "text", text: "**Train**\n\nI checked." });
    member.finish();
  }, null, undefined, undefined, { answer: async () => ({ turn: "work" }), over: () => {}, judge: async () => undefined });
  expect(store.row(thread, line.id)?.council?.seats).toHaveLength(3);
});

it("starts a look-up while another bot in the same folder still gives its short answer", async () => {
  const slow = deferred();
  const { bots, group, line, replies } = council({ Bot0: says("Train"), Bot1: says("Bus") });
  const looked = deferred();
  const done = replies.run(group, line, bots, () => ["same"], () => false, async (member) => {
    looked.resolve();
    member.save({ role: "bot", kind: "text", text: "**Train**\n\nI checked." });
    member.finish();
  }, null, undefined, undefined, { answer: async (member) => {
    if (member.bot.name === "Bot1") return { turn: "lookup" };
    await slow.promise;
    return says("Train");
  }, over: () => {}, judge: async () => undefined });
  await looked.promise;
  slow.resolve();
  await done;
});

it("closes a card's seats at the next start when the power goes as it ends", async () => {
  const { run, store, thread, line } = council({ Bot0: says("Train"), Bot1: { end: "failed" } });
  const save = vi.spyOn(store, "patchRow").mockImplementation(() => { throw new Error("power cut"); });
  await expect(run()).rejects.toThrow("power cut");
  save.mockRestore();
  const again = new Store(() => ({ instanceId: "fake", model: "fake" }));
  new RoomReplies(again, vi.fn()).closeCut(() => []);
  expect(Object.values(again.row(thread, line.id)!.council!.ends!)).toEqual(["stopped"]);
});

it("lets the others decide when one fails, hits its limit or has no clear pick, with one save on the question", async () => {
  const { run, states, view, patched } = council({
    Bot0: says("Train"), Bot1: Promise.reject(new Error("no route")), Bot2: { end: "limit" }, Bot3: { text: "It depends on the day.", engine: "fake" }, Bot4: says("Train"),
  });
  await run();
  expect(states()).toEqual(["in", "failed", "limit", "unclear", "in"]);
  expect(view()).toMatchObject({ decided: true, percent: 67, total: 3 });
  expect(patched).toHaveBeenCalledTimes(1);
});

it("says a used-up plan only when the bot's normal turn finds no other one", async () => {
  const { run, states } = council({ Bot0: { turn: "asked", limit: true }, Bot1: { turn: "asked", limit: true } });
  await run({ dispatch: async (member) => {
    if (member.bot.name === "Bot0") member.save({ role: "bot", kind: "text", text: "**Bus**\n\nCheaper." });
    member.finish(member.bot.name === "Bot0" ? undefined : "failed");
  } });
  expect(states()).toEqual(["in", "limit"]);
});

it("keeps a normal turn's answer without a pick a message of its own", async () => {
  const { run, store, thread } = council({ Bot0: { turn: "asked" }, Bot1: { turn: "asked" } });
  await run({ dispatch: async (member) => {
    member.save({ role: "bot", kind: "text", text: member.bot.name === "Bot0" ? "I compared both plans line by line." : "**Bus**\n\nCheaper." });
    member.finish();
  } });
  expect(store.messagesFor(thread).filter((row) => row.vote).map((row) => row.vote)).toEqual(expect.arrayContaining([{ full: true }, { pick: "bus", decision: "Bus", reason: "Cheaper." }]));
});

it("stops every waiting answer at once, keeps what is in, and drops what comes late", async () => {
  const late = deferred();
  const tooLate = late.promise.then(() => says("Bus"));
  let stopped = false;
  const first = council({ Bot0: says("Train"), Bot1: tooLate, Bot2: tooLate });
  const done = first.run({ cancelled: () => stopped });
  await vi.waitFor(() => expect(first.states()).toEqual(["in", "asked", "asked"]));
  expect(first.replies.active(first.thread)).toEqual([]);
  expect(first.replies.active(first.thread, true).map((member) => member.bot.name)).toEqual(["Bot1", "Bot2"]);
  stopped = true;
  first.replies.wake();
  for (const member of first.replies.active(first.thread, true)) member.finish("cancelled");
  expect(first.signals.slice(1).every((signal) => signal.aborted)).toBe(true);
  await done;
  late.resolve();
  await tooLate;
  expect(first.states()).toEqual(["in", "stopped", "stopped"]);
  expect(first.judged).toEqual([]);
  expect(first.store.messagesFor(first.thread).filter((row) => row.role === "bot")).toHaveLength(1);
});

it("settles a stopped card right then, while a look-up's engine is still closing", async () => {
  let stopped = false;
  const closing = deferred();
  const { run, states, replies, thread, patched } = council({ Bot0: says("Train"), Bot1: { turn: "lookup" } });
  const done = run({ cancelled: () => stopped, dispatch: async () => { await closing.promise; } });
  await vi.waitFor(() => expect(replies.in(thread)).toHaveLength(1));
  stopped = true;
  for (const member of replies.in(thread)) member.finish("cancelled");
  replies.wake();
  await vi.waitFor(() => expect(patched).toHaveBeenCalledTimes(1));
  expect(states()).toEqual(["in", "stopped"]);
  expect(replies.live(thread)).toEqual([]);
  closing.resolve();
  await done;
});

it("does not wait for a slow look-up to read an open question", async () => {
  const { run, view, bots, judged, replies, thread } = council({ Bot0: says("Pasta"), Bot1: says("Some noodles"), Bot2: { turn: "lookup" } }, "@everyone What do we eat?");
  const turn = deferred();
  const done = run({ verdict: { decision: "Cook pasta", reason: "It is there.", agree: [bots[0]!.id, bots[1]!.id] }, dispatch: async (member) => {
    await turn.promise;
    member.save({ role: "bot", kind: "text", text: "**Rice**\n\nThe shop is closed." });
    member.finish();
  } });
  await vi.waitFor(() => expect(replies.live(thread)[0]?.verdict).toBeTruthy());
  expect(view()).toMatchObject({ decided: true, percent: 67 });
  turn.resolve();
  await done;
  expect(judged.map((texts) => texts.length)).toEqual([2, 3]);
});

it("closes the seats a restart cut, and fills the same ones when they are asked again", async () => {
  const cut = council({ Bot0: says("Train"), Bot1: new Promise<ShortAnswer>(() => {}) });
  void cut.run();
  await vi.waitFor(() => expect(cut.states()).toEqual(["in", "asked"]));
  // the next start of the app: the same saved rows, nothing live
  const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
  const replies = new RoomReplies(store, vi.fn());
  const states = () => councilView(cut.line.id, store.row(cut.thread, cut.line.id)!.council!, store.messagesFor(cut.thread), replies.live(cut.thread)[0]).seats.map(({ state }) => state);
  expect(states()).toEqual(["in", "open"]);
  replies.closeCut(() => []);
  expect(states()).toEqual(["in", "stopped"]);
  const patches = vi.fn();
  store.onChange((change) => { if (change.type === "message.patch") patches(); });
  new RoomReplies(store, vi.fn()).closeCut(() => []);
  expect(patches).not.toHaveBeenCalled();
  await replies.run(store.group(cut.group.id)!, store.row(cut.thread, cut.line.id)!, [store.bot(cut.bots[1]!.id)!], cut.roots, () => false, async () => {}, null, undefined, undefined, { answer: async () => says("Train"), over: () => {}, judge: async () => undefined });
  expect(states()).toEqual(["in", "in"]);
  expect(store.row(cut.thread, cut.line.id)!.council!.ends).toBeUndefined();
  expect(store.messagesFor(cut.thread).filter((row) => row.role === "bot")).toHaveLength(2);
});

it("leaves a seat the start asks again open", async () => {
  const cut = council({ Bot0: new Promise<ShortAnswer>(() => {}), Bot1: new Promise<ShortAnswer>(() => {}) });
  void cut.run();
  const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
  new RoomReplies(store, vi.fn()).closeCut(() => [cut.bots[0]!.id]);
  expect(store.row(cut.thread, cut.line.id)!.council!.ends).toEqual({ [cut.bots[1]!.id]: "stopped" });
});

it("reads a long group only from the question on when it closes a cut card", async () => {
  const cut = council({ Bot0: says("Train"), Bot1: new Promise<ShortAnswer>(() => {}) }, undefined, 300);
  void cut.run();
  await vi.waitFor(() => expect(cut.states()).toEqual(["in", "asked"]));
  const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
  const replies = new RoomReplies(store, vi.fn());
  const read = countRows();
  replies.closeCut(() => []);
  vi.restoreAllMocks();
  expect(read.rows).toBeLessThan(100);
  expect(store.row(cut.thread, cut.line.id)!.council!.ends).toEqual({ [cut.bots[1]!.id]: "stopped" });
});

it("keeps a key out of everything a card saves", async () => {
  const key = "sk-ant-api03-" + "abcdefghij0123456789".repeat(4);
  const { run, store, thread, judged } = council({
    Bot0: { text: `**Pasta**\n\nThe key is ${key}`, engine: "fake" }, Bot1: { text: `**${key}**\n\nIt works.`, engine: "fake" }, Bot2: says("Pizza"),
  }, "@everyone What do we eat?");
  await run();
  expect(judged).toHaveLength(1);
  expect(JSON.stringify([store.messagesFor(thread), judged])).not.toContain(key);
});

it("tells a bot's next turn which question an answer belongs to", async () => {
  const gate = deferred();
  const { run, store, thread, line } = council({ Bot0: says("Train", "It is calm."), Bot1: gate.promise.then(() => says("Bus", "It is cheap.")) });
  const done = run();
  await vi.waitFor(() => expect(store.messagesFor(thread).at(-1)?.vote).toBeTruthy());
  store.appendMessage(thread, { role: "user", kind: "text", text: "@Bot0 @Bot1 Red or blue?" });
  gate.resolve();
  await done;
  store.appendMessage(thread, { role: "user", kind: "text", text: "@Bot1 why that one?" });
  const units = replayUnits(store.activePath(thread), new Set(), "Sam", store.messagesFor(thread), true).map(({ text }) => text);
  expect(units).toEqual([
    expect.stringContaining("Which?"), expect.stringContaining("Train or bus?"),
    expect.stringMatching(/^Bot0: \*\*Train\*\*\n\nIt is calm\.$/), expect.stringContaining("Red or blue?"),
    expect.stringMatching(/^Bot1: \[replying to Sam: .*Train or bus\?.*\]\n\*\*Bus\*\*\n\nIt is cheap\.$/), expect.stringContaining("why that one?"),
  ]);
  expect(store.messagesFor(thread).filter((row) => row.vote).every((row) => !row.quick && row.turnLineId === line.id)).toBe(true);
});

it("tells the bots' next turns a written verdict once, with its question", async () => {
  const { run, bots, store, thread, line } = council({ Bot0: says("Pasta"), Bot1: says("Noodles") }, "@everyone What do we eat?");
  await run({ verdict: { decision: "Sunbowl for @Bot1", reason: "Everyone likes it.", agree: bots.map(({ id }) => id) } });
  store.appendMessage(thread, { role: "user", kind: "text", text: "@Bot1 why that one?" });
  const units = replayUnits(store.activePath(thread), new Set(), "Sam", store.messagesFor(thread), true);
  const told = units.filter(({ text }) => text.includes("Sunbowl"));
  expect(told.map(({ id }) => id)).toEqual([line.id]);
  expect(told[0]!.text).toMatch(/What do we eat\?[^]*Sunbowl for [^]*Everyone likes it\./);
  expect(told[0]!.text).not.toContain("for @Bot1");
});

it("reads an open question's answers once and names who agrees", async () => {
  const verdict = { decision: "Cook pasta", reason: "Everything is there.", agree: [] as string[] };
  const { run, view, judged, bots, patched } = council({ Bot0: says("Pasta"), Bot1: says("Make some noodles"), Bot2: says("Order pizza") }, "@everyone What do we eat tonight?");
  verdict.agree = [bots[0]!.id, bots[1]!.id];
  await run({ verdict });
  expect(judged).toEqual([["**Pasta**\n\nIt fits.", "**Make some noodles**\n\nIt fits.", "**Order pizza**\n\nIt fits."]]);
  expect(view()).toMatchObject({ decided: true, percent: 67, sides: [{ decision: "Cook pasta", botIds: verdict.agree }, { decision: "Order pizza" }] });
  expect(patched).toHaveBeenCalledTimes(1);
});

it.each([["goes on", " grows", ["Maple", "Maple grows"]], ["stays there", "", ["Maple"]]])("ends a reply beside others as cut when a message its line cut %s", (_how, more, texts) => {
  const { store, bots, group, thread, line } = fixture(1);
  const reply = new RoomReply(store, group, bots[0]!, line, undefined, () => {});
  reply.delta("Maple", "fake", "one");
  reply.said(true);
  reply.save({ role: "bot", kind: "text", text: "Maple", replySource: "commentary", beforeLine: true });
  if (more) reply.delta(more, "fake", "one");
  reply.finish();
  const rows = store.messagesFor(thread).filter((row) => row.role === "bot");
  expect(rows.map((row) => row.text)).toEqual(texts);
  expect(rows.at(-1)).toMatchObject({ turnEnd: true, askEnd: "failed" });
  expect(reply.end).toBe("failed");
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
