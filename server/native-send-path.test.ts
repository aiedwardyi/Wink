import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as compaction from "./context-compaction.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./drivers/codex-catalog.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { Store, type Message } from "./store.ts";
import { createSummaryBuild, inlineDeadlineMs, inlineSummarizer, type SummaryBuild } from "./summary-build.ts";
import { summaryInstance } from "./summary-instance.ts";
import { asksNudge, isStatusTurn } from "./task-asks.ts";
import { isRecoveringPacket } from "./task-recovery-flush.ts";
import type { TaskResumePacket } from "./task-state.ts";
import { recordTaskCompletion, recordTaskInstruction, seedTaskResumePacket } from "./task-state-fold.ts";
import * as turnContext from "./turn-context.ts";
import type { NativePrompt, ResumeSeed } from "./turn-context.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

// Execute the production send path without booting the server.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const sendPath = (from: string) => {
  const start = source.indexOf(from);
  const body = source.slice(start, source.indexOf("  ensureChatLatency({ sendId: latencySendId", start));
  const javascript = ts.transpileModule(`async function run(scope) { with (scope) { ${body}\nreturn { prepared, summarySkipped, summaryWaitMs, prepareContext }; } }`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
  }).outputText;
  return new Function(`${javascript}\nreturn run;`)() as (scope: object) => Promise<any>;
};
const runSend = sendPath("  const modelContextWindow =");
// from the send's own task record write, so the record changes as in the app
const runRecordedSend = sendPath("  const priorTaskPacket = taskPacketForWrite(threadId);");

const aheadOff = vi.hoisted(() => ({ on: false }));
vi.mock("./summary-ahead.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./summary-ahead.ts")>();
  return {
    ...actual,
    createSummaryAhead: (...args: Parameters<typeof actual.createSummaryAhead>) => {
      const ahead = actual.createSummaryAhead(...args);
      return aheadOff.on ? { ...ahead, settled: () => {} } : ahead;
    },
  };
});

const MODEL = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const THREAD = "thread";
const message = (id: string, text: string, patch: Partial<Message> = {}): Message => ({ id, at: 1_000, role: "user", kind: "text", text, ...patch });
const turn = (id: string, text: string) => [message(`${id}-u`, text), message(`${id}-b`, "noted", { role: "bot" })];
const harbor = (tokens: number) => "the harbor lights came on early and the tide was calm.\n".repeat(Math.ceil((tokens * 3) / 55));
const fillers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => turn(`fill${from + index}`, harbor(63_000))).flat();

const builds: SummaryBuild[] = [];
const quiet = () => vi.advanceTimersByTimeAsync(2_000);

