import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { isCompletedTaskRecord } from "../shared/task-resume.ts";
import { promptDelivered } from "./pane-delivery.ts";
import {
  idleReopenStampReason,
  isRecoveringPacket,
  lastUserInstruction,
  owedRoomResponders,
  packetAfterInterruption,
  persistPendingAtClose,
  shouldStampRecoveryDismiss,
  shutdownStampsForClose,
  turnCompletionDisposition,
  unsettledRequest,
} from "./task-recovery-flush.ts";
import { recordTaskCompletion, seedTaskResumePacket, stampTaskResumePacket } from "./task-state-fold.ts";

const indexSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");
const botChatSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "bot-chat-routes.ts"), "utf8");

const seed = () => seedTaskResumePacket({
  botId: "bot-1",
  threadId: "thread-1",
  text: "Prepare a weekly competitor brief",
  messageId: "message-1",
  now: 100,
  turnsAtWrite: 0,
});

describe("task recovery interruption flush", () => {
  it.each([["", false], ["Checking the dates", true], ["Friday", false]] as const)("only an answer settles the instruction, reply %s", (reply, progress) => {
    const end = indexSource.indexOf("if (delivered && event.ok && !interrupted) fileTurnLeftovers(");
    const start = indexSource.lastIndexOf("persistTaskPacket(recordTaskCompletion(packet, {", end);
    const fold = indexSource.slice(start, end);
    const event = { provider: "codex" as const, ok: true, promptAccepted: true };
    const persistTaskPacket = vi.fn();
    new Function("scope", `with (scope) { ${fold} }`)({
      event, delivered: promptDelivered(event, false, reply, progress, false), packet: seed(), reply,
      settledReply: reply ? { messageId: "result" } : undefined, usage: undefined, interrupted: false,
      recordTaskCompletion, persistTaskPacket, eventTime: () => 200,
    });
    const packet = persistTaskPacket.mock.calls[0]![0];
    expect(packet.settledInstructionId).toBe(reply === "Friday" ? "message-1" : undefined);
    expect(packet.evidence).toHaveLength(reply === "Friday" ? 2 : 1);
  });

  it("stamps an existing packet stop or crash without widening eligibility", () => {
    const stopped = packetAfterInterruption(seed(), "stop", { now: 300, turnsAtWrite: 1 });
    const crashed = packetAfterInterruption(seed(), "crash", { now: 400, turnsAtWrite: 1 });

    expect(stopped).toMatchObject({
      goal: "Prepare a weekly competitor brief",
      flushReason: "stop",
      updatedAt: 300,
      turnsAtWrite: 1,
    });
    expect(crashed).toMatchObject({ flushReason: "crash", updatedAt: 400 });
  });

  it("seeds a stop or crash packet from the last user instruction when none exists", () => {
    const instruction = lastUserInstruction([
      { id: "quiz", role: "bot", kind: "options", at: 50 },
      { id: "message-2", role: "user", kind: "text", text: "Finish the weekly brief", at: 200 },
    ]);
    expect(instruction).toEqual({
      text: "Finish the weekly brief",
      messageId: "message-2",
      at: 200,
    });

    const created = packetAfterInterruption(null, "stop", { now: 300, turnsAtWrite: 0 }, {
      botId: "bot-1",
      threadId: "thread-1",
      text: instruction!.text,
      messageId: instruction!.messageId,
      now: instruction!.at,
      turnsAtWrite: 0,
    });

    expect(created).toMatchObject({
      botId: "bot-1",
      threadId: "thread-1",
      goal: "Finish the weekly brief",
      nextAction: "Finish the weekly brief",
      flushReason: "stop",
    });
    expect(packetAfterInterruption(null, "crash", { now: 1, turnsAtWrite: 0 })).toBeNull();
  });
});

