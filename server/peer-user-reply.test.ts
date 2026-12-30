import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { messageDatabase } from "./message-db.ts";
import { answering, joinQueuedAnswer, waitingForAnswer, type AnswerStart } from "./owed-reply.ts";
import { hasPeerWatch, takePeerReplyStamp, watchPeerTurn } from "./peer-takeover.ts";
import { _resetPeerUserReplies, beginPeerUserReply, cancelPeerUserReplies, drainPeerUserReplies, foldPeerQueuedSends, peerUserRuntime, persistPeerUserReply, recoverOwedReplies, settlePeerUserReplies, showPeerUserRuntime } from "./peer-user-reply.ts";
import { _resetSteerQueue, drainSteeredMessages, initializeSteerQueue, queueMark, queueSteeredMessage } from "./steer-queue.ts";
import { Store, type BotRecord, type Message } from "./store.ts";

describe("peer user replies", () => {
  let store: Store;
  let bot: BotRecord;
  let end: () => void;

  beforeEach(() => {
    _resetPeerUserReplies();
    _resetSteerQueue();
    work.mockClear();
    answer.mockClear();
    store = new Store(() => ({ instanceId: "fake", model: "fake" }));
    bot = store.createBot();
    end = watchPeerTurn(bot.threadId);
  });
  afterEach(() => { end(); _resetPeerUserReplies(); _resetSteerQueue(); vi.useRealTimers(); vi.restoreAllMocks(); });

  const event = (patch: Record<string, unknown>): RuntimeEvent => ({
    provider: "claude", eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), threadId: bot.threadId, turnId: "t1", ...patch,
  } as RuntimeEvent);
  const text = (body: string, extra: Record<string, unknown> = {}) => event({ type: "item.completed", itemType: "assistant_text", text: body, ...extra });
  const texts = () => store.messagesFor(bot.threadId).filter((message) => message.kind === "text");
  function user(body = "어느 브랜치인가요?") {
    peerUserRuntime(event({ type: "turn.started" }));
    const input = beginPeerUserReply(bot.id, bot.threadId, body)!;
    const message = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: body, steered: true });
    input.accept(message);
    const tag = input.prompt.match(/<user\d+>/)![0];
    return { input, message, mark: (reply: string) => `${tag}${reply}${tag.replace("<", "</")}` };
  }

  function joined(body = "Did the duet change?", props: Partial<Message> = {}) {
    const input = beginPeerUserReply(bot.id, bot.threadId, body, "pending")!;
    const message = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: body, steered: true, ...props });
    input.accept(message);
    input.consumed(true);
    return message;
  }

  function finish(ok = true) {
    peerUserRuntime(event({ type: "turn.completed", ok }));
    settlePeerUserReplies(bot.threadId, "t1");
    end();
  }

  const work = vi.fn(async () => {});
  const answer = vi.fn(async (_id: string, _prompt: string, opts: { threadId: string }) => {
    store.appendMessage(opts.threadId, { role: "bot", kind: "text", text: "Yes, I changed the duet." });
  });
  const drain = (busy = false) => drainPeerUserReplies(store, work, () => busy, null, answer);

  it("keeps the labeled peer reply only in the unsplit chat and answers the person separately", () => {
    const comm = { groupId: "g", withBotId: "other", withName: "Other", withColor: "blue" };
    const send = () => {
      const pending = new Map([[bot.threadId, comm]]);
      if (!persistPeerUserReply(store, text("Peer only."))) {
        const stamp = takePeerReplyStamp(pending, bot.threadId, { text: "Peer only." });
        store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Peer only.", comm: stamp });
      }
      finish();
      drain();
    };
    peerUserRuntime(event({ type: "turn.started" }));
    send();
    expect(texts()).toMatchObject([{ text: "Peer only.", comm }]);
    end = watchPeerTurn(bot.threadId);
    peerUserRuntime(event({ type: "turn.started" }));
    const line = joined();
    send();
    drain();
    expect(texts().map(row => row.text)).toEqual(["Peer only.", line.text, "Yes, I changed the duet."]);
    expect(texts().at(-1)?.comm).toBeUndefined();
    expect(work).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledExactlyOnceWith(bot.id, expect.stringContaining(line.text!), expect.objectContaining({
      threadId: bot.threadId, cardContinuation: true, webReader: true, rootStart: { kind: "inherit-thread" }, excludeMessageIds: [line.id],
    }));
  });

  it.each([
    ["peer only", "For my teammate."],
    ["empty", "<user1>  </user1>"],
    ["unclosed", "<user1>Yes"],
    ["wrong number", "<user2>Yes</user2>"],
    ["summary", "<user1>Yes</user1>"],
    ["compaction", ""],
    ["failure", ""],
    ["tools only", ""],
    ["card", ""],
  ])("asks for words without handing the work back after %s", (kind, body) => {
    peerUserRuntime(event({ type: "turn.started" }));
    const line = kind === "card" ? joined("B", { answersCard: "choice" }) : joined("Move the left take");
    if (kind === "compaction") peerUserRuntime(event({ type: "session.compacted" }));
    if (kind === "tools only") peerUserRuntime(event({ type: "item.completed", itemType: "tool", ok: true }));
    if (body) persistPeerUserReply(store, text(body, { summarized: kind === "summary" }));
    finish(kind !== "failure");
    drain();
    drain();
    expect(work).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledOnce();
    const prompt = answer.mock.calls[0]![1];
    expect(prompt).toContain(line.text);
    expect(prompt).toMatch(/already/);
    expect(prompt).toMatch(/do not/i);
    expect(prompt).not.toMatch(/<user|For my teammate/);
    expect(texts().map(row => row.role)).toEqual(["user", "bot"]);
  });

  it.each(["\u200b", "\u2060", "\u200e", "\u034f", "\ufe0f"])("keeps a line open after an invisible tag %j", filler => {
    joined();
    persistPeerUserReply(store, text(`<user1>${filler}</user1>`));
    finish();
    drain();
    expect(answer).toHaveBeenCalledOnce();
    expect(texts().filter(row => row.role === "bot")).toHaveLength(1);
  });

  it.each([false, true])("shows a real answer only once when a quick reply was first, receipt only %s", receipt => {
    const line = joined();
    store.appendMessage(bot.threadId, {
      role: "bot", kind: "text", text: receipt ? "Checking." : "Yes.", quick: { state: "answer", askId: line.id, ...(receipt && { receipt: true }) },
    });
    const item = text("<user1>Yes.</user1>");
    expect(peerUserRuntime(item, store)).toMatchObject({ text: receipt ? "Yes." : "" });
    persistPeerUserReply(store, item);
    finish();
    drain();
    expect(texts().filter(row => row.text === "Yes.")).toHaveLength(1);
    expect(answer).not.toHaveBeenCalled();
  });

  it.each([
    ["a reaction", {}, "No, 2 tests fail."],
    ["a late reply of another turn", {}, "No, 2 tests fail."],
    ["only a picture", { text: '<attached-image path="C:/pics/build.png" />' }, "No, 2 tests fail."],
    ["a take back", { takenBack: true }, ""],
    ["a stop", { stopped: true }, ""],
  ] as const)("shows and saves the same tagged answer once after %s", (kind, props, shown) => {
    const line = joined("Is the build green?", props);
    if (kind === "a reaction") store.toggleReaction(bot.threadId, line.id, "👀", bot.id);
    if (kind === "a late reply of another turn") store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "The import is done." });
    const before = texts();
    const item = text("<user1>No, 2 tests fail.</user1>");
    expect(peerUserRuntime(item, store)).toMatchObject({ text: shown });
    persistPeerUserReply(store, item);
    expect(peerUserRuntime(item, store)).toMatchObject({ text: "" });
    persistPeerUserReply(store, item);
    finish();
    drain();
    expect(texts().slice(before.length).map(row => row.text)).toEqual(shown ? [shown] : []);
    expect(answer).not.toHaveBeenCalled();
  });

  it("asks for no words when a reaction was the only reply", () => {
    const { message } = user();
    store.toggleReaction(bot.threadId, message.id, "👀", bot.id);
    persistPeerUserReply(store, text("For my teammate."));
    finish();
    drain();
    expect(work).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
  });

  it("does not count an echo from a room as a reply to the person", () => {
    joined();
    finish();
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "In the room.", roomEcho: { groupId: "room" } });
    drain();
    expect(answer).toHaveBeenCalledOnce();
  });

  it("delivers a repeated mark once to viewers and storage", () => {
    joined();
    const item = text("<user1>Yes.</user1>For my peer.<user1>Yes.</user1>");
    expect(peerUserRuntime(item)).toMatchObject({ text: "Yes." });
    persistPeerUserReply(store, item);
    finish();
    drain();
    expect(texts().filter(row => row.role === "bot")).toHaveLength(1);
    expect(answer).not.toHaveBeenCalled();
  });

  it("keeps words before a read separate from the answer to that read", () => {
    end();
    joined("Is the truck empty?");
    const next = beginPeerUserReply(bot.id, bot.threadId, "Is the stage booked?", "pending")!;
    next.accept(store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Is the stage booked?", steered: true }));
    const item = text("The truck is empty.");
    persistPeerUserReply(store, item);
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "The truck is empty." });
    next.consumed(true);
    finish();
    drain();
    expect(answer).toHaveBeenCalledOnce();
    expect(answer.mock.calls[0]![1]).toContain("stage");
    expect(answer.mock.calls[0]![1]).not.toContain("truck");
  });

  it.each([
    ["Can you verify the fix visually?", false], ["Can you take a screenshot?", false],
    ["Can you explain why?", true], ["어느 브랜치인가요?", true],
  ] as const)("only joins a plain question to a running answer: %s", (line, joins) => {
    end();
    joined();
    finish();
    drain();
    expect(answering(bot.threadId, line)).toBe(joins);
  });

  it("keeps the rest of a batch if an answer arrives during preparation", async () => {
    const first = joined("Move the song.");
    joined("Update the settings page.");
    finish();
    const sent: string[] = [];
    const dispatch: AnswerStart = async (_bot, prompt, opts) => {
      expect(answering(bot.threadId, "Update the settings page.")).toBe(true);
      expect(answering(bot.threadId, "Move another folder.")).toBe(false);
      store.patchMessage(bot.threadId, first.id, { reactions: [{ emoji: "👍", by: bot.id }] });
      if (!opts.answerPending()) return { cancelled: true };
      sent.push(prompt);
    };
    for (let i = 0; i < 2; i++) {
      drainPeerUserReplies(store, work, () => false, null, dispatch);
      await Promise.resolve();
    }
    expect(sent).toEqual([expect.stringContaining("Update the settings page.")]);
    expect(sent[0]).not.toContain("Move the song.");
  });

  it("keeps both reads when an earlier pending input disappears", () => {
    end();
    const first = beginPeerUserReply(bot.id, bot.threadId, "Dropped", "pending")!;
    const second = joined("Blue?");
    first.cancel();
    const third = joined("Larger?");
    finish();
    drain();
    expect(answer).toHaveBeenCalledExactlyOnceWith(bot.id, expect.any(String), expect.objectContaining({
      excludeMessageIds: [second.id, third.id],
    }));
  });

  it("keeps the receipt until the busy turn settles without polling", async () => {
    joined();
    finish();
    answer.mockRejectedValueOnce(Object.assign(new Error("the bot is still stopping its last turn"), { code: "BOT_BUSY" }));
    drain();
    await Promise.resolve();
    await Promise.resolve();
    expect(answer).toHaveBeenCalledOnce();
    drain();
    expect(answer).toHaveBeenCalledTimes(2);
    expect(work).not.toHaveBeenCalled();
  });

  it.each(["receipt", "covered", "reaction", "other turn", "edited", "stopped", "wrong mark shown", "unrelated quick"])("checks the chat before asking after %s", kind => {
    const row = joined("Did the track change?");
    finish();
    drain(true);
    if (kind === "edited") store.patchMessage(bot.threadId, row.id, { text: "A different question" });
    else if (kind === "stopped") store.patchMessage(bot.threadId, row.id, { stopped: true });
    else if (kind === "reaction") store.patchMessage(bot.threadId, row.id, { reactions: [{ by: bot.id, emoji: "👍" }] });
    else if (kind === "other turn" || kind === "wrong mark shown") store.appendMessage(bot.threadId, {
      role: "bot", kind: "text", text: "It did.", ...(kind === "other turn" ? { replyTurnId: "alarm" } : { replyToId: row.id }),
    });
    else store.appendMessage(bot.threadId, {
      role: "bot", kind: "text", text: kind === "receipt" ? "Working on it." : "It did.",
      quick: { state: "answer", askId: "ask", receipt: kind === "receipt" ? true : undefined, covers: kind === "unrelated quick" ? [] : [row.id] },
    });
    _resetPeerUserReplies();
    recoverOwedReplies();
    drain();
    expect(answer).toHaveBeenCalledTimes(kind === "receipt" || kind === "unrelated quick" ? 1 : 0);
    expect(work).not.toHaveBeenCalled();
  });

  it.each([true, false])("closes a silent answer turn on completion, success %s", async ok => {
    joined();
    finish();
    const send = vi.fn(async () => ({}));
    drainPeerUserReplies(store, work, () => false, null, send);
    await Promise.resolve();
    peerUserRuntime(event({ type: "turn.started", turnId: "only" }));
    peerUserRuntime(event({ type: "turn.completed", turnId: "only", ok }));
    settlePeerUserReplies(bot.threadId, "only");
    _resetPeerUserReplies();
    recoverOwedReplies();
    drain();
    expect(send).toHaveBeenCalledOnce();
    expect(answer).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });

  it("asks once for only the outstanding lines after an account switch", () => {
    const first = joined("Use the left take");
    joined("What about the bass?");
    const last = joined("How long?");
    persistPeerUserReply(store, text("<user2>It fits.</user2>"));
    finish();
    store.patchBot(bot.id, { modelSelection: { instanceId: "new", model: "new" } });
    drain();
    drain();
    expect(work).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledOnce();
    const [, prompt, opts] = answer.mock.calls[0]!;
    expect(prompt).toContain(first.text);
    expect(prompt).toContain(last.text);
    expect(prompt).not.toContain("bass");
    expect(opts).not.toHaveProperty("queuedModel");
    expect(texts().filter(row => row.role === "bot")).toHaveLength(2);
  });

  it.each(["alarm", "helper"])("keeps the answer separate while a %s turn holds the bot", kind => {
    joined();
    finish();
    drain(true);
    expect(answer).not.toHaveBeenCalled();
    store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: kind });
    drain();
    expect(answer).toHaveBeenCalledOnce();
    expect(answer.mock.calls[0]![1]).not.toContain(kind);
  });

  it("keeps an owed reply across a restart before dispatch", () => {
    joined();
    finish();
    _resetPeerUserReplies();
    store = new Store(() => ({ instanceId: "fake", model: "fake" }));
    recoverOwedReplies();
    drain();
    expect(answer).toHaveBeenCalledOnce();
    expect(work).not.toHaveBeenCalled();
  });

  it("keeps a receipt while the list that owns its chat is unavailable", () => {
    joined();
    finish();
    _resetPeerUserReplies();
    recoverOwedReplies();
    store.botsFile = "unreadable";
    const read = vi.spyOn(store, "bot").mockReturnValue(null);
    drain();
    read.mockRestore();
    store.botsFile = "loaded";
    expect(answer).not.toHaveBeenCalled();
    _resetPeerUserReplies();
    recoverOwedReplies();
    drain();
    expect(answer).toHaveBeenCalledOnce();
  });

  it("keeps Stop across a restart if the database refuses to remove the receipt", () => {
    joined();
    finish();
    const db = messageDatabase();
    db.exec("CREATE TEMP TRIGGER held BEFORE DELETE ON owed_replies BEGIN SELECT RAISE(ABORT, 'full'); END");
    try {
      cancelPeerUserReplies(bot.id, bot.threadId);
    } finally {
      db.exec("DROP TRIGGER held");
    }
    _resetSteerQueue();
    _resetPeerUserReplies();
    initializeSteerQueue(store);
    recoverOwedReplies();
    drain();
    expect(answer).not.toHaveBeenCalled();
  });

  it("keeps a queued nudge when the first gets a late answer before dispatch", () => {
    const first = joined();
    finish();
    const next = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "???" });
    const batch = joinQueuedAnswer(store, bot.id, bot.threadId, next)!;
    store.patchMessage(bot.threadId, first.id, { reactions: [{ by: bot.id, emoji: "👍" }] });
    expect(batch.opts.answerPending()).toBe(false);
    batch.done();
    expect(waitingForAnswer(bot.threadId, bot.id)).toEqual([next.id]);
    _resetPeerUserReplies();
    _resetSteerQueue();
    initializeSteerQueue(store);
    recoverOwedReplies();
    drain();
    expect(answer).toHaveBeenCalledOnce();
    expect(answer.mock.calls[0]?.[1]).toContain(next.text);
    expect(answer.mock.calls[0]?.[1]).not.toContain(first.text);
  });

  it("cancels a taken line on Stop before or after settlement", () => {
    joined();
    finish();
    cancelPeerUserReplies(bot.id, bot.threadId);
    drain();
    expect(answer).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });

  it("sends nothing if every taken line has words", () => {
    joined();
    joined("When?");
    persistPeerUserReply(store, text("<user2>Now.</user2><user1>Yes.</user1>"));
    finish();
    drain();
    expect(answer).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
    expect(texts().filter(row => row.role === "bot").map(row => row.text)).toEqual(["Now.", "Yes."]);
  });

  it("strips the user's marker from live and stored text, keeping the pane-note hold", () => {
    const input = user();
    const reply = text(`${input.mark("main 브랜치입니다.")}\nThe peer answer.`);
    expect(peerUserRuntime(reply)).toMatchObject({ text: "main 브랜치입니다.", phase: undefined });
    expect(persistPeerUserReply(store, reply)).toBe(true);
    persistPeerUserReply(store, reply);
    expect(texts().filter((message) => message.role === "bot")).toMatchObject([{ text: "main 브랜치입니다.", engine: "claude" }]);
    expect(hasPeerWatch(bot.threadId)).toBe(true);
    settlePeerUserReplies(bot.threadId, "t1");
    const start = vi.fn(async () => {});
    drainPeerUserReplies(store, start, () => false);
    expect(start).not.toHaveBeenCalled();
  });

  it("withholds partial markers and peer text from the streaming chat", () => {
    user();
    for (const delta of ["<us", "er1>네", "</user1>", "The peer answer."]) {
      expect(peerUserRuntime(event({ type: "content.delta", streamKind: "assistant_text", delta }))).toBeNull();
    }
    expect(peerUserRuntime(text("The peer answer."))).toMatchObject({ text: "" });
  });

  it("shows the owner's other PCs only what this PC's windows show of a split turn", () => {
    const input = user();
    const tagged = input.mark("main 브랜치입니다.");
    const windows: RuntimeEvent[] = [];
    const otherPcs: RuntimeEvent[] = [];
    const show = (runtime: RuntimeEvent) => showPeerUserRuntime(runtime, (visible) => windows.push(visible), (visible) => otherPcs.push(visible));
    for (const delta of [tagged.slice(0, 4), tagged.slice(4), "\nThe peer answer."]) show(event({ type: "content.delta", streamKind: "assistant_text", delta }));
    show(text(`${tagged}\nThe peer answer.`));
    show(event({ type: "turn.completed", ok: true }));
    expect(otherPcs).toEqual(windows);
    expect(otherPcs.map((visible) => visible.type)).toEqual(["item.completed", "turn.completed"]);
    expect(otherPcs[0]).toMatchObject({ text: "main 브랜치입니다." });
    expect(JSON.stringify(otherPcs)).not.toMatch(/peer answer|<\/?user/);
  });

  it.each([["the half above the line", { beforeLine: true }], ["a message the turn never finished", { unfinished: true }]] as const)("asks once more when all the bot left is %s", (_what, mark) => {
    peerUserRuntime(event({ type: "turn.started" }));
    const line = joined("Add the date too");
    persistPeerUserReply(store, text("The ferry leaves at nine", { beforeLine: true }));
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "The ferry leaves at nine", ...mark });
    finish();
    drain();
    drain();
    expect(answer).toHaveBeenCalledExactlyOnceWith(bot.id, expect.stringContaining(line.text!), expect.objectContaining({ excludeMessageIds: [line.id] }));
  });

  it("starts one ordinary follow-up using the unanswered user's original row", () => {
    const input = user();
    persistPeerUserReply(store, text("The peer answer."));
    const start = vi.fn(async () => {});
    drainPeerUserReplies(store, start, () => false);
    expect(start).not.toHaveBeenCalled();
    settlePeerUserReplies(bot.threadId, "t1");
    drainPeerUserReplies(store, start, () => false);
    drainPeerUserReplies(store, start, () => false);
    expect(start).toHaveBeenCalledExactlyOnceWith(bot.id, input.message.text, { threadId: bot.threadId, userMessage: input.message, excludeMessageIds: [input.message.id] });
    expect(texts().filter((message) => message.role === "user")).toEqual([input.message]);
  });

  it("follows the user message when peer setup ends without a completion event", () => {
    const input = user();
    end();
    const start = vi.fn(async () => {});
    drainPeerUserReplies(store, start, () => false);
    expect(start).toHaveBeenCalledExactlyOnceWith(bot.id, input.message.text, expect.objectContaining({ userMessage: input.message }));
  });

  it.each(["", " ", "<user1>요약</user1>"])("does not count blank or summarized output as a user reply: %s", (body) => {
    user();
    persistPeerUserReply(store, text(body, { summarized: true }));
    settlePeerUserReplies(bot.threadId, "t1");
    const start = vi.fn(async () => {});
    drainPeerUserReplies(store, start, () => false);
    expect(start).toHaveBeenCalledOnce();
    expect(texts().filter((message) => message.role === "bot")).toEqual([]);
  });

  it("follows only the unanswered message when several user messages join", () => {
    const first = user("First question?");
    const second = user("Second question?");
    persistPeerUserReply(store, text(second.mark("Second answer.")));
    settlePeerUserReplies(bot.threadId, "t1");
    const start = vi.fn(async () => {});
    drainPeerUserReplies(store, start, () => false);
    expect(start).toHaveBeenCalledExactlyOnceWith(bot.id, first.message.text, expect.objectContaining({ userMessage: first.message }));
  });

  it("ignores stale text and completion when deciding whether a user was answered", () => {
    const input = user();
    expect(persistPeerUserReply(store, text(input.mark("Old answer."), { turnId: "old" }))).toBe(false);
    settlePeerUserReplies(bot.threadId, "old");
    const start = vi.fn(async () => {});
    drainPeerUserReplies(store, start, () => false);
    expect(start).not.toHaveBeenCalled();
    settlePeerUserReplies(bot.threadId, "t1");
    drainPeerUserReplies(store, start, () => false);
    expect(start).toHaveBeenCalledOnce();
  });

  it("reports a terminal follow-up dispatch error without waiting for another drain", async () => {
    user();
    settlePeerUserReplies(bot.threadId, "t1");
    const start = vi.fn().mockRejectedValue(new Error("provider unavailable"));
    drainPeerUserReplies(store, start, () => false);
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(store.messagesFor(bot.threadId).filter((message) => message.kind === "activity")).toMatchObject([
      { tool: { name: "error: queued message could not start - provider unavailable", ok: false } },
    ]);
    drainPeerUserReplies(store, start, () => false);
    expect(start).toHaveBeenCalledOnce();
    expect(texts()).toHaveLength(1);
  });

  it("retries a busy follow-up without another drain or duplicate user row", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const input = user();
    settlePeerUserReplies(bot.threadId, "t1");
    const start = vi.fn().mockRejectedValueOnce(new Error("the bot is still stopping its last turn")).mockResolvedValue(undefined);
    drainPeerUserReplies(store, start, () => false);
    await Promise.resolve();
    drainPeerUserReplies(store, start, () => false);
    expect(start).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1]![2].userMessage).toEqual(input.message);
    expect(texts()).toEqual([input.message]);
  });

  it("does not retry a busy follow-up after Stop", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    user();
    settlePeerUserReplies(bot.threadId, "t1");
    const start = vi.fn().mockRejectedValue(new Error("the bot is still stopping its last turn"));
    drainPeerUserReplies(store, start, () => false);
    await Promise.resolve();
    cancelPeerUserReplies(bot.id);
    await vi.advanceTimersByTimeAsync(500);
    settlePeerUserReplies(bot.threadId, "t1");
    drainPeerUserReplies(store, start, () => false);
    expect(start).toHaveBeenCalledOnce();
    expect(store.messagesFor(bot.threadId).filter((message) => message.kind === "activity")).toEqual([]);
  });

  it("starts the next unanswered message after a terminal dispatch error", async () => {
    user("First question");
    const second = user("Second question");
    settlePeerUserReplies(bot.threadId, "t1");
    const start = vi.fn().mockRejectedValueOnce(new Error("provider unavailable")).mockResolvedValue(undefined);
    drainPeerUserReplies(store, start, () => false);
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1]![2].userMessage).toEqual(second.message);
  });

  it.each(["codex", "claude", "grok", "antigravity", "muse"])("asks only a reader for words and leaves an unread line queued (%s)", provider => {
    const steering = provider === "claude" || provider === "codex" || provider === "grok";
    const since = queueMark();
    queueSteeredMessage(bot.id, bot.threadId, "Check the duet");
    const prompts = foldPeerQueuedSends(store, bot.id, bot.threadId, since, steering);
    expect(prompts).toHaveLength(steering ? 1 : 0);
    peerUserRuntime(event({ type: "turn.started", provider }));
    peerUserRuntime(event({ type: "turn.completed", provider, promptAccepted: true, ok: true }));
    settlePeerUserReplies(bot.threadId, "t1");
    end();
    drain();
    drainSteeredMessages(store, work);
    expect(answer).toHaveBeenCalledTimes(steering ? 1 : 0);
    expect(work).toHaveBeenCalledTimes(steering ? 0 : 1);
    expect(texts().filter(row => row.role === "user")).toHaveLength(1);
  });

  it.each(["codex", "claude", "grok", "antigravity", "muse"])("keeps accepted handoff input separate across two default bots (%s)", provider => {
    const other = store.createBot();
    const finish = watchPeerTurn(other.threadId);
    const start = vi.fn(async () => {});
    try {
      for (const target of [bot, other]) {
        const since = queueMark();
        queueSteeredMessage(target.id, target.threadId, "Check the monitor");
        foldPeerQueuedSends(store, target.id, target.threadId, since, true);
        const scope = { provider, threadId: target.threadId };
        peerUserRuntime(event({ ...scope, type: "turn.started" }));
        persistPeerUserReply(store, text("The left one.", scope));
        peerUserRuntime(event({ ...scope, type: "turn.completed", ok: true }));
        settlePeerUserReplies(target.threadId, "t1");
      }
      drainPeerUserReplies(store, start, () => false);
      expect(start).not.toHaveBeenCalled();
    } finally { finish(); }
  });

  it.each([true, false])("retries folded input only when the prompt was never taken (accepted = %s)", accepted => {
    const since = queueMark();
    queueSteeredMessage(bot.id, bot.threadId, "Check the monitor");
    foldPeerQueuedSends(store, bot.id, bot.threadId, since, true);
    peerUserRuntime(event({ type: "turn.started" }));
    if (accepted) persistPeerUserReply(store, text("The left monitor is connected."));
    peerUserRuntime(event({ type: "turn.completed", ok: accepted, promptAccepted: accepted }));
    settlePeerUserReplies(bot.threadId, "t1");
    const start = vi.fn(async () => {});
    drainPeerUserReplies(store, start, () => false);
    drainPeerUserReplies(store, start, () => false);
    expect(start).toHaveBeenCalledTimes(accepted ? 0 : 1);
    expect(texts().filter(row => row.role === "user")).toHaveLength(1);
  });

  it("marks preparation-folded user input and retains its own identity", () => {
    const since = queueMark();
    queueSteeredMessage(bot.id, bot.threadId, "User question");
    const prompts = foldPeerQueuedSends(store, bot.id, bot.threadId, since, true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("<user1>");
    expect(texts()).toMatchObject([{ role: "user", text: "User question", steered: true }]);
    expect(texts()[0]!.from).toBeUndefined();
  });

  it("names the question of a folded answer when the chat shows another version by then", () => {
    end();
    const card = store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "Q", subtitle: "Book lunch?", options: ["Yes", "No"], askUser: true, staysOpen: true } });
    const since = queueMark();
    queueSteeredMessage(bot.id, bot.threadId, "Yes", { answersCard: card.id });
    store.branchMessage(bot.threadId, card.id, "Start over");
    expect(foldPeerQueuedSends(store, bot.id, bot.threadId, since, true)).toEqual(["Re: “Book lunch?”\nYes"]);
  });

  it("leaves input for a non-steering engine queued until the peer turn ends", () => {
    const since = queueMark();
    queueSteeredMessage(bot.id, bot.threadId, "User question");
    store.patchBot(bot.id, { busy: true });
    expect(foldPeerQueuedSends(store, bot.id, bot.threadId, since, false)).toEqual([]);
    expect(texts()).toEqual([]);
    const start = vi.fn();
    drainSteeredMessages(store, start);
    expect(start).not.toHaveBeenCalled();
    end();
    store.patchBot(bot.id, { busy: false });
    drainSteeredMessages(store, start);
    drainSteeredMessages(store, start);
    expect(start).toHaveBeenCalledOnce();
    expect(texts()).toMatchObject([{ role: "user", text: "User question" }]);
  });

  it("preserves normal user runtime text and preparation folding", () => {
    end();
    const literal = text("<user1>Example markup</user1>");
    expect(peerUserRuntime(literal)).toBe(literal);
    expect(persistPeerUserReply(store, literal)).toBe(false);
    const since = queueMark();
    queueSteeredMessage(bot.id, bot.threadId, "Normal user question");
    expect(foldPeerQueuedSends(store, bot.id, bot.threadId, since, false)).toEqual(["Normal user question"]);
  });
});
