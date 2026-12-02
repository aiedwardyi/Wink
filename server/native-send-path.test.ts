import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { memberClosedAskNotes } from "./ask-user.ts";
import * as compaction from "./context-compaction.ts";
import { REPLAY_WINDOW_ERROR } from "./contracts.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./drivers/codex-catalog.ts";
import { composeUserTurnPrompt, inertMentions, turnReplaysTranscript, userTurnReactionKeys } from "./replies.ts";
import { Store, type Message } from "./store.ts";
import { createSummaryBuild, inlineDeadlineMs, inlineSummarizer, type SummaryBuild } from "./summary-build.ts";
import { summaryInstance } from "./summary-instance.ts";
import { asksNudge, isStatusTurn } from "./task-asks.ts";
import { isRecoveringPacket, lastUserInstruction } from "./task-recovery-flush.ts";
import * as turnContext from "./turn-context.ts";
import type { NativePrompt, ResumeSeed } from "./turn-context.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

// Execute the production send path without booting the server.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const section = (from: string, to: string) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < start) throw new Error(`Missing send path section: ${from}`);
  return source.slice(start, end);
};
const compile = (body: string) => new Function(`${ts.transpileModule(`async function run(scope) { with (scope) { ${body} } }`, {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
}).outputText}\nreturn run;`)() as (scope: object) => Promise<any>;
const body = section("  const holdNotes = hasPeerWatch(threadId)", "  ensureChatLatency({ sendId: latencySendId").replace(/^.*\n/, "");
const runSend = compile(`${body}\nreturn { prepared, summarySkipped, summaryWaitMs, prepareContext };`);
// On through the turn text and the final fit, to what a fresh turn or a rejected resume sends.
const turnText = section("  let transcript = prepared.transcript;", "\n  const persona = [");
const finalFit = section("        let resumeCursor = resume ?", "\n        logSummaryWait();\n        if (opts?.limitWaitId");
const runFit = compile(`${body}\n${turnText}\nreturn await (async () => {
  const readOnly = false, late = [], foldLate = () => {}, withLate = (base) => [base, ...late].join("\\n\\n"), seed = {};
  ${finalFit}
  return { prepared, text, resumeFallback };
})();`);
// A room member's handoff: every room turn replays Wink's context to a fresh session.
const roomTurn = source.slice(source.indexOf("async function runClaimedGroupMemberTurn("));
const runRoom = compile(`${roomTurn.slice(roomTurn.indexOf("  const catalogWindow = contextWindowFor"), roomTurn.indexOf("  // One turn per bot at a time"))}
return { roomContext, prepared };`);

const MODEL = "claude-opus-5-5";
const THREAD = "thread";
const message = (id: string, text: string, patch: Partial<Message> = {}): Message => ({ id, at: 1_000, role: "user", kind: "text", text, ...patch });
const turn = (id: string, text: string) => [message(`${id}-u`, text), message(`${id}-b`, "noted", { role: "bot" })];
const harbor = (tokens: number) => "the harbor lights came on early and the tide was calm.\n".repeat(Math.ceil((tokens * 3) / 55));
const fillers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => turn(`fill${from + index}`, harbor(63_000))).flat();
const SYSTEM = "System instructions for this chat. ".repeat(355);