describe("room answers owed after a restart", () => {
  const members = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const text = (id: string, botId?: string) => ({ id, role: botId ? "bot" : "user", kind: "text", text: id, ...(botId ? { from: { botId } } : {}) });
  const all = () => members;

  it("owes the responders that never answered, bar the one being resumed", () => {
    const rows = [text("old", "c"), text("line"), text("a1", "a"), text("b-half", "b")];
    expect(owedRoomResponders(rows, "line", all, "b")).toEqual([{ id: "c" }]);
    expect(owedRoomResponders([...rows, text("c1", "c")], "line", all, "b")).toEqual([]);
  });

  it("counts a question card as an answer, but not a tool row", () => {
    const row = (id: string, kind: string, botId: string) => ({ id, role: "bot", kind, from: { botId } });
    const rows = [text("line"), row("a-card", "options", "a"), text("b-half", "b"), row("c-tool", "activity", "c")];
    expect(owedRoomResponders(rows, "line", all, "b")).toEqual([{ id: "c" }]);
  });

  it("owes nobody when the line is gone", () => {
    expect(owedRoomResponders([text("line"), text("b-half", "b")], "missing", all, "b")).toEqual([]);
  });

  it("owes the rest when a member brought in by a mention was the one cut off", () => {
    const rows = [text("line"), text("a1", "a"), text("b-half", "b")];
    expect(owedRoomResponders(rows, "line", () => [{ id: "a" }, { id: "c" }], "b")).toEqual([{ id: "c" }]);
  });
});

