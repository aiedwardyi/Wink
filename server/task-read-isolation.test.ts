// One chat's task record that will not read leaves the bot's other chats working: a call, the memory index and the
// background ask check read the rest. A save whose record landed keeps its new ask though a cleanup after it failed,
// and two asks whose words clip alike stay apart in every list that reads them.
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { callTaskContext } from "./call-context.ts";
import { DATA_DIR } from "./config.ts";
import { createDreamLive } from "./dream-live.ts";
import { botAsks } from "./memory-lookup.ts";
import { Store } from "./store.ts";
import { fileLeftovers, isOpenAsk, mergeTaskAsks, type TaskAsk } from "./task-asks.ts";
import { readTaskResumePacket, TASK_STATE_DIR, taskStateUpdateSchema, writeTaskResumePacket, type TaskResumePacket } from "./task-state.ts";
import { seedTaskResumePacket } from "./task-state-fold.ts";
import { removeTestData } from "./testing/test-home.ts";

const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
const packet = (botId: string, threadId: string, overrides: Partial<TaskResumePacket> = {}): TaskResumePacket => ({
  v: 1, threadId, botId, goal: "Prepare the launch", plan: [{ step: "Write the draft", status: "active" }], completed: [], evidence: [], artifacts: [], blockers: [],
  nextAction: "Write the draft", updatedAt: 100, updatedBy: "harness", flushReason: "progress", turnsAtWrite: 0, ...overrides,
});
const saved = (result: ReturnType<typeof mergeTaskAsks>) => {
  if ("error" in result) throw new Error(result.error);
  return result;
};

// every read of a thread's record, stage and marks fails, as on a disk read error, until the returned undo runs
const unreadable = (threadId: string) => {
  const read = fs.readFileSync as (...args: unknown[]) => unknown;
  const prefix = join(TASK_STATE_DIR, `${threadId}.`);
  const fault = vi.spyOn(fs, "readFileSync").mockImplementation(((path: unknown, ...rest: unknown[]) => {
    if (typeof path === "string" && path.startsWith(prefix)) throw Object.assign(new Error(`EIO: read failed '${path}'`), { code: "EIO" });
    return read(path, ...rest);
  }) as never);
  syncBuiltinESMExports();
  return () => {
    fault.mockRestore();
    syncBuiltinESMExports();
  };
};

