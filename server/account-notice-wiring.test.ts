import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";

import { createAccountNotices } from "./account-notice.ts";
import { rootForStart } from "./comms-root.ts";
import { guestTurnInput } from "./drivers/turn-access.ts";
import { fitRoom } from "./fit-room.ts";
import { orderPrompt } from "./main-order.ts";
import { GROUP_REPLY_LINE } from "./rooms/multiplayer.ts";
import { ownLineDeps } from "./testing/own-lines.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { mayUseTool } from "./tool-access.ts";
import { onlyTyped, unreadLines } from "./turn-registry.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const section = (from: string, to: string) => sliceBetween(source, from, to, "server/account-notice-wiring.test.ts");
function compile(body: string, listName: string) {
  const javascript = ts.transpileModule(`async function run(scope) { with (scope) { ${body} } }`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
  }).outputText;
  return evalSlice<any>({}, `${javascript}\nreturn run;`, listName);
}

// The 1:1 and peer turn: notes, the summary rebuild, the dispatch and its accepted-start marks, without booting the server.
const notes = `${section("  const reportTurn =", "\n")}\n${section("  const syncNotes = threadSyncV2", "\n  let turnTranscript")}`;
const rebuild = section("              turnNotes = [", "\n            }\n            turnTranscript");
const delivery = section("      // a deferred recycle's live session", "\n      if (shortened");
const runTurn = compile(`
  ${notes}
  const first = turnPrompt;
  if (summaryRebuild) { ${rebuild} }
  const started = await dispatch(turnPrompt);
  const botId = bot.id;
  ${delivery}
  return { first, rebuilt: turnPrompt };`, "turnScope in server/account-notice-wiring.test.ts");
const room = section(`    const attended = post?.attended`, "\n      .catch((err) => {");
const runRoom = compile(`${room}.catch(() => {});`, "room scope in server/account-notice-wiring.test.ts");

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function changedMain() {
  const notices = createAccountNotices({
    names: { get: () => null, nameOf: (id) => (id === "claude" ? "Claude 1" : "Claude 2") },
    sync: () => {},
    runs: async () => ({ known: true, runs: [{ botId: "atlas", paneId: "p1", label: "ATLAS-1", engine: "claude", accountId: "claude", accountGeneration: 0, state: "busy" }] }),
    schedule: queueMicrotask,
  });
  notices.mainChanged({ base: "claude", engine: "claude", from: { id: "claude", generation: 0 }, to: { id: "acct-2", generation: 1 }, seq: 1 });
  await settle();
  return notices;
}

function turnScope(accountNotices: ReturnType<typeof createAccountNotices>, dispatch: (text: string) => Promise<{ turnId: string }>, summaryRebuild = false) {
  const store = { markPaneNotesDelivered: vi.fn(), markReactionsDelivered: vi.fn(), activePath: () => [] };
  return {
    turnText: "hello", stampShownAsks: vi.fn(), reactionsSeen: [],
    opts: undefined, webhook: false, taskOnly: false, privateHelper: false, ownTools: false, accountNotices, dispatch, summaryRebuild, store, bot: { id: "atlas" }, instance: { driverKind: "claudeAgent" }, model: "opus", threadId: "t1", threadSyncV2: null, guestRoster: undefined,
    paneNotes: ["Pane note: ATLAS-1 finished."], paneNoteIds: [], paneTokens: 0, modelContextWindow: 200_000, newestPaneNoteId: "n1",
    mailForTurn: () => [], refused: [], routineCards: [], recallNotes: [], currentPrompt: "hello", messages: [], skipTranscript: new Set(), task: {},
    routineCardsSinceLastUserTurn: () => [], quickAnswers: [], callLines: [], stoppedNotes: [], closedAsk: [], quickAnswersSinceLastUserTurn: () => [], roomEchoes: [], roomEchoesSinceLastUserTurn: () => [], turnOpts: {}, replaysTranscript: false, transcript: [], recycleDeferred: false, seed: {}, systemSeed: null,
    markMailRead: vi.fn(), markPaneMailRead: vi.fn(), askNotes: [], closes: { notes: () => [] },
    ownChat: true, commsDepth: 0, userMessage: {}, memoryPass: { mainOrder: () => "" }, orderPrompt,
    recall: { delivered: [] }, memoryNotes: [], forumNotes: [], ownWords: false, restNote: undefined, carried: [], memoryLookup: { accepted: vi.fn() }, boardRecall: { accepted: vi.fn() },
  };
}

it("puts the Account note first in the next turn's notes after a committed Main change", async () => {
  const notices = await changedMain();
  const failed = turnScope(notices, () => Promise.reject(new Error("provider unavailable")));
  await expect(runTurn(failed)).rejects.toThrow("provider unavailable");

  const guest = turnScope(notices, async () => ({ turnId: "guest" }));
  const roster = new Set(["atlas"]);
  const { first: answer } = await runTurn({ ...guest, guestRoster: roster });
  expect(answer).not.toContain("Account note:");

  const sent: string[] = [];
  const { first, rebuilt } = await runTurn(turnScope(notices, async (text) => { sent.push(text); return { turnId: "turn-1" }; }, true));
  const note = "Account note: Claude Main is now Claude 2 (was Claude 1). Replies already resolved keep their account. Still on Claude 1: ATLAS-1.";
  expect(first).toBe(`${note}\n\nPane note: ATLAS-1 finished.\n\nCurrent message:\n\nhello`);
  expect(rebuilt).toBe(first);
  expect(sent).toEqual([first]);

  const { first: next } = await runTurn(turnScope(notices, async () => ({ turnId: "turn-2" })));
  expect(next).toBe("Pane note: ATLAS-1 finished.\n\nCurrent message:\n\nhello");
});