function setup({ messages, nativePrompt, driverKind = "claudeAgent", model = MODEL, catalog = 1_000_000, env = {} }: {
  messages: Message[];
  nativePrompt?: NativePrompt;
  driverKind?: string;
  model?: string;
  catalog?: number;
  env?: Record<string, string>;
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
        model: `claude/${model}`,
        plan: "",
      };
    },
    busy: () => false,
    userName: () => "User",
  });
  builds.push(build);
  const bot = { id: "bot", threadId: THREAD, rewound: false };
  const send = async () => {
    const userMessage = store.appendMessage(THREAD, { role: "user", kind: "text", text: "next request" });
    const skipTranscript = new Set([userMessage.id]);
    const result = await runSend({
      ...compaction, ...turnContext, composeUserTurnPrompt, inlineDeadlineMs, inlineSummarizer, summaryInstance, asksNudge, isStatusTurn, goalsOf: () => [],
      decodeCodexSelection, OFFICIAL_CODEX_PROVIDER, heldQuestions: new Map(),
      store, task, instance, model, instanceId: "claude", threadId: THREAD, bot, summaryBuild: build,
      cfg: {}, accounts: { snapshot: [] }, process: { env: {} }, instanceConfigs: () => ({ claude: { environment: env } }),
      text: "next request", userMessage, skipTranscript, opts: {}, holdNotes: undefined, routineTurn: false, recovering: false, priorTaskPacket: undefined, commsDepth: 0,
      latencySendId: "send", memoryLookup: { ready: () => undefined }, taskPacketForWrite: () => undefined, closeMergedAsks: () => ({ ids: [], shown: (record: unknown) => record, notes: () => [] }), persistTaskPacket: () => undefined, stampTaskResumePacket: () => undefined,
      unsettledRequest: () => "", lastUserInstruction: () => undefined, taskRows: (rows: Message[]) => rows, decodeInjectId: () => null, logSummaryCall: () => {}, startedTurn: () => ({}),
    });
    return { ...result, skipTranscript };
  };
  return { rows, appended, generateText, store, task, bot, build, send };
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

  it("keeps what a rejected resume would replay inside the budget", async () => {
    const h = await afterClaudeCompacted();
    const { prepared } = await h.send();
    expect(compaction.estimateContextTokens(prepared.transcript)).toBeLessThanOrEqual(870_300);
    expect(prepared.transcript[0].text).toContain("the harbor decisions");
    expect(prepared.transcript.at(-2).text).toContain("the harbor lights");
    expect(prepared.transcript.at(-1).text).toBe("noted");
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

// A native Claude 1M chat whose fat session recycles every send, 36.6 s summary calls (home median).
// `plans`: the bot's own goal and plan writes by turn. `last`: what changes just before the last send.
async function recordedWalk({ ahead, paceMs, turns = 62, plans = { 1: "NORTH-DOCK" }, last, seeded, editAt }: { ahead: boolean; paceMs: number; turns?: number; plans?: Record<number, string>; last?: "model" | "branch" | "roundtrip"; seeded?: boolean; editAt?: number }) {
  aheadOff.on = !ahead;
  const rows: Message[] = [];
  const appended: Message[] = [];
  const prompts: string[] = [];
  const used: unknown[] = [];
  const unused: unknown[] = [];
  let packet: TaskResumePacket | null = null;
  let busy = false;
  // writes the plan it was given, so a stale record shows in the row; the digest names the exact request
  const generateText = vi.fn((prompt: string, opts?: { signal?: AbortSignal }) => {
    prompts.push(prompt);
    const plan = /<task_record>[\s\S]*?^(Plan: .*)$/m.exec(prompt)?.[1] ?? "Plan: none";
    const tag = `prompt-${createHash("sha256").update(prompt).digest("hex").slice(0, 12)}`;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => resolve(`SUMMARY\n${plan}\n${tag}`), 36_600);
      opts?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); });
    });
  });
  vi.mocked(console.info).mockImplementation((line: unknown) => {
    const text = String(line);
    if (text.startsWith("[summary-ahead] used ")) used.push(JSON.parse(text.slice("[summary-ahead] used ".length)));
    if (text.startsWith("[summary-ahead] unused ")) unused.push(JSON.parse(text.slice("[summary-ahead] unused ".length)).reason);
  });
  const store = {
    loaded: () => true,
    taskByThread: () => task as never,
    activePath: () => [...rows],
    activeLeaf: () => rows.at(-1)?.id ?? null,
    messagesFor: () => rows,
    appendMessage: (_threadId: string, row: Omit<Message, "id" | "at">) => {
      const saved = { ...row, id: `m${rows.length}`, at: Date.now() };
      rows.push(saved);
      return saved;
    },
    appendCompaction: (_threadId: string, value: ContextCompactionV1) => {
      const saved: Message = { id: `summary-${appended.length}`, at: Date.now(), role: "bot", kind: "compaction", compaction: value };
      rows.push(saved);
      appended.push(saved);
      return saved;
    },
  };
  const window = { model: MODEL, tokens: 1_000_000 };
  const task = {
    nativePrompt: { cursor: "s1", first: 11_254, last: 400_000, growth: 4_000, window } as NativePrompt,
    resumeCursors: { claude: "s1" } as Record<string, unknown>,
    resumeSeed: { instanceId: "claude", cursor: "s1", compactionId: null } as ResumeSeed,
    lastInstanceId: "claude",
    lastModel: MODEL,
    usage: { turns: 0 },
  };
  const instance = {
    driverKind: "claudeAgent",
    models: { options: [{ id: MODEL, contextWindow: 1_000_000 }, { id: SONNET, contextWindow: 1_000_000 }] },
    generateText,
    textModel: "claude-haiku-5-5",
    textTimeoutMs: 90_000,
    adapter: { capabilities: { sessionModelSwitch: "in-session", resumeCursor: true }, hasBackgroundWork: () => false },
  };
  const build = createSummaryBuild({
    store,
    // index.ts sendInputs
    sendInputs: async () => {
      const contextWindow = compaction.contextWindowFor(instance.models as never, MODEL, turnContext.reportedWindow(task, MODEL));
      return {
        instance: instance as never,
        contextWindow,
        taskRecordText: (packet ? turnContext.taskRecordBlock(packet, Math.max(512, Math.floor(contextWindow * 0.15) * 3)) : "") || "No durable task record is available.",
        nativeAt: compaction.nativeCompactAt("claudeAgent", MODEL, contextWindow, {}),
        cursor: task.resumeCursors.claude,
        model: `claude/${MODEL}`,
        plan: turnContext.taskPlanKey(packet),
      };
    },
    busy: () => busy,
    userName: () => "User",
  });
  builds.push(build);
  const bot = { id: "bot", threadId: THREAD, rewound: false };
  const sends: Array<{ sendMs: number; summaryWaitMs: number; compactionId: string | null }> = [];
  let model = MODEL;
  for (let index = 1; index <= turns; index++) {
    await vi.advanceTimersByTimeAsync(paceMs);
    if (index === turns && last === "model") model = SONNET;
    if (index === turns && last === "branch") {
      // the switch route: another branch forked after turn 49's reply, written earlier
      const fork = rows.findIndex((row) => row.text === "logged line 49") + 1;
      rows.splice(fork, rows.length - fork, ...Array.from({ length: turns - 50 }, (_, at) => [
        message(`branch-${at + 50}-u`, `request ${at + 50}: keep the harbor log line ${at + 50} on the other branch`, { at: Date.now() }),
        message(`branch-${at + 50}-b`, `logged line ${at + 50} on the other branch`, { role: "bot", at: Date.now() }),
      ]).flat());
      bot.rewound = true;
    }
    if (index === turns && last === "roundtrip") bot.rewound = true;
    if (index === editAt) {
      const fork = rows.findIndex((row) => row.text === "logged line 49") + 1;
      rows.splice(fork, rows.length - fork, ...Array.from({ length: index - 50 }, (_, at) => [
        message(`edit-${at + 50}-u`, `request ${at + 50}: keep the harbor log line ${at + 50} as edited`, { at: Date.now() }),
        message(`edit-${at + 50}-b`, `logged line ${at + 50} as edited`, { role: "bot", at: Date.now() }),
      ]).flat());
      bot.rewound = true;
    }
    const text = seeded ? `ship the harbor log via ${index === turns ? "SOUTH-DOCK" : "NORTH-DOCK"}` : `request ${index}: keep the harbor log line ${index} as written`;
    busy = true;
    const startedAt = Date.now();
    const userMessage = store.appendMessage(THREAD, { role: "user", kind: "text", text });
    let done = false;
    const sending = runRecordedSend({
      ...compaction, ...turnContext, composeUserTurnPrompt, inlineDeadlineMs, inlineSummarizer, summaryInstance, asksNudge, isStatusTurn, goalsOf: () => [],
      decodeCodexSelection, OFFICIAL_CODEX_PROVIDER, heldQuestions: new Map(), isRecoveringPacket, recordTaskInstruction, seedTaskResumePacket,
      store, task, instance, model, instanceId: "claude", threadId: THREAD, bot, summaryBuild: build,
      cfg: {}, accounts: { snapshot: [] }, process: { env: {} }, instanceConfigs: () => ({ claude: { environment: {} } }),
      text, userMessage, opts: {}, commsDepth: 0, coldLoad: async () => {}, roomTaskThreads: () => new Set(), hasPeerWatch: () => false,
      latencySendId: "send", memoryLookup: { ready: () => undefined }, taskPacketForWrite: () => packet,
      closeMergedAsks: () => ({ ids: [], shown: (record: unknown) => record, notes: () => [] }),
      persistTaskPacket: (next: TaskResumePacket) => (packet = next), stampTaskResumePacket: (record: TaskResumePacket) => record,
      unsettledRequest: () => "", lastUserInstruction: () => undefined, decodeInjectId: () => null, logSummaryCall: () => {}, startedTurn: () => ({}),
    }).finally(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    while (!done) await vi.advanceTimersByTimeAsync(250);
    const { summaryWaitMs } = await sending;
    if (index === editAt) bot.rewound = false;
    sends.push({ sendMs: Date.now() - startedAt, summaryWaitMs, compactionId: compaction.applicableCompaction(rows)?.messageId ?? null });
    await vi.advanceTimersByTimeAsync(8_000);
    const reply = store.appendMessage(THREAD, { role: "bot", kind: "text", text: `logged line ${index}` });
    task.usage.turns = index;
    const step = plans[index];
    if (step) {
      // the task-state route: a goal or plan write claims the field from the harness seed
      packet = { ...packet!, goal: "keep the harbor log", plan: [{ step, status: "active" }] };
      delete packet.instructionGoal;
      delete packet.instructionStep;
    }
    packet = recordTaskCompletion(packet!, { ok: true, reply: reply.text!, messageId: reply.id, now: Date.now(), lastEventId: `event-${index}`, turnsAtWrite: index });
    busy = false;
    build.onSettled("bot", THREAD);
  }
  await vi.advanceTimersByTimeAsync(120_000);
  const firstSendPerRow: Record<string, number> = {};
  sends.forEach((sent, at) => { if (sent.compactionId && !(sent.compactionId in firstSendPerRow)) firstSendPerRow[sent.compactionId] = at + 1; });
  const memory = appended.map((row) => ({ ...(row.compaction as ContextCompactionV1), summary: undefined }));
  const summaries = appended.map((row) => (row.compaction as ContextCompactionV1).summary);
  return { sends, prompts, appended, memory, summaries, firstSendPerRow, used, unused, generateText };
}