beforeEach(() => {
  removeTestData(DATA_DIR);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("a save whose record landed", () => {
  it("keeps its new ask through the next save when a marks read after the record fails once", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const filed = fileLeftovers(undefined, [{ ask: "Check the release notes" }], 100)!;
    const first = store.writeTaskPacket(packet(bot.id, bot.threadId, { ...filed }))!;
    const marks = join(TASK_STATE_DIR, `${bot.threadId}.promises.json`);
    expect(existsSync(marks), "the filed ask keeps its key beside the record").toBe(true);
    const added = saved(mergeTaskAsks(first, [{ ask: "Ship the pricing page", status: "open" }], 200));

    // the third read of the marks is the one after the record was replaced
    const read = fs.readFileSync as (...args: unknown[]) => unknown;
    let reads = 0;
    const fault = vi.spyOn(fs, "readFileSync").mockImplementation(((path: unknown, ...rest: unknown[]) => {
      if (path === marks && ++reads === 3) throw Object.assign(new Error("EIO: read failed"), { code: "EIO" });
      return read(path, ...rest);
    }) as never);
    syncBuiltinESMExports();
    try {
      store.writeTaskPacket({ ...first, asks: added.asks, lastAskId: added.lastAskId, updatedAt: 200 });
    } catch {
      // the record is on disk either way; what matters is what the next save writes
    } finally {
      fault.mockRestore();
      syncBuiltinESMExports();
    }

    expect(store.taskPacket(bot.threadId)?.asks?.map((ask) => ask.id)).toEqual(["A1", "A2"]);
    store.writeTaskPacket({ ...store.taskPacket(bot.threadId)!, updatedAt: 300 });
    expect(readTaskResumePacket(bot.threadId)?.asks?.map((ask) => ask.id)).toEqual(["A1", "A2"]);
    expect(new Store(selection).taskPacket(bot.threadId)?.asks).toMatchObject([{ id: "A1", ask: "Check the release notes" }, { id: "A2", ask: "Ship the pricing page" }]);
  });
});

describe("two asks of one update whose words clip alike", () => {
  const threadId = "ask-list-identity";
  const full = (language: string) => `Review the release notes for every checkout and billing flow before publishing them in ${language}`;
  const listed = () => {
    const seeded = seedTaskResumePacket({ botId: "fixture", threadId, text: "Check the notes", messageId: "m1", now: 1_000, turnsAtWrite: 0 });
    const parse = (asks: unknown[]) => taskStateUpdateSchema([]).parse({ fromBotId: seeded.botId, fromThreadId: threadId, asks }).asks!;
    const added = saved(mergeTaskAsks(seeded, parse([{ ask: full("French"), status: "open", ref: "FR" }, { ask: full("German"), status: "open", ref: "DE" }]), 1_000));
    const waiting = saved(mergeTaskAsks({ ...seeded, ...added }, parse([{ ask: full("French"), status: "waiting-for-user" }]), 2_000));
    writeTaskResumePacket({ ...seeded, asks: waiting.asks, lastAskId: waiting.lastAskId, updatedAt: 2_000 });
    const record = readTaskResumePacket(threadId)!;
    return { record, call: callTaskContext({ threadId, tasks: [] }, () => record) };
  };

  it.each([true, false])("keeps the first of two clipped promises open in the list and call, legacy = %s", legacy => {
    const title = "I will review the orchard survey and record the winter inspection details for the northern tract in ";
    const filed = fileLeftovers(undefined, ["Oak", "Elm"].map(area => ({ promise: true, ask: title + area })), 100)!;
    const asks = filed.asks;
    if (legacy) for (const ask of asks) delete ask.matchKey;
    const [first, second] = asks;
    expect(first!.key).not.toBe(second!.key);
    expect(first!.ask).toBe(second!.ask);
    const old = seedTaskResumePacket({ botId: "bot", threadId: "old", text: "Review", messageId: "msg", now: 100, turnsAtWrite: 0 });
    const latest = { ...old, threadId: "new", updatedAt: 200, asks: [{ ...second!, status: "done" as const, changedAt: 200 }] };
    const read = (id: string) => id === "old" ? { ...old, asks } : latest;
    const tasks = ["old", "new"].map(threadId => ({ threadId, title, createdAt: 100, resumeCursors: {} }));
    const bot = { threadId: "new", tasks };
    const open = botAsks(bot, read, new Set()).filter(isOpenAsk).map(row => row.id);
    const voice = callTaskContext(bot, read);
    expect({ open, voice }).toEqual({ open: [first!.id], voice: expect.stringContaining("1 active asks total") });
  });

  it("keeps the later waiting status of one on a call", () => {
    const { call } = listed();
    expect(full("French").length).toBeGreaterThan(80);
    expect(call).toMatch(/^TASK RECORD: 1 waiting-for-user,/);
    expect(call).toContain("- waiting-for-user:");
  });

  it("lists both on a call, each with its own status, and sends the app what tells them apart", () => {
    const { record, call } = listed();
    expect(call).toMatch(/^TASK RECORD: 1 waiting-for-user, 2 active asks total,/);
    // src/lib/asks.test.ts reads this shape: equal time and display text, each with its own full-words key
    const [french, german] = record.asks!;
    expect([french!.at, french!.ask, french!.status]).toEqual([german!.at, german!.ask, "waiting-for-user"]);
    expect(german!.status).toBe("open");
    expect(french!.matchKey).toMatch(/^[0-9a-f]{64}$/);
    expect(german!.matchKey).toMatch(/^[0-9a-f]{64}$/);
    expect(french!.matchKey).not.toBe(german!.matchKey);
  });
});

describe("a bot with one chat whose record will not read", () => {
  const healthyAsks: TaskAsk[] = [
    { id: "A1", ask: "Pick the launch date", status: "waiting-for-user", at: 10, changedAt: 10 },
    { id: "A2", ask: "Renew the domain", status: "open", until: Date.now() + 86_400_000, at: 11, changedAt: 11 },
    { id: "A3", ask: "Ship the pricing page", status: "building", ref: "PR #5", at: 12, changedAt: 12 },
  ];
  const fixture = () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const old = bot.threadId;
    const next = store.createTask(bot.id, "Next")!.threadId;
    expect(next).not.toBe(old);
    store.writeTaskPacket(packet(bot.id, old, { asks: [{ id: "A1", ask: "Old notes", status: "open", at: 1, changedAt: 1 }], lastAskId: 1 }));
    store.writeTaskPacket(packet(bot.id, next, { asks: healthyAsks, lastAskId: 3, updatedAt: 200 }));
    // a fresh start has read no record yet
    const cold = new Store(selection);
    return { cold, bot: cold.bot(bot.id)!, old, next };
  };

  it("gives a call the other chats' asks", () => {
    const { cold, bot, old } = fixture();
    const restore = unreadable(old);
    try {
      const context = callTaskContext(bot, (threadId) => cold.taskPacket(threadId));
      expect(context).toMatch(/^TASK RECORD: 1 waiting-for-user,/);
      expect(context).toContain("Pick the launch date");
    } finally {
      restore();
    }
  });

  it("tells a call its record is incomplete", () => {
    const { cold, bot, old } = fixture();
    const restore = unreadable(old);
    try {
      expect(callTaskContext(bot, (threadId) => cold.taskPacket(threadId))).toContain("Incomplete: 1 chat's task record could not be read.");
    } finally {
      restore();
    }
  });

  it("keeps the other chats' asks for memory and the repos they cite", () => {
    const { cold, bot, old } = fixture();
    const restore = unreadable(old);
    try {
      expect(botAsks(bot, (threadId) => cold.taskPacket(threadId), new Set()).map((ask) => ask.ask)).toEqual(["Pick the launch date", "Renew the domain", "Ship the pricing page"]);
    } finally {
      restore();
    }
  });

  const dream = (cold: Store, threads: string[]) => createDreamLive({
    dataDir: DATA_DIR,
    pc: () => "pc-1",
    threads: () => threads,
    packet: (threadId) => cold.taskPacket(threadId),
    busy: () => false,
    cite: async () => {},
    merged: () => [{ number: 5, mergedAt: Date.now() }],
    checked: async () => {},
    reverted: async () => () => false,
  });

  it("finishes the background ask check over the other chats", async () => {
    const { cold, bot, old, next } = fixture();
    const restore = unreadable(old);
    try {
      const plan = await dream(cold, [old, next]).asks(bot.id, new AbortController().signal);
      expect(plan?.threads).toBe(2);
      expect(plan?.items.map((item) => item.target)).toEqual([`ask:${next}:A3`]);
    } finally {
      restore();
    }
  });

  it("counts the chat the background ask check skipped", async () => {
    const { cold, bot, old, next } = fixture();
    const restore = unreadable(old);
    try {
      expect((await dream(cold, [old, next]).asks(bot.id, new AbortController().signal))?.skipped).toBe(1);
    } finally {
      restore();
    }
  });
});