it.each([undefined, false, true])("delivers a pending note once on a room turn with post attendance %s", async attended => {
  const notices = await changedMain();
  const sent: string[] = [];
  const attendance: boolean[] = [];
  let epoch = 2;
  const scope = {
    ...ownLineDeps({}), instance: { driverKind: "claudeAgent" }, turn: undefined, vote: undefined, voteInstruction: "",
    guest: false, forGuests: false, latestUser: undefined, duoNote: () => "", role: "shared", mayUseTool, workspace: undefined, restBack: { opens: () => undefined, look: vi.fn() },
    group: {}, groupLines: { sharing: () => [], hears: () => "" }, ownTurn: {}, post: attended === undefined ? undefined : { attended }, spoken: new Set(), asked: undefined,
    webhook: false, unshared: false, session: undefined, accountNotices: notices, bot: { id: "atlas", autoApprove: false, leanStartup: false }, threadId: "room-1", hop: 0, text: "Room message", topics: "", roomSystem: "", cwd: undefined, integrations: {},
    roomThreadId: "room-1", slot: "room-1", member: undefined, chainAsk: undefined, workers: { delivered: () => false }, deliverWake: undefined, releaseStarting: vi.fn(), boardTurnStarted: vi.fn(), keepRoomTurnInstruction: false, finishedNotice: "", roomPauseNotice: () => "",
    cardContinuation: undefined, dispatchedInstructionId: "question-1", answering: "question-1", riders: [], roomNotes: [], roomRecall: { notes: [] }, onlyTyped, unreadLines, history: [],
    roomMail: [], selection: { instanceId: "claude" }, isCancelled: () => false, epoch: 1, currentTurnEpoch: () => epoch,
    turnRegistry: { prepare: vi.fn() }, verifyDoc: { fixTurn: () => undefined }, workerTurns: { capture: vi.fn() }, pendingInterruptThreads: { started: vi.fn() },
    limitedStarts: new Set(), rootForStart, rootId: null, authority: undefined, lane: false, works: false, access: { approval: "ask" }, turnKey: "atlas",
    providerReload: { started: () => ({ adapter: { capabilities: {}, sendTurn: async (input: { text: string; attended: boolean }) => { attendance.push(input.attended); sent.push(input.text); return { turnId: "room-turn" }; } } }) },
    dispatchAdapterTurn: (_threadId: string, send: () => Promise<unknown>) => Promise.resolve().then(send),
    armRoomTurn: vi.fn(),
    isUnattended: () => false, turnCwdByThread: new Map(), memberTurnSelection: () => ({}), bindInterruptedTurn: vi.fn(), markMailRead: vi.fn(),
    store: { row: () => ({ text: "Room message" }) }, liveTurnIdByThread: new Map(), reply: { claim: () => false }, wordlessReply: { dispatched() {} }, typed: true, finish: vi.fn(), usageStats: { capturing: () => false },
    askPrs: { closing: vi.fn() }, closes: { ids: [] }, guestTurnInput, fitRoom, catalogWindow: 200_000, roomLines: [], roomRecord: null, stampShownAsks: vi.fn(), roomContext: "", GROUP_REPLY_LINE, cfg: {}, detailedRepliesEnabled: () => false, roomLimit: undefined,
  };
  await runRoom(scope);
  await settle();
  expect(sent).toEqual([]);

  epoch = 1;
  await runRoom(scope);
  await settle();
  expect(scope.turnRegistry.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ turnLineId: "question-1", attended: attended !== false, typed: false }), "room-1");
  expect(sent).toEqual(["Account note: Claude Main is now Claude 2 (was Claude 1). Replies already resolved keep their account. Still on Claude 1: ATLAS-1.\n\nRoom message\n\n" + GROUP_REPLY_LINE]);
  expect(scope.workerTurns.capture).toHaveBeenLastCalledWith("atlas", "room-1", expect.anything(), { approval: "ask", readOnly: true }, undefined, undefined);
  scope.works = true;
  await runRoom(scope);
  await settle();
  expect(scope.workerTurns.capture).toHaveBeenLastCalledWith("atlas", "room-1", expect.anything(), scope.access, undefined, undefined);
  expect(scope.turnRegistry.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ typed: true }), "room-1");
  expect(attendance).toEqual([attended !== false, attended !== false]);
  expect(sent.at(-1)).toBe(`Room message\n\n${GROUP_REPLY_LINE}`);
  scope.finishedNotice = "Finished and still open: A.";
  await runRoom(scope);
  await settle();
  expect(sent.at(-1)).toBe(`Room message\n\nFinished and still open: A.\n\n${GROUP_REPLY_LINE}`);
});

it("adds no await to the send path", () => {
  const lines = source.split("\n").filter((line) => /accountNote|accountNotices\.|onMainChanged/.test(line));
  expect(lines.filter((line) => line.includes("accountNotices.forTurn("))).toHaveLength(2);
  expect(lines.filter((line) => line.includes("accountNote?.commit()"))).toHaveLength(2);
  expect(lines.some((line) => line.includes("accountNotices.mainChanged("))).toBe(true);
  for (const line of lines) expect(line).not.toMatch(/\bawait\b|\.then\(/);
});
