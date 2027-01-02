import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { paneNoteText } from "./context-compaction.ts";
import * as mail from "./mail.ts";
import { NoteSteerer, steerUntilTaken } from "./note-steer.ts";
import { PaneDeliveries, promptDelivered } from "./pane-delivery.ts";
import { fitRoom } from "./fit-room.ts";
import { PANE_WAKE_DEBOUNCE_MS, PaneWakeScheduler } from "./pane-wake.ts";
import { modelPickPatch, switchHeld } from "./pending-model.ts";
import { Store, type Message } from "./store.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { VoiceRequests } from "./voice-outcome.ts";
import { voiceTurn } from "./voice-answer.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const section = (from: string, to: string) => sliceBetween(source, from, to, "mail delivery");
afterEach(() => vi.useRealTimers());

function chat() {
  const store = new Store(() => ({ instanceId: "codex", model: "fake" }));
  const bot = store.createBot();
  const threadId = bot.threadId;
  const reply = (thread: string, wake = false, webhook = false) => store.appendMessage(thread, {
    role: "bot", kind: "activity", text: wake ? "Which branch?" : "Tests passed", ...(webhook && { webhook }),
    comm: { groupId: "dm", withBotId: "peer", withName: "Peer", withColor: "blue", peer: "reply", taskId: "work", mailKey: "reply:" + thread, wake: wake || undefined },
  });
  return { store, bot, threadId, reply };
}

it.each(["reply", "question", "room"].flatMap(kind => ["next message", "account recovery"].map(resume => ({ kind, resume }))))("keeps a missed folded $kind for $resume without waking at once", async ({ kind, resume }) => {
  vi.useFakeTimers();
  const { store, bot, reply } = chat();
  const room = kind === "room";
  const threadId = room ? store.createGroup("Room", [bot.id, store.createBot().id]).threadId : bot.threadId;
  const row = reply(threadId, kind === "question");
  mail.registerReplyWake(row);
  const paneNoteIds = kind === "question" ? [row.id] : [];
  const paneDeliveries = new PaneDeliveries(store);
  const pending = () => mail.hasUnreadReplyWake(store, threadId);
  const wake = vi.fn();
  const paneWake = new PaneWakeScheduler({ enabled: pending, busy: () => false, hasNotes: pending, account: () => "main", wake });
  paneWake.noteArrived(bot.id, threadId);
  await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
  expect(wake).toHaveBeenCalledOnce();
  for (const promptAccepted of [undefined, true]) {
    if (promptAccepted) {
      if (resume === "account recovery") paneWake.accountReady("main");
      else store.appendMessage(threadId, { role: "user", kind: "text", text: "Continue" });
      expect(wake).toHaveBeenCalledTimes(resume === "account recovery" ? 2 : 1);
    }
    const turnId = promptAccepted ? "accepted" : "starting";
    const mailParts = mail.mailForTurn(store, threadId, paneNoteIds);
    const scope = {
      ...mail, store, bot, threadId, roomThreadId: threadId, mailParts, roomMail: mailParts, paneNoteIds, deliveryIds: paneNoteIds,
      paneDeliveries, names: undefined, lane: false, voiceRequests: new VoiceRequests(() => {}), voiceTurn, captureWorkerTurn: vi.fn(), pauseTarget: undefined, session: undefined, live: { adapter: { capabilities: {}, sendTurn: async () => ({ turnId }) } },
      wordlessReply: { dispatched: vi.fn() }, typed: false, ownWords: false, restNote: undefined, guests: { here: "", quote: "" }, guestTurnInput: () => ({}), fitRoom, catalogWindow: 200_000, roomLines: [], roomRecord: null, roomContext: "", sentContext: "", roomLimit: undefined, topics: "", forGuests: false, group: store.groupByThread(threadId), latestUser: undefined, duoNote: () => "", text: "", finishedNotice: "", roomPauseNotice: () => "",
      detailedRepliesEnabled: () => true, cfg: {}, member: undefined, vote: undefined, sharing: [], limitedStarts: new Set(), atWork: "", roomRecall: { notes: [] }, roomSystem: "", access: {}, webhook: false, privateHelper: false, guestRoster: undefined, reportTurn: false, attended: true,
      cwd: undefined, integrations: {}, memberTurnSelection: () => ({}), selection: {},
      accountNote: { commit: vi.fn() }, addNote: undefined, recycleDeferred: false, seed: {}, systemSeed: undefined, slot: threadId, askPrs: { closing: vi.fn() }, closes: { ids: [] },
    };
    const send = room
      ? section("\n      wordlessReply.dispatched(threadId, typed);", "\n    })\n      .then((started)")
      : "const input = {};\n" + section("        return paneDeliveries.dispatch(", "\n      });\n      bindInterruptedTurn");
    const started = await evalSlice<Promise<{ turnId: string }>>(scope, send, "send");
    const bind = room
      ? section("            askPrs.closing(roomThreadId,", "            markDelivered(started);")
      : section("      // a deferred recycle's live session", "      function markDelivered(");
    evalSlice({ ...scope, started }, bind, "fold");
    expect(mail.unreadMail(store, threadId)).toEqual([]);
    expect.soft(store.row(threadId, row.id)?.comm?.read).toMatchObject({ state: "handed", turnId });
    const event = { threadId, turnId, ok: false, stopReason: "auth_required", promptAccepted };
    const finish = room
      ? section("        const { superseded, interrupted } = verifyDisposition;", "        markTurnSettled(")
      : section("        const delivered = !superseded && !disowned", "        if (delivered) heldQuestions.delete");
    const disposition = { superseded: false, interrupted: false, disowned: false };
    evalSlice({ ...scope, event, reply: "", settledReply: undefined, silent: false, promptDelivered, saveLandedCloses: vi.fn(), ...(room ? { verifyDisposition: disposition } : disposition) }, finish, "complete");
    paneWake.completed(bot.id, threadId, event);
    await vi.advanceTimersByTimeAsync(60_000);
    expect({ unread: mail.unreadMail(store, threadId).map(r => r.id), wakes: wake.mock.calls.length })
      .toEqual({ unread: promptAccepted ? [] : [row.id], wakes: promptAccepted && resume === "account recovery" ? 2 : 1 });
  }
  expect(store.row(threadId, row.id)?.comm?.read).toMatchObject({ state: "read", turnId: "accepted" });
  paneWake.accountReady("main");
  expect(wake).toHaveBeenCalledTimes(resume === "account recovery" ? 2 : 1);
});

