import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "./store.ts";
import { prepareModelContext, repairTarget } from "./context-compaction.ts";
import { createSummaryRepair } from "./summary-repair.ts";
import { TYPED_VALUES_HEADER } from "./typed-values.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

const NOTICE = "Model summary unavailable; full transcript retained by Wink.";
const MINUTE = 60_000;

const message = (id: string, text: string, patch: Partial<Message> = {}): Message => ({
  id,
  at: 1_000,
  role: "user",
  kind: "text",
  text,
  ...patch,
});

const compaction = (id: string, value: ContextCompactionV1): Message => ({
  id,
  at: 10_000,
  role: "bot",
  kind: "compaction",
  compaction: value,
});

const row = (prefix: string, patch: Partial<ContextCompactionV1>): ContextCompactionV1 => ({
  v: 1,
  summary: "good summary",
  coveredThroughId: `${prefix}m4`,
  firstKeptId: `${prefix}m5`,
  contextWindow: 8_192,
  estimatedTokensBefore: 900,
  sourceMessageCount: 5,
  ...patch,
});

function fallbackThread(prefix: string, text = "work item"): Message[] {
  const history = Array.from({ length: 20 }, (_, index) =>
    message(`${prefix}m${index}`, `${text} ${index}`, { role: index % 2 ? "bot" : "user" }));
  return [
    ...history.slice(0, 10),
    compaction(`${prefix}cg`, row(prefix, {})),
    ...history.slice(10),
    compaction(`${prefix}cf`, row(prefix, {
      summary: `${NOTICE}\nfallback digest`,
      coveredThroughId: `${prefix}m14`,
      firstKeptId: `${prefix}m15`,
      sourceMessageCount: 15,
    })),
    message(`${prefix}m20`, "latest"),
  ];
}