// One early answer is the only record of a verification and of A1's close: three later completions displaced it from the task record.
const VERIFIED = "Verified all 41 ferry fixtures.";
const CLOSED = "The harbor map request is done.";
const PACKET = {
  v: 1, threadId: THREAD, botId: "bot", goal: "Preserve the release record", plan: [{ step: "Check the report", status: "active" }],
  completed: [VERIFIED, "Built the package", "Signed the package", "Uploaded the package"].map((note, at) => ({ note, at })),
  asks: [{ id: "A1", ask: "Prepare the harbor map.", status: "done", at: 1, changedAt: 4 }],
  evidence: [], artifacts: [], blockers: [], nextAction: "Check the report", updatedAt: 1, updatedBy: "harness", flushReason: "progress", turnsAtWrite: 0,
};
const release = (factsAt: number) => Array.from({ length: 6 }, (_, index) => [
  message(`r${index * 2}`, `Release question ${index}.`),
  message(`r${index * 2 + 1}`, [
    `Release answer ${index}.`,
    "Checked the release artifacts and their manifest. ".repeat(index === 0 ? 126 : index === 5 ? 26 : 76),
    index === factsAt ? `${VERIFIED} ${CLOSED}` : "",
  ].join(" ").trim(), { role: "bot" }),
]).flat();
const staleRelease = () => {
  const rows = release(1);
  rows.splice(2, 0, { id: "saved", at: 1_000, role: "bot", kind: "compaction", compaction: {
    v: 1, summary: "A1 open: Prepare the harbor map.", coveredThroughId: "r1", firstKeptId: null, contextWindow: 16_384, estimatedTokensBefore: 2_200, sourceMessageCount: 2,
  } });
  return rows;
};
const verifyRelease = (repeats: number) => `Verify the release.\n${"Compare this release with the signed manifest and report every mismatch. ".repeat(repeats).trim()}`;
const helperDown = (h: Harness) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h.generateText.mockRejectedValue(new Error("summary provider unavailable"));
  return h;
};
const noSession = (h: Harness) => { h.task.resumeCursors = {}; h.task.resumeSeed = undefined; };

const builds: SummaryBuild[] = [];
const quiet = () => vi.advanceTimersByTimeAsync(2_000);

function setup({ messages, nativePrompt, driverKind = "claudeAgent", model = MODEL, catalog = 1_000_000, env = {}, reported, packet }: {
  messages: Message[];
  nativePrompt?: NativePrompt;
  driverKind?: string;
  model?: string;
  catalog?: number;
  env?: Record<string, string>;
  reported?: number;
  packet?: object;
}) {
  const rows = [...messages];
  const appended: Message[] = [];
  const generateText = vi.fn(async (_prompt: string): Promise<string> => "SUMMARY\nthe harbor decisions");
  const store = {
    taskByThread: () => task as never,
    activePath: () => [...rows],
    activeLeaf: () => rows.at(-1)?.id ?? null,
    messagesFor: () => rows,
    appendMessage: (_threadId: string, row: Omit<Message, "id" | "at">) => {
      const saved = { ...row, id: `m${rows.length}`, at: 1_000 };
      rows.push(saved);
      return saved;
    },
    appendCompaction: (_threadId: string, value: ContextCompactionV1) => {
      const saved: Message = { id: `summary-${appended.length}`, at: 1_000, role: "bot", kind: "compaction", compaction: value };
      rows.push(saved);
      appended.push(saved);
      return saved;
    },
    otherChatAsks: () => [],
    clearResumeCursors: vi.fn(),
    markProviderSessionBound: vi.fn(),
  };
  const task: { nativePrompt?: NativePrompt; resumeCursors: Record<string, unknown>; resumeSeed?: ResumeSeed; lastInstanceId: string; lastModel: string } = {
    nativePrompt,
    resumeCursors: { claude: "s1" },
    resumeSeed: { instanceId: "claude", cursor: "s1", compactionId: null },
    lastInstanceId: "claude",
    lastModel: model,
  };
  const instance = {
    driverKind,
    models: { options: [{ id: model, contextWindow: catalog }] },
    generateText,
    textModel: "claude-haiku-5-5",
    textTimeoutMs: 90_000,
    reportedContextWindow: () => reported,
    adapter: { capabilities: { sessionModelSwitch: "in-session", resumeCursor: true }, hasBackgroundWork: () => false },
  };
  const build = createSummaryBuild({
    store,
    sendInputs: async () => {
      const contextWindow = compaction.contextWindowFor(instance.models as never, model, turnContext.reportedWindow(task, model));
      return {
        instance: instance as never,
        contextWindow,
        taskRecordText: "Goal: hold the line",
        nativeAt: compaction.nativeCompactAt(driverKind, model, contextWindow, env),
        cursor: task.resumeCursors.claude,
      };
    },
    busy: () => false,
    userName: () => "User",
  });
  builds.push(build);
  const bot = { id: "bot", threadId: THREAD, rewound: false };
  const send = async (text = "next request", run = runSend) => {
    const userMessage = store.appendMessage(THREAD, { role: "user", kind: "text", text });
    const skipTranscript = new Set([userMessage.id]);
    const result = await run({
      ...compaction, ...turnContext, composeUserTurnPrompt, inlineDeadlineMs, inlineSummarizer, summaryInstance, asksNudge, isStatusTurn, goalsOf: () => [],
      tracePart: (_source: string, text: string) => text, installedPlaybookInstructions: () => "",
      decodeCodexSelection, OFFICIAL_CODEX_PROVIDER, heldQuestions: new Map(),
      store, task, instance, model, instanceId: "claude", threadId: THREAD, bot, summaryBuild: build,
      cfg: {}, accounts: { snapshot: [] }, process: { env: {} }, instanceConfigs: () => ({ claude: { environment: env } }),
      text, userMessage, skipTranscript, opts: {}, holdNotes: undefined, routineTurn: false, recovering: false, priorTaskPacket: undefined, commsDepth: 0,
      latencySendId: "send", memoryLookup: { ready: () => undefined }, taskPacketForWrite: () => packet, closeMergedAsks: () => ({ ids: [], shown: (record: unknown) => record, notes: () => [] }), persistTaskPacket: (record: unknown) => record, stampTaskResumePacket: (record: unknown) => record,
      unsettledRequest: () => "", lastUserInstruction: () => undefined, taskRows: (rows: Message[]) => rows, decodeInjectId: () => null, logSummaryCall: () => {}, startedTurn: () => ({}),
      // the turn text and its final fit
      turnReplaysTranscript, userTurnReactionKeys, inertMentions, REPLAY_WINDOW_ERROR, system: SYSTEM, live: instance,
      currentTurnEpoch: () => 1, epoch: 1, isSendCancelled: () => false, foldPeerQueuedSends: () => [], claimMark: 0, guestSessions: { ownerTurn: () => {} },
      threadSyncV2: null, accountNotices: { forTurn: () => ({ text: null }) }, mailForTurn: () => [], freshSessionMemory: () => "", notOwnerChats: () => new Set(), turnStartedByUser: () => false,
      quickAnswersSinceLastUserTurn: () => [], roomEchoesSinceLastUserTurn: () => [], callLinesSinceLastUserTurn: () => [], stoppedRepliesSinceLastUserTurn: () => [], closedAskNotes: () => [],
    });
    return { ...result, skipTranscript };
  };
  const fit = (text: string) => send(text, runFit);
  return { rows, appended, generateText, store, task, bot, build, send, fit };
}
type Harness = ReturnType<typeof setup>;