const withoutRecord = (prompt: string) => prompt.replace(/\n<task_record>\n[\s\S]*?\n<\/task_record>\n/, "");
const tagOf = (prompt: string) => `prompt-${createHash("sha256").update(prompt).digest("hex").slice(0, 12)}`;
const untagged = (summary: string | undefined) => summary?.replace(/prompt-[0-9a-f]+/, "prompt");

async function bothWalks(options: Omit<Parameters<typeof recordedWalk>[0], "ahead">) {
  vi.setSystemTime(new Date("2026-12-02T09:00:00Z"));
  const base = await recordedWalk({ ...options, ahead: false });
  vi.setSystemTime(new Date("2026-12-02T09:00:00Z"));
  return { base, early: await recordedWalk({ ...options, ahead: true }) };
}

describe("early summary on the native send path", () => {
  it("a 62-turn native Claude chat whose trigger send summarizes inline sends without waiting and keeps base's memory", async () => {
    const { base, early } = await bothWalks({ paceMs: 1_000 });

    const trigger = base.sends.findIndex((sent) => sent.compactionId);
    expect(trigger).toBe(61);
    expect(base.sends[trigger]!.sendMs).toBeGreaterThan(30_000);
    expect(early.sends[trigger]).toMatchObject({ summaryWaitMs: 0, sendMs: 0 });
    expect(early.sends.map((sent) => sent.sendMs)).toEqual(early.sends.map(() => 0));
    expect(early.used).toEqual([{ threadId: THREAD, at: "inline", turnsOld: 12 }]);
    expect(early.unused).toEqual([]);
    expect(early.prompts).toHaveLength(base.prompts.length);

    expect(early.memory).toEqual(base.memory);
    expect(early.firstSendPerRow).toEqual(base.firstSendPerRow);
    expect(early.sends.map((sent) => sent.compactionId)).toEqual(base.sends.map((sent) => sent.compactionId));
    expect(early.summaries[0]).toContain(tagOf(early.prompts[0]!));
    expect(early.summaries.map(untagged)).toEqual(base.summaries.map(untagged));
    expect(early.summaries[0]).toContain("active: NORTH-DOCK");
    expect(early.prompts[0]).not.toBe(base.prompts[0]);
    expect(withoutRecord(early.prompts[0]!)).toBe(withoutRecord(base.prompts[0]!));
  });

  it("a trigger send that waits on base's build waits as base does and saves base's own row", async () => {
    const { base, early } = await bothWalks({ paceMs: 5_000 });
    expect(base.sends[61]!.sendMs).toBeGreaterThan(30_000);
    expect(early.used).toEqual([]);
    expect(early.unused).toEqual(["row-landed"]);
    expect(early.prompts).toHaveLength(base.prompts.length + 1);
    expect(early.summaries).toEqual(base.summaries);
    expect(early.memory).toEqual(base.memory);
    expect(early.sends).toEqual(base.sends);
  });

  const changes = [
    ["a plan change at turn 54", { plans: { 1: "NORTH-DOCK", 54: "SOUTH-DOCK" } }, "record-differs"],
    ["a model switch on the trigger send", { last: "model" }, "model-differs"],
    ["a switch to a branch that shares the early build's leaf", { last: "branch" }, "rewound"],
    ["a seeded plan that changes on the trigger send", { plans: {}, seeded: true }, "record-differs"],
    ["a version switch away and back", { last: "roundtrip" }, "rewound"],
    ["a tail edit at send 52", { editAt: 52 }, "rewound"],
  ] as const;
  it.each(changes.flatMap(([name, change, reason]) => [
    [name, "waits on base's build", { ...change, paceMs: 5_000 }, reason === "rewound" ? reason : "row-landed"],
    [name, "summarizes inline", { ...change, paceMs: 1_000 }, reason],
  ] as const))("after %s, a trigger send that %s saves base's row with one early build", async (_name, _path, options, reason) => {
    const { base, early } = await bothWalks(options);
    expect(early.unused).toEqual([reason]);
    expect(early.used).toEqual([]);
    expect(early.prompts).toHaveLength(base.prompts.length + 1);
    expect(early.summaries).toEqual(base.summaries);
    expect(early.memory).toEqual(base.memory);
    expect(early.sends).toEqual(base.sends);
  });

  it("the trigger's row keeps a plan written after the early build", async () => {
    const { early } = await bothWalks({ paceMs: 1_000, plans: { 1: "NORTH-DOCK", 54: "SOUTH-DOCK" } });
    expect(early.summaries[0]).toContain("active: SOUTH-DOCK");
    expect(early.summaries[0]).not.toContain("NORTH-DOCK");
  });
});