const day = `${String(new Date(1_000).getMonth() + 1).padStart(2, "0")}-${String(new Date(1_000).getDate()).padStart(2, "0")}`;
const BLOCK = [TYPED_VALUES_HEADER, ...[10, 12, 14].map((index) => `- ${day} work item ${index}`)].join("\n");
const afterGood = (text: string) => expect.stringMatching(new RegExp(
  `^\\[Summary part, up to [^\\]\\n]+\\]\\ngood summary\\n\\n\\[Summary part, [^\\]\\n]+\\]\\n${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
));

function setup(generateText?: (prompt: string, opts?: { signal?: AbortSignal }) => Promise<string>) {
  const threads = new Map<string, Message[]>();
  const appended: Array<{ threadId: string; compaction: ContextCompactionV1 }> = [];
  const state = { busy: false, generateText, window: 8_192, pending: new Set<string>(), selection: undefined as Promise<void> | undefined, record: "Goal: repair" };
  const store = {
    activePath: (threadId: string) => threads.get(threadId) ?? [],
    messagesFor: (threadId: string) => threads.get(threadId) ?? [],
    appendCompaction: (threadId: string, value: ContextCompactionV1) => {
      const added = compaction(`repair-${appended.length}`, value);
      threads.get(threadId)!.push(added);
      appended.push({ threadId, compaction: value });
      return added;
    },
  };
  const repair = createSummaryRepair({
    store,
    instanceFor: async () => {
      if (state.selection) await state.selection;
      return { driverKind: "claude", generateText: state.generateText, textModel: "claude-haiku-5-5", textTimeoutMs: 90_000, contextWindow: state.window };
    },
    busy: () => state.busy,
    excludeIds: () => state.pending,
    taskRecordText: () => state.record,
    userName: () => "User",
  });
  return { threads, appended, state, repair };
}

function deferred() {
  const calls: Array<{ prompt: string; resolve: (text: string) => void; reject: (error: Error) => void }> = [];
  const generateText = (prompt: string) =>
    new Promise<string>((resolve, reject) => {
      calls.push({ prompt, resolve, reject });
    });
  return { calls, generateText };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("summary repair queue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("discards a repair that read an instruction edited below its boundary", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, repair, state } = setup(generateText);
    const rows = fallbackThread("a");
    state.record = "Goal: Pay 12345 USD.";
    threads.set("ta", [...rows, message("pay", "Pay 12345 USD.")]);
    repair.onSettled("bot-a", "ta");
    await settle();
    expect(calls[0]!.prompt).toContain("12345 USD");
    state.record = "Goal: Cancel payment.";
    threads.set("ta", [...rows, message("cancel", "Cancel payment.")]);
    calls[0]!.resolve("SUMMARY\nPay 12345 USD.");
    await repair.idle();
    expect(appended).toHaveLength(0);
  });

  it.each(["takenBack", "stopped"])("discards a repair if a covered send was %s while the model worked", async (field) => {
    const { calls, generateText } = deferred();
    const { threads, appended, repair } = setup(generateText);
    const rows = fallbackThread("a");
    const index = rows.findIndex((item) => item.id === "am12");
    rows[index] = { ...rows[index]!, queueId: "held", text: "Pay bob@example.test." };
    threads.set("ta", rows);
    repair.onSettled("bot-a", "ta");
    await settle();
    expect(calls[0]!.prompt).toContain("Pay bob@");
    threads.set("ta", rows.with(index, { ...rows[index]!, [field]: true }));
    calls[0]!.resolve("SUMMARY\nPay bob@example.test.");
    await repair.idle();
    expect(appended).toHaveLength(0);
  });

  it.each([true, false])("discards a repair if a skipped note was accepted before landing (held=%s)", async (held) => {
    const { calls, generateText } = deferred();
    const { threads, appended, repair, state } = setup(generateText);
    const rows = fallbackThread("a");
    rows.splice(12, 0, message("pending", "[pane worker] check result", { role: "bot", kind: "note" }));
    threads.set("ta", rows);
    state.pending.add("pending");
    repair.onSettled("bot-a", "ta");
    await settle();
    state.busy = held;
    if (!held) state.pending.clear();
    calls[0]!.resolve("SUMMARY\nrepair without worker result");
    await repair.idle();
    state.busy = false;
    state.pending.clear();
    if (held) repair.onSettled("bot-a", "ta");
    expect(appended).toHaveLength(0);
  });

  it("releases the repair slot when forgotten during provider selection", async () => {
    const { threads, appended, state, repair } = setup(async () => "SUMMARY\nrepaired");
    threads.set("a", fallbackThread("a"));
    threads.set("b", fallbackThread("b"));
    let release!: () => void;
    state.selection = new Promise<void>(resolve => { release = resolve; });
    repair.onSettled("bot", "a");
    state.selection = undefined;
    repair.onSettled("bot", "b");
    repair.forgetThread("a");
    await settle();
    expect.soft(appended.map(row => row.threadId)).toEqual(["b"]);
    release();
    await repair.idle();
    expect(appended.map(row => row.threadId)).toEqual(["b"]);
  });

  it("keeps a sibling summary eligible after exhaustion on its shared fallback", async () => {
    const { threads, repair } = setup(async () => "SUMMARY\nrepaired");
    const shared = fallbackThread("a", "x".repeat(6_000));
    const branch = (id: string) => [...shared, message(id + "21", "more work"),
      compaction(id, row("a", { coveredThroughId: "am20", firstKeptId: id + "21", previousCompactionId: "acf" }))];
    const original = branch("left");
    threads.set("t", original);
    repair.onSettled("bot", "t");
    await repair.idle();
    const next = branch("right");
    expect(repair.gaveUp(original)).toBe(true);
    expect(repair.gaveUp(next)).toBe(false);
  });

  it("runs one repair at a time across bots", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, repair } = setup(generateText);
    threads.set("ta", fallbackThread("a"));
    threads.set("tb", fallbackThread("b"));

    repair.onSettled("bot-a", "ta");
    repair.onSettled("bot-b", "tb");
    repair.onSettled("bot-b", "tb");
    await settle();
    expect(calls).toHaveLength(1);

    calls[0]!.resolve("SUMMARY\nrepaired a");
    await settle();
    expect(calls).toHaveLength(2);
    calls[1]!.resolve("SUMMARY\nrepaired b");
    await repair.idle();

    expect(appended.map((item) => [item.threadId, item.compaction.summary])).toEqual([["ta", afterGood(`repaired a\n\n${BLOCK}`)], ["tb", afterGood(`repaired b\n\n${BLOCK}`)]]);
  });

  it("stops after three runs per fallback with 10 and 60 minute backoff", async () => {
    const generateText = vi.fn(async () => {
      throw new Error("provider unavailable");
    });
    const { threads, appended, repair } = setup(generateText);
    threads.set("t", fallbackThread("x"));
    const settleAndCount = async () => {
      repair.onSettled("bot", "t");
      await repair.idle();
      return generateText.mock.calls.length;
    };

    expect(await settleAndCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(await settleAndCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await settleAndCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(59 * MINUTE);
    expect(await settleAndCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await settleAndCount()).toBe(3);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(await settleAndCount()).toBe(3);
    expect(appended).toEqual([]);
  });

  it("handles a rejection when the run expires as the helper starts and repairs the next chat", async () => {
    let calls = 0;
    const { threads, appended, repair } = setup(async (_, opts) => {
      if (++calls === 1) {
        vi.advanceTimersByTime(8 * MINUTE);
        opts!.signal!.throwIfAborted();
      }
      return "SUMMARY\nrepaired b";
    });
    for (const id of ["a", "b"]) {
      threads.set(id, fallbackThread(id));
      repair.onSettled(id, id);
    }
    await repair.idle();
    await settle();
    expect(calls).toBe(2);
    expect(appended.map((item) => item.threadId)).toEqual(["b"]);
  });

  it("pauses every repair for 30 minutes after three straight timeouts", async () => {
    const generateText = vi.fn(async () => {
      throw new Error("Claude review timed out");
    });
    const { threads, repair } = setup(generateText);
    for (const name of ["a", "b", "c", "d"]) threads.set(name, fallbackThread(name));

    for (const name of ["a", "b", "c"]) {
      repair.onSettled(`bot-${name}`, name);
      await repair.idle();
    }
    expect(generateText).toHaveBeenCalledTimes(3);

    repair.onSettled("bot-d", "d");
    await repair.idle();
    await vi.advanceTimersByTimeAsync(29 * MINUTE);
    repair.onSettled("bot-d", "d");
    await repair.idle();
    expect(generateText).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(MINUTE);
    repair.onSettled("bot-d", "d");
    await repair.idle();
    expect(generateText).toHaveBeenCalledTimes(4);
  });

  it("holds a finished repair while a turn runs and appends it at the next settle", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nrepaired summary");
    const { threads, appended, state, repair } = setup(generateText);
    threads.set("t", fallbackThread("x"));
    state.busy = true;

    repair.onSettled("bot", "t");
    await repair.idle();
    expect(appended).toEqual([]);

    repair.onSettled("bot", "t");
    expect(appended).toEqual([]);
    state.busy = false;
    repair.onSettled("bot", "t");
    await repair.idle();

    expect(generateText).toHaveBeenCalledOnce();
    expect(appended.map((item) => item.compaction.summary)).toEqual([afterGood(`repaired summary\n\n${BLOCK}`)]);
  });

  it("repairs to the last summary and the model text, with no block, when the chat has no typed values", async () => {
    const { threads, appended, repair } = setup(vi.fn(async () => "SUMMARY\nrepaired summary"));
    threads.set("t", fallbackThread("x").map((item) => (item.kind === "text" ? { ...item, text: "work item" } : item)));

    repair.onSettled("bot", "t");
    await repair.idle();

    expect(appended.map((item) => item.compaction.summary)).toEqual([afterGood("repaired summary")]);
  });

  it("drops a finished repair when a newer compaction or rewind replaced the target", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, repair } = setup(generateText);
    threads.set("newer", fallbackThread("n"));
    threads.set("rewound", fallbackThread("r"));

    repair.onSettled("bot-n", "newer");
    repair.onSettled("bot-r", "rewound");
    await settle();
    threads.get("newer")!.push(
      message("nm21", "more work"),
      compaction("nc", row("n", { summary: "newer model summary", coveredThroughId: "nm20", firstKeptId: "nm21", previousCompactionId: "ncf" })),
    );
    calls[0]!.resolve("SUMMARY\nrepaired n");
    await settle();

    threads.set("rewound", threads.get("rewound")!.slice(0, 15));
    calls[1]!.resolve("SUMMARY\nrepaired r");
    await repair.idle();

    expect(calls).toHaveLength(2);
    expect(appended).toEqual([]);
  });

  it("gives up on a fallback too large to repair, and says so", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nrepaired");
    const { threads, appended, repair } = setup(generateText);
    threads.set("t", fallbackThread("a", "x".repeat(6_000)));
    expect(repair.gaveUp(threads.get("t")!)).toBe(false);

    repair.onSettled("bot", "t");
    await repair.idle();

    expect(generateText).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
    expect(repair.gaveUp(threads.get("t")!)).toBe(true);
    expect(repair.gaveUp(fallbackThread("b"))).toBe(false);
  });

  it("repairs a fallback that was too large for a small model once a bigger one answers", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nrepaired");
    const { threads, appended, state, repair } = setup(generateText);
    threads.set("t", fallbackThread("a", "x".repeat(6_000)));
    const calls: number[] = [];
    for (state.window of [8_192, 8_192, 200_000]) {
      repair.onSettled("bot", "t");
      await repair.idle();
      calls.push(generateText.mock.calls.length);
    }
    expect(calls).toEqual([0, 0, 1]);
    expect(appended).toHaveLength(1);
  });

  it("rebuilds a stand-in cut for a small model in the room of the model that answers now", async () => {
    const lines = Array.from({ length: 460 }, (_, index) => message(`m${index}`, `${index} ${"The lid is on. ".repeat(60)}`, { role: index % 2 ? "bot" : "user" }));
    const good = row("", { summary: "Every crate has a number. ".repeat(1_190).trim(), coveredThroughId: "m39", firstKeptId: "m40", contextWindow: 200_000 });
    const short = row("", { summary: `${NOTICE}\n${"cut ".repeat(2_450)}`, coveredThroughId: "m459", firstKeptId: null, contextWindow: 16_384, previousCompactionId: "good" });
    const healed: Record<number, [calls: number, letters: number]> = {};
    for (const window of [16_384, 200_000, 1_000_000]) {
      const generateText = vi.fn(async () => `SUMMARY\n${"The lids are counted and signed for. ".repeat(500)}`);
      const { threads, appended, state, repair } = setup(generateText);
      state.window = window;
      const path = [...lines.slice(0, 50), compaction("good", good), ...lines.slice(50), compaction("short", short)];
      threads.set("t", [...path]);
      repair.onSettled("bot", "t");
      await repair.idle();
      healed[window] = [generateText.mock.calls.length, appended[0]?.compaction.summary.length ?? 0];
      if (appended[0]) expect(appended[0].compaction).toMatchObject({ contextWindow: 200_000, coveredThroughId: "m459", previousCompactionId: "good" });
      expect(threads.get("t")!.slice(0, path.length)).toEqual(path);
    }
    expect(healed).toEqual({ 16_384: [0, 0], 200_000: [4, expect.any(Number)], 1_000_000: [4, expect.any(Number)] });
    expect(healed[200_000]![1]).toBeGreaterThan(20_000);
  });

  describe("a stand-in cut for a small model, with later summaries on it", () => {
    const talk = (from: number, to: number) => Array.from({ length: to - from }, (_, index) =>
      message(`m${from + index}`, "The lid is on. ".repeat(60), { at: (from + index) * MINUTE, role: index % 2 ? "bot" : "user" }));
    const good = row("", { summary: "Every crate has a number. ".repeat(100).trim(), coveredThroughId: "m39", firstKeptId: "m40", contextWindow: 200_000 });
    const start = [...talk(0, 50), compaction("good", good), ...talk(50, 460)];
    const summed = async (path: Message[], id: string, contextWindow: number, text?: string) => {
      const built = await prepareModelContext({ messages: path, contextWindow, taskRecordText: "", summarize: text ? async () => `SUMMARY\n${text}` : undefined });
      if (built.status !== "ready" || !built.compaction) throw new Error(`no ${id}`);
      return [...path, compaction(id, built.compaction)];
    };
    const later = async (path: Message[], from: number, id: string, text: string) => summed([...path, ...talk(from, from + 340)], id, 200_000, text.repeat(20));
    const heal = async (path: Message[]) => {
      const generateText = vi.fn(async () => `SUMMARY\n${"The lids are counted and signed for. ".repeat(90)}`);
      const { threads, appended, state, repair } = setup(generateText);
      state.window = 200_000;
      threads.set("t", [...path]);
      const calls: number[] = [];
      for (let run = 0; run < 4; run++) {
        repair.onSettled("bot", "t");
        await repair.idle();
        calls.push(generateText.mock.calls.length - calls.reduce((sum, count) => sum + count, 0));
      }
      expect(threads.get("t")!.slice(0, path.length)).toEqual(path);
      return { calls, rows: appended.map(({ compaction }) => compaction), left: repairTarget(threads.get("t")!) };
    };

    it("reads only that gap again, and keeps what the later ones wrote", async () => {
      const short = await summed(start, "short", 16_384);
      const path = await later(await later(short, 460, "ropes", "The ropes are coiled. "), 800, "sails", "The sails are mended. ");
      const { calls, rows, left } = await heal(path);
      expect(calls).toEqual([4, 0, 0, 0]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ previousCompactionId: "good", contextWindow: 200_000 });
      expect(path.at(-1)!.compaction).toMatchObject({ coveredThroughId: rows[0]!.coveredThroughId });
      const order = ["Every crate has a number. ".repeat(99), "The lids are counted", "The ropes are coiled. ".repeat(19), "The sails are mended. ".repeat(19)].map((words) => rows[0]!.summary.indexOf(words));
      expect(order.every((at, index) => at > (order[index - 1] ?? -1))).toBe(true);
      expect(rows[0]!.summary).not.toMatch(/The lid is on|stand-in|unavailable/);
      expect(left).toBeNull();
    });

    it("tells it from a summary that ended in the same minute", async () => {
      const within = start.map((row) => Number(row.id.slice(1)) > 39 ? { ...row, at: 39 * MINUTE + 30_000 } : row);
      const { calls, rows } = await heal(await later(await summed(within, "short", 16_384), 460, "ropes", "The ropes are coiled. "));
      expect(calls).toEqual([4, 0, 0, 0]);
      expect(rows[0]!.summary).toContain("The ropes are coiled. ".repeat(19));
      expect(rows[0]!.summary).not.toMatch(/The lid is on|stand-in|unavailable/);
    });

    it("heals two stays one after the other", async () => {
      const ropes = await later(await summed(start, "short", 16_384), 460, "ropes", "The ropes are coiled. ");
      const again = await summed([...ropes, ...talk(800, 830)], "again", 16_384);
      const path = await later(again, 830, "sails", "The sails are mended. ");
      const { calls, rows, left } = await heal(path);
      expect(rows.map(({ previousCompactionId }) => previousCompactionId)).toEqual(["ropes", "good"]);
      expect(calls).toEqual([1, 4, 0, 0]);
      for (const words of ["Every crate has a number. ".repeat(99), "The ropes are coiled. ".repeat(19), "The sails are mended. ".repeat(19)]) expect(rows[1]!.summary).toContain(words);
      expect(left).toBeNull();
    });

    it.each([["was as long as any", 48_000, true], ["is no longer told from", 16_384, false]])("reads all of it again when the stand-in %s", async (_, window, told) => {
      const path = [...await summed(start.slice(0, 131), "stand", window), ...talk(130, 240)];
      const ropes = row("", { summary: "The ropes are coiled.", coveredThroughId: "m199", firstKeptId: null, contextWindow: 200_000, previousCompactionId: "stand" });
      const { calls, rows } = await heal(told ? await summed(path, "ropes", 60_000, "The ropes are coiled. ".repeat(20)) : [...path, compaction("ropes", ropes)]);
      expect(calls).toEqual([2, 0, 0, 0]);
      expect(rows[0]).toMatchObject({ previousCompactionId: "good" });
      expect(rows[0]!.summary).not.toContain("The ropes are coiled.");
    });
  });

  it("keeps a fallback reserved while its last run can still land", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, repair } = setup(generateText);
    threads.set("t", fallbackThread("a"));
    for (const wait of [0, 10 * MINUTE]) {
      await vi.advanceTimersByTimeAsync(wait);
      repair.onSettled("bot", "t");
      await settle();
      calls.at(-1)!.reject(new Error("unavailable"));
      await repair.idle();
    }
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    repair.onSettled("bot", "t");
    await settle();

    expect(calls).toHaveLength(3);
    expect(repair.gaveUp(threads.get("t")!)).toBe(false);
    calls[2]!.reject(new Error("unavailable"));
    await repair.idle();

    expect(appended).toEqual([]);
    expect(repair.gaveUp(threads.get("t")!)).toBe(true);
  });

  it("gives up a fallback whose last repair comes back after the chat moved to another branch", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, repair } = setup(generateText);
    const original = fallbackThread("a");
    threads.set("t", original);
    for (const wait of [0, 10 * MINUTE]) {
      await vi.advanceTimersByTimeAsync(wait);
      repair.onSettled("bot", "t");
      await settle();
      calls.at(-1)!.reject(new Error("unavailable"));
      await repair.idle();
    }
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    repair.onSettled("bot", "t");
    await settle();
    threads.set("t", fallbackThread("b"));
    calls[2]!.resolve("SUMMARY\nrepaired too late");
    await repair.idle();

    expect(appended).toEqual([]);
    expect(repair.gaveUp(original)).toBe(true);
  });

  it("does nothing for an engine without generateText", async () => {
    const { threads, appended, state, repair } = setup(undefined);
    threads.set("t", fallbackThread("x"));

    repair.onSettled("bot", "t");
    await repair.idle();
    expect(appended).toEqual([]);

    state.generateText = vi.fn(async () => "SUMMARY\nrepaired summary");
    repair.onSettled("bot", "t");
    await repair.idle();
    expect(appended).toHaveLength(1);
  });

  it("a restart mid-repair leaves the fallback and repairs on the next settle", async () => {
    const { calls, generateText } = deferred();
    const first = setup(generateText);
    first.threads.set("t", fallbackThread("x"));

    first.repair.onSettled("bot", "t");
    await settle();
    expect(calls).toHaveLength(1);
    first.repair.dispose();
    await first.repair.idle();
    calls[0]!.resolve("SUMMARY\nlate result");
    await settle();
    expect(first.appended).toEqual([]);

    const second = setup(vi.fn(async () => "SUMMARY\nrepaired summary"));
    second.threads.set("t", first.threads.get("t")!);
    second.repair.onSettled("bot", "t");
    await second.repair.idle();
    expect(second.appended.map((item) => item.compaction.summary)).toEqual([afterGood(`repaired summary\n\n${BLOCK}`)]);
  });

  it("logs no prompt or summary text", async () => {
    const info = vi.mocked(console.info);
    const warn = vi.mocked(console.warn);
    const replies = [Promise.reject(new Error("ERROR-MARKER timed out")), Promise.resolve("SUMMARY\nOUTPUT-MARKER")];
    replies[0]!.catch(() => {});
    const { threads, repair } = setup(() => replies.shift()!);
    threads.set("t", fallbackThread("x", "PROMPT-MARKER"));

    repair.onSettled("bot", "t");
    await repair.idle();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    repair.onSettled("bot", "t");
    await repair.idle();

    const lines = [...info.mock.calls, ...warn.mock.calls].map((call) => String(call[0]));
    const records = lines
      .filter((line) => line.startsWith("[summary] "))
      .map((line) => JSON.parse(line.slice("[summary] ".length)))
      .sort((a, b) => a.run - b.run);
    expect(records).toEqual([
      expect.objectContaining({ botId: "bot", threadId: "t", phase: "repair", engine: "claude", model: "claude-haiku-5-5", run: 1, attempt: 1, deadlineMs: 240_000, result: "timeout" }),
      expect.objectContaining({ phase: "repair", run: 2, attempt: 1, result: "ok" }),
    ]);
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain("PROMPT-MARKER");
    expect(logged).not.toContain("OUTPUT-MARKER");
    expect(logged).not.toContain("ERROR-MARKER");
  });
});