// CMP: Wink's row lands at fill12, Claude compacts during fill14, then the settle prompt.
async function afterClaudeCompacted() {
  const window = { model: MODEL, tokens: 1_000_000 };
  const h = setup({ messages: [...turn("plant", "remember the code word"), ...fillers(1, 12)], nativePrompt: { cursor: "s1", first: 11_254, last: 832_054, growth: 68_400, window } });
  h.build.onSettled("bot", THREAD);
  await quiet();
  await h.build.idle();
  expect(h.appended).toHaveLength(1);
  h.rows.push(...fillers(13, 15));
  h.task.nativePrompt = { cursor: "s1", first: 11_254, last: 118_622, growth: 68_400, window };
  h.generateText.mockClear();
  return h;
}

// C10n: a 100k override, and the next turn would pass Wink's point.
const nearPoint = () => setup({
  messages: [...turn("plant", "remember"), ...turn("fill", harbor(22_800))],
  env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
  nativePrompt: { cursor: "s1", first: 33_741, last: 58_114, growth: 24_373, window: { model: MODEL, tokens: 100_000 } },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  for (const build of builds.splice(0)) build.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("native send path", () => {
  it("matches the base summary and replay prompt for a settled fixture chat", async () => {
    vi.setSystemTime(new Date("2026-11-19T12:00:00Z"));
    const h = setup({ messages: [
      ...turn("memory", "Remember that the blue crate stays at the harbor."),
      ...Array.from({ length: 69 }, (_, index) => turn(`t${index}`, `request ${index}`)).flat(),
    ] });
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    const { prepared } = await h.send();
    expect(h.generateText).toHaveBeenCalledOnce();
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    const prompt = composeUserTurnPrompt("next request", { messages: h.store.activePath(), userName: "User", replayedTranscript: prepared.transcript });
    const output = { summaryPrompt: h.generateText.mock.calls[0]![0], summary: h.appended[0]!.compaction, transcript: prepared.transcript, prompt };
    expect(createHash("sha256").update(JSON.stringify(output)).digest("hex")).toMatchInlineSnapshot(`"a8f021bb10dfcd158e80ba8a49840dd851d1d4317f8ea2efd120511a50fb1efa"`);
  });

  it.each([false, true])("shares a projection per send revision (mid-send edit: %s)", async (edit) => {
    const h = setup({ messages: [] });
    const store = new Store(() => ({ instanceId: "claude", model: MODEL }));
    const threadId = edit ? "mid-send-edit" : "steady-send";
    const previous = store.appendMessage(threadId, { role: "bot", kind: "text", text: "previous reply" });
    vi.spyOn(h.store, "appendMessage").mockImplementation((_id, row) => store.appendMessage(threadId, row));
    vi.spyOn(h.store, "messagesFor").mockImplementation(() => store.messagesFor(threadId));
    const paths = vi.spyOn(h.store, "activePath").mockImplementation(() => store.activePath(threadId));
    let settle!: (waitedMs: number) => void;
    vi.spyOn(h.build, "settle").mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));

    const sending = h.send();
    if (edit) store.patchMessage(threadId, previous.id, { text: "updated reply" });
    settle(0);
    const { prepared } = await sending;

    expect(prepared.transcript.map((row: Message) => row.text)).toEqual([edit ? "updated reply" : "previous reply"]);
    expect(paths.mock.results).toHaveLength(2);
    const [before, after] = paths.mock.results.map(({ value }) => value);
    expect(before[0]).toBe(previous);
    if (edit) expect(after).not.toBe(before);
    else expect(after).toBe(before);
    expect(store.activePath(threadId)).toBe(after);
  });

  it("does not summarize or wait on the first send after Claude compacted", async () => {
    const h = await afterClaudeCompacted();
    expect(compaction.planCompaction({ messages: h.store.activePath(), contextWindow: 1_000_000, nativeAt: 967_000 })).toMatchObject({ needed: true, budgetTokens: 870_300 });
    const { prepared, summaryWaitMs } = await h.send();
    expect(prepared).toMatchObject({ status: "ready", compacted: true, compactionId: "summary-0" });
    expect(prepared.compaction).toBeUndefined();
    expect(summaryWaitMs).toBe(0);
    expect(h.generateText).not.toHaveBeenCalled();
    expect(h.appended).toHaveLength(1);
  });

  it("builds a summary covering the history a rejected resume cannot replay", async () => {
    const h = await afterClaudeCompacted();
    const { prepared, prepareContext } = await h.send();
    const fallbackBudget = 100_000;
    expect(compaction.estimateContextTokens(prepared.transcript)).toBeGreaterThan(fallbackBudget);
    const fallback = await prepareContext(h.store.activePath(), 0, undefined, undefined,
      (history: Array<{ text: string }>) => compaction.estimateContextTokens(history) <= fallbackBudget);
    expect(fallback.compaction).toMatchObject({ coveredThroughId: "fill14-b", firstKeptId: "fill15-u" });
    expect(compaction.estimateContextTokens(fallback.transcript)).toBeLessThanOrEqual(fallbackBudget);
    expect(fallback.transcript[0].text).toContain("the harbor decisions");
    expect(fallback.transcript.at(-2).text).toContain("the harbor lights");
    expect(fallback.transcript.at(-1).text).toBe("noted");
  });

  it("goes back to the estimate when a late recycle drops the session", async () => {
    const h = await afterClaudeCompacted();
    const { prepareContext } = await h.send();
    const late = await prepareContext(h.store.activePath(), 0);
    expect(late.compaction).toBeDefined();
    expect(h.generateText).toHaveBeenCalled();
  });

  it("still lets a near session's build land while the send skips it", async () => {
    const h = nearPoint();
    let finish!: (text: string) => void;
    h.generateText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    h.build.onSettled("bot", THREAD);
    await quiet();
    await vi.waitFor(() => expect(h.generateText).toHaveBeenCalledOnce());
    const { prepared, summarySkipped, summaryWaitMs } = await h.send();
    expect(summarySkipped).toBe(true);
    expect(summaryWaitMs).toBe(0);
    expect(prepared.compaction).toBeUndefined();
    expect(h.generateText).toHaveBeenCalledOnce();
    finish("SUMMARY\nk10a");
    await h.build.idle();
    expect(h.appended).toHaveLength(1);
  });

  it("waits for the running build when the send cannot resume, so one call covers the history", async () => {
    const h = setup({
      messages: Array.from({ length: 70 }, (_, index) => turn(`t${index}`, `request ${index}`)).flat(),
      nativePrompt: { cursor: "s1", first: 11_254, last: 118_622, growth: 68_400, window: { model: MODEL, tokens: 1_000_000 } },
    });
    let finish!: (text: string) => void;
    h.generateText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    h.build.onSettled("bot", THREAD);
    await quiet();
    await vi.waitFor(() => expect(h.generateText).toHaveBeenCalledOnce());
    h.task.resumeSeed = undefined;
    const sending = h.send();
    await Promise.resolve();
    finish("SUMMARY\nthe harbor decisions");
    const { prepared, summarySkipped } = await sending;
    expect(summarySkipped).toBe(false);
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    expect(prepared.compaction).toBeUndefined();
    expect(h.generateText).toHaveBeenCalledOnce();
    expect(h.appended).toHaveLength(1);
  });

  it("keeps the running build when the real size clears a send that cannot resume", async () => {
    const window = { model: MODEL, tokens: 1_000_000 };
    const h = setup({ messages: fillers(1, 14), nativePrompt: { cursor: "s1", first: 11_254, last: 900_000, growth: 68_400, window } });
    let finish!: (text: string) => void;
    h.generateText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    h.build.onSettled("bot", THREAD);
    await quiet();
    await vi.waitFor(() => expect(h.generateText).toHaveBeenCalledOnce());
    h.task.nativePrompt = { cursor: "s1", first: 11_254, last: 118_622, growth: -781_378, window };
    h.task.resumeSeed = undefined;
    const sending = h.send();
    await Promise.resolve();
    finish("SUMMARY\nthe harbor decisions");
    const { prepared } = await sending;
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    expect(prepared.compaction).toBeUndefined();
    expect(h.appended).toHaveLength(1);
  });

  it("summarizes first on a near session with no build under way", async () => {
    const h = nearPoint();
    const { prepared, summarySkipped } = await h.send();
    expect(summarySkipped).toBe(false);
    expect(h.generateText).toHaveBeenCalled();
    expect(prepared.compaction).toMatchObject({ coveredThroughId: "plant-b" });
    expect(h.appended).toHaveLength(1);
  });

  it("counts a landed build as the cycle's one summary, through Claude's boundary", async () => {
    const h = nearPoint();
    h.build.onSettled("bot", THREAD);
    await quiet();
    await h.build.idle();
    expect(h.appended).toHaveLength(1);
    h.generateText.mockClear();
    expect((await h.send()).prepared.compaction).toBeUndefined();
    h.task.nativePrompt = { ...h.task.nativePrompt!, last: 12_000, growth: -46_114 };
    expect((await h.send()).prepared.compaction).toBeUndefined();
    expect(h.generateText).not.toHaveBeenCalled();
    expect(h.appended).toHaveLength(1);
  });

  it("counts an inline summary as the cycle's one summary", async () => {
    const h = nearPoint();
    await h.send();
    expect(h.appended).toHaveLength(1);
    h.rows.push(message("reply", "noted", { role: "bot" }));
    h.generateText.mockClear();
    h.build.onSettled("bot", THREAD);
    await quiet();
    await h.build.idle();
    expect((await h.send()).prepared.compaction).toBeUndefined();
    expect(h.generateText).not.toHaveBeenCalled();
    expect(h.appended).toHaveLength(1);
  });

  it("still builds over the turn cap", async () => {
    const h = setup({
      messages: Array.from({ length: 70 }, (_, index) => turn(`t${index}`, `request ${index}`)).flat(),
      nativePrompt: { cursor: "s1", first: 11_254, last: 118_622, growth: 68_400, window: { model: MODEL, tokens: 1_000_000 } },
    });
    const { prepared, summarySkipped } = await h.send();
    expect(summarySkipped).toBe(false);
    expect(prepared.compaction).toBeDefined();
  });

  describe.each<[string, (h: Harness) => void]>([
    ["the session moved on", (h) => { h.task.resumeCursors.claude = "s2"; h.task.resumeSeed = { instanceId: "claude", cursor: "s2", compactionId: null }; }],
    ["no size was reported", (h) => { h.task.nativePrompt = undefined; }],
    ["there is no session", (h) => { h.task.resumeCursors = {}; h.task.resumeSeed = undefined; }],
    ["the branch was rewound", (h) => { h.bot.rewound = true; }],
    ["the session was never seeded", (h) => { h.task.resumeSeed = undefined; }],
    ["the model changed", (h) => { h.task.lastModel = "claude-sonnet-5-5"; }],
  ])("when %s", (_name, change) => {
    const window = { model: MODEL, tokens: 1_000_000 };

    it("summarizes an estimate over budget, however small the real size", async () => {
      const h = setup({ messages: fillers(1, 14), nativePrompt: { cursor: "s1", first: 11_254, last: 118_622, growth: 68_400, window } });
      change(h);
      const { prepared, summarySkipped } = await h.send();
      expect(summarySkipped).toBe(false);
      expect(prepared.status).toBe("ready");
      expect(prepared.compaction.summary).toContain("the harbor decisions");
      expect(compaction.estimateContextTokens(prepared.transcript)).toBeLessThanOrEqual(870_300);
      expect(prepared.transcript.at(-2).text).toContain("the harbor lights");
      expect(prepared.transcript.at(-1).text).toBe("noted");
    });

    it("leaves an estimate under budget alone, however near the real size", async () => {
      const h = setup({ messages: turn("small", "hello"), nativePrompt: { cursor: "s1", first: 11_254, last: 900_000, growth: 68_400, window } });
      change(h);
      const { prepared } = await h.send();
      expect(prepared).toMatchObject({ status: "ready", compacted: false });
      expect(prepared.compaction).toBeUndefined();
      expect(h.generateText).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ["codex", "gpt-5.5"],
    ["claudeAgent", "claude-sonnet-5-5"],
  ])("with no native point on %s %s", (driverKind, model) => {
    const window = { model, tokens: 200_000 };
    const engine = { driverKind, model, catalog: 200_000 };

    it("summarizes an estimate over budget", async () => {
      const h = setup({ ...engine, messages: Array.from({ length: 12 }, (_, index) => turn(`t${index}`, harbor(20_000))).flat(), nativePrompt: { cursor: "s1", first: 1_000, last: 2_000, growth: 1_000, window } });
      const { prepared, summarySkipped } = await h.send();
      expect(summarySkipped).toBe(false);
      expect(prepared.compaction).toBeDefined();
      expect(h.generateText).toHaveBeenCalled();
    });

    it("leaves an estimate under budget alone", async () => {
      const h = setup({ ...engine, messages: turn("small", "hello"), nativePrompt: { cursor: "s1", first: 1_000, last: 190_000, growth: 1_000, window } });
      const { prepared, summarySkipped } = await h.send();
      expect(summarySkipped).toBe(false);
      expect(prepared).toMatchObject({ status: "ready", compacted: false });
      expect(h.generateText).not.toHaveBeenCalled();
    });
  });
});

describe("a send whose summary helper fails", () => {
  const tokens = (text: string) => compaction.estimateContextTokens([{ text }]);
  type Sent = { text: string; resumeFallback?: { text: string } | null };
  const migration = () => Array.from({ length: 40 }, (_, index) => [
    message(`u${index}`, `step ${index}: keep going on the migration`),
    message(`b${index}`, `Done with step ${index}. ${index === 0 ? `${VERIFIED} ${CLOSED} ` : ""}${"Changed the schema, backfilled the rows and checked the counts. ".repeat(500)}`, { role: "bot" }),
  ]).flat();
  const outcomes = () => Array.from({ length: 20 }, (_, index) => [
    message(`u${index}`, `request ${index}`),
    message(`b${index}`, `outcome ${index} ${index === 0 ? `${VERIFIED} ${CLOSED} ` : ""}${"Checked the release artifacts and their manifest. ".repeat(165)}`, { role: "bot" }),
  ]).flat();

  it.each<[string, (h: Harness) => void, (sent: Sent) => string]>([
    ["cold", noSession, (sent) => sent.text],
    ["rejected resume", () => {}, (sent) => sent.resumeFallback!.text],
  ])("sends a 16k %s turn's 15,848-token base input whole", async (_name, session, input) => {
    expect(turnContext.taskRecordBlock(PACKET as never)).not.toContain(VERIFIED);
    const chat = () => {
      const h = helperDown(setup({ messages: release(0), catalog: 16_384, packet: PACKET }));
      session(h);
      return h;
    };
    // a short request fits with no summary on any revision, which sizes the real one
    const short = chat();
    const sized = 15_848 - tokens(SYSTEM) - tokens(input(await short.fit("Verify the release.")));
    expect(short.generateText).not.toHaveBeenCalled();
    const h = chat();
    const sent = input(await h.fit(`Verify the release.\n${"x".repeat(sized * 3 - 1)}`));
    expect(sent).toContain(VERIFIED);
    expect(sent).toContain(CLOSED);
    expect(sent).toContain("Release question 5.");
    expect(sent).toContain("Release answer 5.");
    expect(h.appended).toEqual([]);
    expect(tokens(SYSTEM) + tokens(sent)).toBe(15_848);
  });

  it("replays a 1M engine switch whole", async () => {
    const h = helperDown(setup({ messages: migration(), packet: PACKET }));
    noSession(h);
    h.task.lastInstanceId = "codex";
    const { text } = await h.fit("Continue with this release.");
    expect(text).toContain(VERIFIED);
    expect(text).toContain(CLOSED);
    expect(text).toContain("step 39: keep going on the migration");
    expect(text).toContain("Done with step 39.");
    expect(h.appended).toEqual([]);
    expect(h.generateText).toHaveBeenCalledOnce();
  });

  it("reports a 32k Codex turn whose rows cannot fit, and saves no stand-in", async () => {
    const h = helperDown(setup({ driverKind: "codex", model: "gpt-5.5", catalog: 200_000, reported: 32_000, messages: outcomes(), packet: PACKET }));
    noSession(h);
    await expect(h.fit("Continue with this release.")).rejects.toThrow(REPLAY_WINDOW_ERROR);
    expect(h.appended).toEqual([]);
  });

  it("reports a cold turn rather than send a stale summary without the closure after it", async () => {
    const rows = staleRelease();
    expect(compaction.applicableCompaction(rows)).toMatchObject({ messageId: "saved" });
    const h = helperDown(setup({ messages: rows, catalog: 16_384, packet: PACKET }));
    noSession(h);
    await expect(h.fit(verifyRelease(432))).rejects.toThrow(REPLAY_WINDOW_ERROR);
    expect(h.appended).toEqual([]);
  });

  it("drops a rejected resume's fallback rather than a stale summary without the closure after it", async () => {
    const h = helperDown(setup({ messages: staleRelease(), catalog: 16_384, packet: PACKET }));
    h.task.resumeSeed = { instanceId: "claude", cursor: "s1", compactionId: "saved" };
    const { text, resumeFallback } = await h.fit(verifyRelease(432));
    expect(resumeFallback?.text ?? "").not.toContain("A1 open");
    expect(resumeFallback).toBeNull();
    expect(text).not.toContain("A1 open");
    expect(h.appended).toEqual([]);
  });
});

describe("a room handoff", () => {
  const batches = (facts = "") => Array.from({ length: 20 }, (_, index) => [
    message(`u${index}`, `Check batch ${index}`),
    message(`b${index}`, `Finished batch ${index}. ${index === 0 ? facts : ""}${"Reviewed this release manifest. ".repeat(600)}`, { role: "bot" }),
  ]).flat();
  const helperDown = async () => {
    throw new Error("summary provider unavailable");
  };
  const handoff = async (rows: Message[], record: object, { catalog, reported, generateText }: { catalog?: number; reported?: number; generateText: (prompt: string) => Promise<string> }) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const appended: ContextCompactionV1[] = [];
    const errors: string[] = [];
    const result = await runRoom({
      ...compaction, ...turnContext, asksNudge, isStatusTurn, inertMentions, REPLAY_WINDOW_ERROR, isRecoveringPacket, lastUserInstruction, memberClosedAskNotes,
      instance: { driverKind: "codex", models: { options: [{ id: "gpt-5.5", contextWindow: catalog }] }, reportedContextWindow: () => reported, generateText, textModel: "gpt-5.4-mini", textTimeoutMs: 90_000 },
      selection: { instanceId: "codex", model: "gpt-5.5" }, bot: { id: "bot", name: "Bot", color: "" }, threadId: "room",
      store: {
        taskByThread: () => undefined, activePath: () => rows, messagesFor: () => rows,
        appendCompaction: (_threadId: string, value: ContextCompactionV1) => { appended.push(value); },
        appendMessage: (_threadId: string, row: { tool: { name: string } }) => { errors.push(row.tool.name); },
      },
      cfg: {}, accounts: { snapshot: [] }, instanceConfigs: () => ({}), group: { name: "Release", bulletin: "" }, userName: "User", typed: true,
      taskRecord: record, taskRecordToFlush: record, closes: { notes: () => [] }, persistTaskPacket: (packet: unknown) => packet, stampTaskResumePacket: (packet: unknown) => packet,
      roomTurnMessages: async (_roomId: unknown, messages: Message[]) => messages, excludeIds: undefined, logSummaryCall: () => {}, decodeInjectId: () => null, mailForTurn: () => [], onDispatchError: () => {},
    });
    return { ...result, appended, errors };
  };

  it("carries the task record when every row fits uncompacted", async () => {
    const record = { ...PACKET, goal: "Restore the lighthouse release", plan: [{ step: "Publish the signed audit", status: "active" }], completed: [{ note: VERIFIED, at: 1 }] };
    const { roomContext, prepared } = await handoff(batches(), record, { reported: 475_000, generateText: async () => "SUMMARY\nReviewed release manifests." });
    expect(prepared).toMatchObject({ status: "ready", compacted: false });
    expect(prepared.transcript).toHaveLength(40);
    expect(roomContext).toContain("Restore the lighthouse release");
    expect(roomContext).toContain("Publish the signed audit");
    expect(roomContext).toContain(VERIFIED);
    expect(roomContext).toContain("Finished batch 19.");
  });

  it("carries the task record once a bot has answered the request, not with the request alone", async () => {
    const record = { ...PACKET, completed: [{ note: VERIFIED, at: 1 }] };
    const asked = [message("u0", "Check the report")];
    const options = { reported: 475_000, generateText: async () => "SUMMARY\nChecked the report." };
    expect((await handoff(asked, record, options)).roomContext).not.toContain(VERIFIED);
    const answered = [...asked, message("b0", "Checked it. @Pixel, please confirm.", { role: "bot" })];
    expect((await handoff(answered, record, options)).roomContext).toContain(VERIFIED);
  });

  it("keeps every row when the summary helper fails and they fit the window", async () => {
    const { roomContext, appended } = await handoff(batches(`${VERIFIED} ${CLOSED} `), PACKET, { catalog: 200_000, generateText: helperDown });
    expect(roomContext).toContain(VERIFIED);
    expect(roomContext).toContain(CLOSED);
    expect(roomContext).toContain("Finished batch 19.");
    expect(appended).toEqual([]);
  });

  it("reports a room whose rows cannot fit when the summary helper fails", async () => {
    const { appended, errors } = await handoff(batches(`${VERIFIED} ${CLOSED} `), PACKET, { reported: 32_000, generateText: helperDown });
    expect(appended).toEqual([]);
    expect(errors).toEqual([expect.stringContaining(REPLAY_WINDOW_ERROR)]);
  });
});