describe("normal-reopen shutdown stamps", () => {
  const turnEnd = { flushReason: "turn-end", goal: "Publish the brief", botId: "bot-1" };
  const progress = { flushReason: "progress", goal: "Publish the brief", botId: "bot-1" };
  const stopped = { flushReason: "stop", goal: "Publish the brief", botId: "bot-1" };

  it("stamps shutdown for an idle forever thread with a settled record", () => {
    expect(idleReopenStampReason(turnEnd)).toBe("shutdown");
    expect(idleReopenStampReason({ flushReason: "approval", goal: "Wait for login" })).toBe("shutdown");
    expect(idleReopenStampReason({ flushReason: "engine-switch", goal: "Keep going" })).toBe("shutdown");
    expect(idleReopenStampReason({ flushReason: "pre-compaction", goal: "Keep going" })).toBe("shutdown");
  });

  it("stamps a completed turn-end for a quiet reopen without restoring nextAction", () => {
    const completed = recordTaskCompletion(seed(), {
      ok: true,
      reply: "Draft complete with five cited sources.",
      now: 300,
      turnsAtWrite: 1,
    });
    expect(completed.nextAction).toBe("");
    expect(idleReopenStampReason(completed)).toBe("shutdown");

    const stamped = stampTaskResumePacket(completed, "shutdown", { now: 400 });
    expect(stamped.flushReason).toBe("shutdown");
    expect(stamped.nextAction).toBe("");
    expect(stamped.completed).toEqual([]);
    expect(isCompletedTaskRecord(stamped)).toBe(true);
  });

  it("does not treat a finished 4/4 record as unfinished work on idle reopen", () => {
    const finished = {
      flushReason: "turn-end",
      goal: "Publish the brief",
      botId: "bot-1",
      nextAction: "Publish the brief",
      completed: [
        { note: "Research", at: 1 },
        { note: "Draft", at: 2 },
        { note: "Citations", at: 3 },
        { note: "Published the brief", at: 4 },
      ],
      plan: [
        { status: "done" },
        { status: "done" },
        { status: "done" },
        { status: "done" },
      ],
      blockers: [],
    };
    expect(isCompletedTaskRecord(finished)).toBe(true);
    expect(idleReopenStampReason(finished)).toBe("shutdown");
    expect(idleReopenStampReason({
      ...finished,
      flushReason: "progress",
    })).toBeNull();
  });

  it("does not call an ordinary reopen of a finished conversation an interruption", () => {
    const finished = stampTaskResumePacket(
      recordTaskCompletion(seed(), { ok: true, reply: "Prepared the brief.", now: 200 }),
      "shutdown",
      { now: 300 },
    );
    const interrupted = stampTaskResumePacket(seed(), "shutdown", { now: 300 });

    expect(isCompletedTaskRecord(finished)).toBe(true);
    expect(isRecoveringPacket(finished)).toBe(false);
    expect(isRecoveringPacket(interrupted)).toBe(true);
    expect(isRecoveringPacket(stampTaskResumePacket(seed(), "stop", { now: 300 }))).toBe(true);
    expect(isRecoveringPacket(seed())).toBe(false);
    expect(isRecoveringPacket(null)).toBe(false);
  });

  it("does not invent a record for empty or new bots, or re-nag a dismissed thread", () => {
    expect(idleReopenStampReason(null)).toBeNull();
    expect(idleReopenStampReason(progress)).toBeNull();
  });

  it("leaves crash, stop, and shutdown packets for those paths", () => {
    expect(idleReopenStampReason({ flushReason: "crash", goal: "Recover" })).toBeNull();
    expect(idleReopenStampReason(stopped)).toBeNull();
    expect(idleReopenStampReason({ flushReason: "shutdown", goal: "Recover" })).toBeNull();
  });

  it("collects busy interrupt stamps and idle forever-chat reopen without widening live turn-end", () => {
    const packets: Record<string, { flushReason: string; goal: string; botId: string } | null> = {
      "idle-thread": turnEnd,
      "dismissed-thread": progress,
      "empty-thread": null,
      "stopped-thread": stopped,
      "busy-thread": { flushReason: "progress", goal: "In flight", botId: "busy" },
      "room-idle": { ...turnEnd, botId: "idle" },
      "room-busy": { flushReason: "progress", goal: "Room turn", botId: "speaker" },
    };

    expect(shutdownStampsForClose({
      bots: [
        { id: "idle", busy: false, threadId: "idle-thread" },
        { id: "new", busy: false, threadId: "empty-thread" },
        { id: "dismissed", busy: false, threadId: "dismissed-thread" },
        { id: "stopped", busy: false, threadId: "stopped-thread" },
        { id: "busy", busy: true, threadId: "busy-thread", activeThreadId: "busy-thread" },
        { id: "speaker", busy: true, threadId: "speaker-dm", activeThreadId: "speaker-dm" },
        { id: "routine", busy: true, threadId: "viewed-thread", activeThreadId: "viewed-thread" },
      ],
      groups: [
        { threadId: "room-idle", busyBotId: null, memberIds: ["idle"] },
        { threadId: "room-busy", busyBotId: "speaker", memberIds: ["speaker", "idle"] },
      ],
      routineThreadByBotId: { routine: "routine-thread" },
      packetFor: (threadId) => packets[threadId] ?? null,
    })).toEqual([
      { threadId: "busy-thread", botId: "busy", reason: "shutdown" },
      { threadId: "speaker-dm", botId: "speaker", reason: "shutdown" },
      { threadId: "routine-thread", botId: "routine", reason: "shutdown" },
      { threadId: "room-busy", botId: "speaker", reason: "shutdown" },
      { threadId: "idle-thread", botId: "idle", reason: "shutdown" },
      { threadId: "room-idle", botId: "idle", reason: "shutdown" },
    ]);
    expect(idleReopenStampReason(progress)).toBeNull();
    expect(indexSource).toMatch(/hostShutdown[\s\S]*shutdownStampsForClose[\s\S]*taskPacketForWrite/);
    expect(indexSource).toContain("if (packet && !hostShutdownStarted)");
  });

  it("stamps every other thread and still saves when one record will not read at close", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const packets: Record<string, typeof turnEnd> = { "idle-thread": { ...turnEnd, botId: "idle" }, "room-idle": { ...turnEnd, botId: "idle" } };
    try {
      expect(shutdownStampsForClose({
        bots: [{ id: "held", busy: false, threadId: "held-thread" }, { id: "idle", busy: false, threadId: "idle-thread" }],
        groups: [{ threadId: "held-room", busyBotId: null, memberIds: ["idle"] }, { threadId: "room-idle", busyBotId: null, memberIds: ["idle"] }],
        packetFor: (threadId) => {
          if (threadId.startsWith("held")) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
          return packets[threadId] ?? null;
        },
      })).toEqual([
        { threadId: "idle-thread", botId: "idle", reason: "shutdown" },
        { threadId: "room-idle", botId: "idle", reason: "shutdown" },
      ]);
      expect(log.mock.calls.map(([line]) => String(line))).toEqual([expect.stringContaining("held-thread"), expect.stringContaining("held-room")]);
    } finally {
      log.mockRestore();
    }
    // a stamp that fails still lets the pending records and the store's saves run
    expect(indexSource.replace(/\r\n/g, "\n")).toMatch(/for \(const stamp of shutdownStampsForClose\([\s\S]*?\}\)\) \{\n\s*try \{\n\s*flushInterruptedTask\(stamp\.threadId, stamp\.botId, stamp\.reason\);\n\s*\} catch \(error\) \{[\s\S]*?\n {2}persistPendingAtClose\(\[\.\.\.pendingTaskPackets\.keys\(\)\][\s\S]*?store\.flushSaves\(\);/);
  });

  it("saves every other waiting record and still makes the final save when one save throws at close", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const waiting: Record<string, { threadId: string } | undefined> = { first: { threadId: "first" }, held: { threadId: "held" }, gone: undefined, last: { threadId: "last" } };
    const saved: string[] = [];
    try {
      persistPendingAtClose(Object.keys(waiting), (threadId) => waiting[threadId], (packet) => {
        if (packet.threadId === "held") throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
        saved.push(packet.threadId);
      });
      expect(saved).toEqual(["first", "last"]);
      expect(log.mock.calls.map(([line]) => String(line))).toEqual([expect.stringContaining("held")]);
    } finally {
      log.mockRestore();
    }
    expect(indexSource.replace(/\r\n/g, "\n")).toMatch(/\n {2}persistPendingAtClose\(\[\.\.\.pendingTaskPackets\.keys\(\)\], [^\n]*\);\n {2}store\.flushSaves\(\);/);
  });

  it("waits for the done log and the post looks before quitting", () => {
    expect(indexSource.replace(/\r\n/g, "\n")).toMatch(/hostShutdown = [\s\S]*void flushDoneLogAfter\(registry\.disposeAll\(\)\)\.finally\(\(\) => roomFixes\?\.looksSaved\(\)\)\.finally\(\(\) => endLinkCopies\(\(\) => store\.flushSaves\(\)\)\)\.finally\(\(\) => \{\n\s*closeMessageDb\(\);\n\s*process\.exit\(0\);/);
  });
});

describe("Continuity Resume prompt", () => {
  it("does not tell the model to verify a saved Goal/Next against the conversation", () => {
    expect(indexSource).toContain("TASK_RESUME_PROMPT");
    expect(indexSource).toContain("startTurn(bot.id, TASK_RESUME_PROMPT");
    expect(indexSource).not.toContain("Continue the saved task from its recorded next action");
    expect(indexSource).not.toContain("Verify the record against the conversation before acting");
  });
});

describe("unsettled request", () => {
  const line = (id: string, text: string, steered?: true) => ({ id, role: "user", kind: "text", text, at: 0, steered });
  const file = '<attached-file path="C:/b.txt" name="b.txt" size="9" />';
  const path = [
    line("a", "Polish the script"),
    line("a-more", "Also tighten scene 2", true),
    { id: "a-reply", role: "bot", kind: "text", text: "Polished.", at: 0 },
    line("b", "Review the new script"),
    line("b-file", file, true),
  ];

  it("reads each line since the record settled, with the ones sent into its turn", () => {
    expect(unsettledRequest({ instructionId: "b", settledInstructionId: "a" }, path)).toBe(`Review the new script | ${file}`);
    expect(unsettledRequest({ instructionId: "c", settledInstructionId: "a" }, [...path, line("c", "continue")]))
      .toBe(`Review the new script | ${file} | continue`);
    expect(unsettledRequest({ instructionId: "b" }, path)).toBe(`Review the new script | ${file}`);
  });

  it("stops at the settled instruction or the request when there is no marker", () => {
    let reads = 0;
    const old = { ...line("old", "Earlier"), get role() { reads++; return "user"; } };
    expect(unsettledRequest({ instructionId: "b", settledInstructionId: "a" }, [old, ...path])).toBe(`Review the new script | ${file}`);
    expect(unsettledRequest({ instructionId: "b" }, [old, ...path.slice(3)])).toBe(`Review the new script | ${file}`);
    expect(reads).toBe(0);
  });

  it("a line said on a call is no newer request", () => {
    const spoken = { ...line("s", "and the blue one"), call: { id: "c-0123456789ab" } };
    expect(unsettledRequest({ instructionId: "b", settledInstructionId: "a" }, [...path, spoken])).toBe(`Review the new script | ${file}`);
  });

  it("is empty while the record is settled or behind the conversation", () => {
    expect(unsettledRequest({ instructionId: "b", settledInstructionId: "b" }, path)).toBe("");
    expect(unsettledRequest({}, path)).toBe("");
    expect(unsettledRequest(null, path)).toBe("");
    expect(unsettledRequest({ instructionId: "gone", settledInstructionId: "a" }, path)).toBe("");
    expect(unsettledRequest({ instructionId: "b", settledInstructionId: "a" }, [...path, line("c", "Answered on another device")]))
      .toBe("");
  });

  it("reads the packet from before this send, and a Resume card names it once", () => {
    expect(indexSource).toContain('let unsettled = routineTurn || afterRefusal ? "" : unsettledRequest(priorTaskPacket, messagesBeforeSummary, skipTranscript);');
    expect(indexSource).toContain('(opts?.cardContinuation ? "" : text.trim()) || (unsettled ? "" : latestUser?.text) || ""');
    expect(indexSource).toContain("{ recovering, latestUserText: recoveryLatestUserText, unsettledRequest: unsettled, allAsks: statusTurn, ownTools }");
    expect(indexSource).toContain('taskRecordBlock(ownerHandoff ? handoffRecord(taskRecord, userMessage.id) : taskRecord,');
    expect(indexSource).toContain('{ recovering: recovering || (!afterRefusal && Boolean(continuation)), latestUserText: ownerHandoff ? "" : recoveryLatestUserText,');
    expect(indexSource).toContain('unsettledRequest: continuation && ownerHandoff ? "" : unsettled, allAsks: statusTurn, ownTools }');
  });
});

describe("turn completion disposition after stop", () => {
  it("keeps an interrupted completion when no newer turn is live", () => {
    expect(turnCompletionDisposition({
      eventTurnId: "turn-stop",
      liveTurnId: "turn-stop",
      interruptedTurnIds: new Set(["turn-stop"]),
      interruptedAt: 2,
      dispatchedAt: 1,
    })).toEqual({ superseded: false, interrupted: true });
  });

  it("does not treat a later resume completion as stale", () => {
    expect(turnCompletionDisposition({
      eventTurnId: "turn-resume",
      liveTurnId: "turn-resume",
      interruptedTurnIds: new Set(["turn-stop"]),
      interruptedAt: 2,
      dispatchedAt: 3,
    })).toEqual({ superseded: false, interrupted: false });
  });

  it("reads a cancelled terminal state as an interruption", () => {
    // ACP cancellation settles ok:true — nothing marked the turn interrupted,
    // so only the stop reason can tell a timeout from a clean finish
    expect(turnCompletionDisposition({
      eventTurnId: "turn-timeout",
      liveTurnId: "turn-timeout",
      interruptedTurnIds: new Set(),
      interruptedAt: 0,
      dispatchedAt: 1,
      stopReason: "cancelled",
    })).toEqual({ superseded: false, interrupted: true });
  });

  it("reads an interrupted terminal state as an interruption", () => {
    expect(turnCompletionDisposition({
      eventTurnId: "turn-stall",
      liveTurnId: "turn-stall",
      interruptedTurnIds: new Set(),
      interruptedAt: 0,
      dispatchedAt: 1,
      stopReason: "interrupted",
    })).toEqual({ superseded: false, interrupted: true });
  });

  it("leaves an ordinary end_turn uninterrupted", () => {
    expect(turnCompletionDisposition({
      eventTurnId: "turn-done",
      liveTurnId: "turn-done",
      interruptedTurnIds: new Set(),
      interruptedAt: 0,
      dispatchedAt: 1,
      stopReason: "end_turn",
    })).toEqual({ superseded: false, interrupted: false });
  });

  it.each(["hook_denied", "agent_cancelled"])("leaves a %s failure out of the Resume card", (stopReason) => {
    expect(turnCompletionDisposition({
      eventTurnId: "turn-denied",
      liveTurnId: "turn-denied",
      interruptedTurnIds: new Set(),
      interruptedAt: 0,
      dispatchedAt: 1,
      stopReason,
    })).toEqual({ superseded: false, interrupted: false });
  });

  it("ignores a late stopped completion after a newer turn dispatched", () => {
    expect(turnCompletionDisposition({
      eventTurnId: "turn-stop",
      liveTurnId: "turn-resume",
      interruptedTurnIds: new Set(["turn-stop"]),
      interruptedAt: 2,
      dispatchedAt: 3,
    })).toEqual({ superseded: true, interrupted: true });
  });

  it("announces turn.dispatch only after startClaimedTurn accepts the bot", () => {
    const start = indexSource.indexOf("async function startTurn(");
    const claimed = indexSource.indexOf("async function startClaimedTurn(");
    expect(start).toBeGreaterThan(-1);
    expect(claimed).toBeGreaterThan(start);
    expect(indexSource.slice(start, claimed)).not.toContain('kind: "turn.dispatch"');
    const busy = indexSource.indexOf("if (bot.busy && !lane) throw busyRejection", claimed);
    const dispatch = indexSource.indexOf('kind: "turn.dispatch"', claimed);
    expect(busy).toBeGreaterThan(claimed);
    expect(dispatch).toBeGreaterThan(busy);
  });

  it("drops the task's cursors and seed when a rewound turn dispatches, not only the bot mirror", () => {
    expect(indexSource).toContain("if (!taskOnly && rewound) store.clearResumeCursors(bot.id, threadId);");
    expect(indexSource).toContain("if (!taskOnly && rewound) store.patchBot(bot.id, { rewound: false });");
    expect(indexSource).not.toContain("{ rewound: false, resumeCursors: {} }");
  });

  it("clears a rewound turn's cursors before the send, so a session announced during dispatch survives", () => {
    const claimed = indexSource.indexOf("async function startClaimedTurn(");
    const dispatch = indexSource.indexOf("const started = await dispatchAdapterTurn(", claimed);
    const send = indexSource.indexOf("return session ? providerEvents.send(live.adapter, input, session) : live.adapter.sendTurn(input);", dispatch);
    const clear = indexSource.indexOf("if (!taskOnly && rewound) store.clearResumeCursors(bot.id, threadId);", claimed);
    const spent = indexSource.indexOf("if (!taskOnly && rewound) store.patchBot(bot.id, { rewound: false });", claimed);
    expect(dispatch).toBeGreaterThan(claimed);
    expect(send).toBeGreaterThan(dispatch);
    expect(clear).toBeGreaterThan(claimed);
    expect(clear).toBeLessThan(dispatch);
    expect(spent).toBeGreaterThan(dispatch);
    expect(spent).toBeGreaterThan(send);
    expect(indexSource.slice(send, spent)).not.toContain("clearResumeCursors");
  });

  it("retains a staged send on a failed write without having to request retention twice", () => {
    const source = indexSource.slice(indexSource.indexOf("function persistTaskPacket(")).split(/\r?\n}/, 1)[0] + "\n}";
    const queue = vi.fn();
    const writeTaskPacket = vi.fn(() => { throw new Error("write failed"); });
    const persist = new Function("store", "pendingTaskPackets", "queueTaskPacket", "console",
      stripTypeScriptTypes(source) + "\nreturn persistTaskPacket;")({ writeTaskPacket }, new Map(), queue, { error: vi.fn() });
    const packet = { threadId: "staged" };
    expect(persist(packet, { staged: true })).toBeNull();
    expect(writeTaskPacket).toHaveBeenCalledWith(packet, { staged: true }, []);
    expect(queue).toHaveBeenCalledWith(packet, []);
    persist({ threadId: "ordinary" });
    expect(queue).toHaveBeenCalledTimes(1);
  });

  it("stages the send's record before dispatch and settles it when the dispatch ends", () => {
    const claimed = indexSource.indexOf("async function startClaimedTurn(");
    const staged = indexSource.indexOf("stagedPacket = persistTaskPacket(packet, { staged: true });", claimed);
    const dispatch = indexSource.indexOf("const started = await dispatchAdapterTurn(", claimed);
    const settle = indexSource.lastIndexOf("store.settleTaskPacket(threadId, stagedPacket);");
    expect(staged).toBeGreaterThan(claimed);
    expect(staged).toBeLessThan(dispatch);
    const send = indexSource.indexOf("return session ? providerEvents.send(live.adapter, input, session) : live.adapter.sendTurn(input);", dispatch);
    expect(send).toBeGreaterThan(dispatch);
    expect(settle).toBeGreaterThan(send);
    expect(indexSource.split("{ staged: true")).toHaveLength(2);
  });

  it("settles the staged record on every early return before the dispatch", () => {
    const staged = indexSource.indexOf("persistTaskPacket(packet, { staged: true });");
    const early = indexSource.slice(staged, indexSource.indexOf("const releaseStarting = takeStartingHold(turnKey);", staged));
    const exits = early.split("logSummaryWait();").slice(1);
    expect(exits).toHaveLength(6);
    for (const exit of exits) expect(exit.trimStart()).toMatch(/^store\.settleTaskPacket\(threadId\);/);
  });

  it("keeps a routine turn fired in a chat out of that chat's recovery and completion", () => {
    expect(indexSource).toContain("const routineTurn = Boolean(opts?.cardContinuation && opts?.automationSource);");
    expect(indexSource).toContain("const recovering = !afterRefusal && !routineTurn && isRecoveringPacket(priorTaskPacket);");
    expect(indexSource).toMatch(/if \(routineTurn && !routineOwnsTask\) routineTurnThreads\.add\(threadId\);\s+else routineTurnThreads\.delete\(threadId\);/);
    const completions = [...indexSource.matchAll(/persistTaskPacket\(recordTaskCompletion\(packet/g)];
    expect(completions).toHaveLength(3);
    for (const completion of completions) {
      expect(indexSource.slice(completion.index - 300, completion.index)).toContain("routineTurnThreads.has(");
    }
  });

  it("binds each turn seed to its dispatch so a stopped turn cannot drop or consume its replacement's", () => {
    expect(indexSource).toContain("turnSeeds.take(event.threadId, event.turnId)");
    expect(indexSource).toContain("turnSeeds.release(threadId, seed)");
    expect(indexSource).not.toContain("turnSeed.delete(threadId)");
  });

  it("stamps a recovery dismiss only when the posted version still matches", () => {
    const current = { updatedAt: 200, flushReason: "shutdown" };
    expect(shouldStampRecoveryDismiss(current, { updatedAt: 200, flushReason: "shutdown" })).toBe(true);
    expect(shouldStampRecoveryDismiss(current, {})).toBe(true);
    expect(shouldStampRecoveryDismiss(current, { updatedAt: 199, flushReason: "shutdown" })).toBe(false);
    expect(shouldStampRecoveryDismiss(current, { updatedAt: 200, flushReason: "stop" })).toBe(false);
    expect(botChatSource).toContain("shouldStampRecoveryDismiss");
  });

  it("refuses a version claim it cannot verify instead of ignoring the field", () => {
    const current = { updatedAt: 200, flushReason: "shutdown" };
    for (const updatedAt of ["200", null, true, [200]]) {
      expect(shouldStampRecoveryDismiss(current, { updatedAt })).toBe(false);
    }
    for (const flushReason of [200, null, true, ["shutdown"]]) {
      expect(shouldStampRecoveryDismiss(current, { flushReason })).toBe(false);
    }
  });

  it("reads the recovery packet after the request body, not before the await", () => {
    const route = botChatSource.slice(botChatSource.indexOf("taskRecovery: async ("));
    const handler = route.slice(0, route.indexOf("shouldStampRecoveryDismiss"));
    expect(handler.indexOf("await readBody(req)")).toBeLessThan(handler.indexOf("taskPacketForWrite"));
  });

  it("falls back to interruption time when the event carries no turn id", () => {
    expect(turnCompletionDisposition({
      liveTurnId: "turn-stop",
      interruptedTurnIds: new Set(["turn-stop"]),
      interruptedAt: 2,
      dispatchedAt: 1,
    })).toEqual({ superseded: false, interrupted: true });
    expect(turnCompletionDisposition({
      liveTurnId: "turn-resume",
      interruptedTurnIds: new Set(["turn-stop"]),
      interruptedAt: 2,
      dispatchedAt: 3,
    })).toEqual({ superseded: false, interrupted: false });
  });
});