function liveChat() {
  const { store, bot, threadId, reply } = chat();
  store.setActivity(bot.id, "working", threadId);
  const steer = vi.fn(async (_thread: string, _text: string, taken: (ok: boolean) => void) => {
    taken(true);
    return true;
  });
  const adapter = { capabilities: { queueing: true, steerConsumed: true }, steer };
  const steerer = evalSlice<NoteSteerer>({
    ...mail, store, NoteSteerer, steerUntilTaken, webhookWork: (row: Message) => "webhook" in row && row.webhook === true,
    hasPeerWatch: () => false, turnStartClaims: new Set(), liveTurnIdByThread: new Map([[threadId, "owner"]]), limitedStarts: new Set(),
    switchHeld, paneWake: { noteArrived: vi.fn() },
    botAccounts: { instance: () => ({ adapter }) }, peerInputJoined: vi.fn(), botWorking: () => bot.busy, ownerNotes: () => true,
  }, section("const noteSteer = new NoteSteerer(", "\n});") + "\n}); return noteSteer;", "steer");
  const report = (text: string, webhook = false) => store.appendMessage(threadId, { role: "bot", kind: "note", text, ...(webhook && { webhook }) });
  return { store, bot, threadId, reply, report, steer, arrive: () => steerer.noteArrived(bot.id, threadId) };
}

it.each(["pending", "applied", "after receipt"])("keeps a report for the next model when the old one takes it during a switch (%s)", async when => {
  const { store, bot, threadId, report, steer, arrive } = liveChat();
  const row = report("Worker finished");
  const pick = () => {
    store.patchBot(bot.id, modelPickPatch(bot, { instanceId: "other", model: "next" }));
    if (when !== "pending") store.setActivity(bot.id, "idle");
  };
  steer.mockImplementationOnce(async (_thread, _text, taken) => {
    if (when === "after receipt") queueMicrotask(() => { taken(true); queueMicrotask(pick); });
    else {
      pick();
      taken(true);
    }
    return true;
  });
  await arrive();
  expect(steer).toHaveBeenCalledOnce();
  expect(store.taskByThread(bot.id, threadId)?.paneNotesDeliveredId).not.toBe(row.id);
});

it("leaves an excluded webhook question eligible for its own wake after steering a report", async () => {
  const { store, bot, threadId, reply, report, steer, arrive } = liveChat();
  const question = reply(threadId, true, true);
  store.holdPaneNotes(bot.id, threadId, [question.id]);
  report("Worker finished");
  await arrive();
  expect(steer.mock.calls.map(call => call[1])).toEqual([paneNoteText("Worker finished")]);
  expect(mail.unreadMail(store, threadId).map(row => row.id)).toEqual([question.id]);
  expect(mail.hasUnreadReplyWake(store, threadId)).toBe(true);
  const included = store.appendMessage(threadId, {
    role: "bot", kind: "activity", text: "Which version?", comm: { ...question.comm!, mailKey: "owner-question" },
  });
  await arrive();
  expect(steer.mock.calls[1][1]).toContain("Which version?");
  expect(store.row(threadId, included.id)?.comm?.read).toMatchObject({ via: "steer", state: "read", turnId: "owner" });
  expect(mail.unreadMail(store, threadId).map(row => row.id)).toEqual([question.id]);
});

it("keeps the webhook delivery marker between two owner reports when steering", async () => {
  const { store, bot, threadId, report, steer, arrive } = liveChat();
  store.markPaneNotesDelivered(bot.id, threadId, report("X").id);
  store.markPaneNotesDelivered(bot.id, threadId, report("W", true).id);
  report("Y");
  await arrive();
  expect(steer.mock.calls.map(call => call[1])).toEqual([paneNoteText("Y")]);
});
