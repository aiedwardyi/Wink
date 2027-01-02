import { EventEmitter } from "node:events";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { isCompletedTaskRecord } from "../shared/task-resume.ts";
import * as atomic from "./atomic.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import {
  assignTaskNextAction,
  deleteTaskResumePacket,
  groundTaskArtifacts,
  readTaskResumePacket,
  settleTaskResumePacket,
  stageTaskResumePacket,
  TASK_STATE_MAX_BYTES,
  taskStateNotice,
  taskStateUpdateError,
  taskStateUpdateSchema,
  writeTaskResumePacket,
  type TaskResumePacket,
} from "./task-state.ts";
import { recordTaskCompletion, recordTaskInstruction, seedTaskResumePacket } from "./task-state-fold.ts";
import { asksNudge, fileLeftovers, mergeTaskAsks, taskAskSchema, type TaskAsk } from "./task-asks.ts";

const packet = (overrides: Partial<TaskResumePacket> = {}): TaskResumePacket => ({
  v: 1,
  threadId: "thread-1",
  botId: "bot-1",
  goal: "Prepare the weekly competitor brief",
  plan: [
    { step: "Research launches", status: "done" },
    { step: "Write the report", status: "active" },
  ],
  completed: [{ note: "Collected primary sources", at: 100 }],
  evidence: [{ kind: "url", ref: "https://example.com/source", note: "Launch notes" }],
  artifacts: [{ ref: "reports/weekly.md", label: "Draft report" }],
  blockers: [],
  nextAction: "Finish the comparison table",
  updatedAt: 200,
  updatedBy: "harness",
  flushReason: "turn-end",
  lastEventId: "event-1",
  turnsAtWrite: 3,
  ...overrides,
});
const asks: TaskAsk[] = [
  { id: "A1", ask: "Review the model picker PR", status: "waiting-for-user", ref: "PR #1348", at: 100, changedAt: 100 },
  { id: "A2", ask: "Drop the old skin", status: "declined", at: 110, changedAt: 150 },
  { id: "A3", ask: "Ship now or after review?", status: "open", kind: "question", choices: "Now / After review", at: 120, changedAt: 120 },
];

describe("task resume packets", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "orbit-task-state-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes and reads one packet per task", () => {
    const saved = writeTaskResumePacket(
      packet({ instructionAction: "Write the report", nextActionInstructionId: "message-1" }),
      { dir },
    );
    expect(saved.instructionAction).toBe("Write the report");
    expect(saved.nextActionInstructionId).toBe("message-1");

    expect(readTaskResumePacket("thread-1", { dir })).toEqual(saved);
    expect(JSON.parse(readFileSync(join(dir, "thread-1.json"), "utf8"))).toEqual(saved);
  });

  it("redacts secrets before they reach disk", () => {
    writeTaskResumePacket(packet({
      goal: "Use token=abcdefgh12345678 to prepare the brief",
      evidence: [{ kind: "tool", ref: "event-1", note: "Bearer abcdefghijklmnop" }],
    }), { dir });

    const raw = readFileSync(join(dir, "thread-1.json"), "utf8");
    expect(raw).not.toContain("abcdefgh12345678");
    expect(raw).not.toContain("abcdefghijklmnop");
    expect(raw).toContain("redacted");
  });

  it("recognizes a completed question after its saved title was redacted", () => {
    const question = { ask: "Could you rotate token=abcdefgh12345678?" };
    const filed = fileLeftovers(undefined, [question], 100)!;
    writeTaskResumePacket(packet(filed), { dir });
    const saved = readTaskResumePacket("thread-1", { dir })!;
    expect(saved.asks![0].ask).toContain("redacted");
    const done = mergeTaskAsks(saved, [{ id: "A1", status: "done" }], 300);
    if ("error" in done) throw new Error(done.error);
    expect(fileLeftovers(done, [question], 400)).toBeNull();
  });

  it("keeps the newest bounded entries and never writes more than 16 KiB", () => {
    const completed = Array.from({ length: 80 }, (_, index) => ({
      note: `${index}:${"x".repeat(400)}`,
      at: index,
    }));
    const evidence = Array.from({ length: 80 }, (_, index) => ({
      kind: "tool" as const,
      ref: `event-${index}-${"y".repeat(600)}`,
      note: `${index}:${"z".repeat(400)}`,
    }));

    const saved = writeTaskResumePacket(packet({ completed, evidence }), { dir });
    const size = statSync(join(dir, "thread-1.json")).size;

    expect(size).toBeLessThanOrEqual(TASK_STATE_MAX_BYTES);
    expect(saved.completed.at(-1)?.at).toBe(79);
    expect(saved.evidence.at(-1)?.ref).toContain("event-79-");
    expect(saved.completed.length).toBeLessThanOrEqual(30);
    expect(saved.evidence.length).toBeLessThanOrEqual(30);
  });

  it("keeps the correction at the end of a long instruction in the saved task and its anchors", () => {
    const seeded = seedTaskResumePacket({
      botId: "bot-1", threadId: "thread-1", messageId: "message-1", now: 100, turnsAtWrite: 0,
      text: "Use teal. " + "한글🌙".repeat(200) + "Use amber instead.",
    });
    const saved = writeTaskResumePacket(seeded, { dir });
    for (const field of [saved.goal, saved.plan[0]!.step, saved.nextAction]) {
      expect(field.startsWith("Use teal.")).toBe(true);
      expect(field.endsWith("Use amber instead.")).toBe(true);
      expect(Buffer.from(field).toString()).toBe(field);
    }
    expect(saved.instructionGoal).toBe(saved.goal);
    expect(saved.instructionAction).toBe(saved.nextAction);
    expect(saved.instructionStep).toBe(saved.plan[0]!.step);
  });

  it("keeps bot milestones across more than 30 settled turns", () => {
    let current = seedTaskResumePacket({
      botId: "bot-1",
      threadId: "thread-1",
      text: "Prepare the report",
      messageId: "message-1",
      now: 100,
      turnsAtWrite: 0,
    });
    for (let index = 0; index < 35; index++) {
      current.completed.push({ note: `Milestone ${index}`, at: index });
      current = recordTaskCompletion(current, {
        ok: true,
        reply: `Long reply ${index}: ${"details ".repeat(100)}`,
        now: 200 + index,
      });
    }

    const saved = writeTaskResumePacket(current, { dir });
    expect(saved.completed).toHaveLength(30);
    expect(saved.completed[0]?.note).toBe("Milestone 5");
    expect(saved.completed.at(-1)?.note).toBe("Milestone 34");
  });

  it("keeps every ask, closed ones included, across rewrites and new instructions", () => {
    const saved = writeTaskResumePacket(packet({ asks }), { dir });
    expect(saved.asks).toEqual(asks);
    const instructed = recordTaskInstruction(saved, { text: "Next task", messageId: "message-9", now: 300, turnsAtWrite: 4 });
    writeTaskResumePacket(instructed, { dir });
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual(asks);
    expect(writeTaskResumePacket(packet(), { dir })).not.toHaveProperty("asks");
  });

  it("keeps a parked ask's until and a rotated ask's shown time", () => {
    const kept = [{ id: "A1", ask: "Renew the domain", status: "open" as const, until: 1_800_000_000_000, shown: 1_700_000_000_000, at: 100, changedAt: 100 }];
    expect(writeTaskResumePacket(packet({ asks: kept }), { dir }).asks).toEqual(kept);
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual(kept);
  });

  it("keeps daily checks beside asks readable by 1.0.347, including through a staged save", () => {
    const linked: TaskAsk = { id: "A1", ask: "Ship drafts", status: "building", ref: "PR #21", at: 100, changedAt: 120 };
    const promise: TaskAsk = { ...linked, id: "A2", status: "open", kind: "promise", key: "a".repeat(64), shown: 140 };
    const original = packet({ asks: [linked, promise], lastAskId: 2 });
    writeTaskResumePacket(original, { dir });
    const path = join(dir, "thread-1.json");
    const before = readFileSync(path, "utf8");
    const now = Date.now();
    const checkedAt = { "A1:100": now, "A2:100": now };
    writeTaskResumePacket({ ...original, checkedAt }, { dir });
    const raw = readFileSync(path, "utf8");
    expect(raw).toBe(before);
    expect(z.array(taskAskSchema).parse(JSON.parse(raw).asks)).toEqual([linked, { ...linked, id: "A2", status: "open", shown: 140 }]);
    expect(readdirSync(dir).sort()).toEqual(["thread-1.json", "thread-1.promises.json"]);
    expect(readTaskResumePacket("thread-1", { dir })).toMatchObject({ checkedAt, asks: [linked, promise] });
    const other = join(dir, "other");
    fs.mkdirSync(other);
    for (const file of ["thread-1.json", "thread-1.promises.json"]) fs.copyFileSync(join(dir, file), join(other, file));
    const received = readTaskResumePacket("thread-1", { dir: other })!;
    expect(asksNudge(received.asks, now, "ok", [], false, received.checkedAt)).toBe("");
    expect(asksNudge(received.asks, now + 86_400_000, "ok", [], false, received.checkedAt)).toContain("[Wink quiet check");
    stageTaskResumePacket({ ...original, nextAction: "Next" }, { dir });
    expect(settleTaskResumePacket("thread-1", { dir })?.checkedAt).toEqual(checkedAt);
    writeTaskResumePacket(packet({ asks: [], lastAskId: 2 }), { dir });
    expect(readTaskResumePacket("thread-1", { dir })?.checkedAt).toEqual(checkedAt);
  });

  it("keeps a promise's kind beside the record, so an older build still reads its goal and asks", () => {
    const promise: TaskAsk = { id: "A4", ask: "I'll check the laptop backup tomorrow.", status: "open", kind: "promise", at: 130, changedAt: 130 };
    writeTaskResumePacket(packet({ asks: [...asks, promise] }), { dir });
    const raw = JSON.parse(readFileSync(join(dir, "thread-1.json"), "utf8"));
    // 24ae8a240's reader: strict asks whose kind is question or none
    const older = z.array(taskAskSchema.extend({ kind: z.literal("question").optional() }).strict());
    expect(older.parse(raw.asks)).toEqual([...asks, { ...promise, kind: undefined }].map((item) => JSON.parse(JSON.stringify(item))));
    expect(raw.goal).toBe(packet().goal);
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual([...asks, promise]);
    // an older build saving it again keeps the id and creation time the kind is filed under
    writeFileSync(join(dir, "thread-1.json"), JSON.stringify({ ...raw, nextAction: "Saved by an older build" }));
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual([...asks, promise]);
    writeFileSync(join(dir, "thread-1.json"), JSON.stringify({ ...raw, asks: raw.asks.map((item: TaskAsk) => item.id === "A4" ? { ...item, at: 999 } : item) }));
    expect(readTaskResumePacket("thread-1", { dir })?.asks?.at(-1)).not.toHaveProperty("kind");
    expect(deleteTaskResumePacket("thread-1", { dir })).toBe(true);
    expect(existsSync(join(dir, "thread-1.promises.json"))).toBe(false);
  });

  it("keeps a promise's kind when a staged record settles", () => {
    const promise: TaskAsk = { id: "A4", ask: "I'll check the laptop backup tomorrow.", status: "open", kind: "promise", at: 130, changedAt: 130 };
    writeTaskResumePacket(packet({ asks: [...asks, promise] }), { dir });
    stageTaskResumePacket(packet({ asks: [...asks, promise], nextAction: "Staged" }), { dir });
    expect(settleTaskResumePacket("thread-1", { dir })?.asks?.at(-1)).toEqual(promise);
  });

  it("keeps a filed ask's key beside the record, so an older build still reads it and a repeat still matches", () => {
    const filed: TaskAsk[] = [
      { id: "A4", ask: "Could you write ready.txt?", status: "open", shown: 0, key: "a".repeat(64), at: 130, changedAt: 130 },
      { id: "A5", ask: "I'll update the file src/Header.ts.", status: "open", kind: "promise", key: "b".repeat(64), at: 130, changedAt: 130 },
    ];
    expect(writeTaskResumePacket(packet({ asks: [...asks, ...filed] }), { dir }).asks).toEqual([...asks, ...filed]);
    const raw = JSON.parse(readFileSync(join(dir, "thread-1.json"), "utf8"));
    const older = z.array(taskAskSchema.omit({ key: true }).extend({ kind: z.literal("question").optional() }).strict());
    expect(() => older.parse(raw.asks)).not.toThrow();
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual([...asks, ...filed]);
    stageTaskResumePacket(packet({ asks: [...asks, ...filed], nextAction: "Staged" }), { dir });
    expect(settleTaskResumePacket("thread-1", { dir })?.asks?.slice(-2)).toEqual(filed);
  });

  it.each(["lost stage", "failed save", "settled stage"])("recovers the right suffix after a same-time %s", (mode) => {
    const prefix = "x".repeat(80);
    const a = prefix + "a";
    const b = prefix + "b";
    const change = (book: TaskResumePacket, ask: string, id?: string) => {
      const result = mergeTaskAsks(book, [{ ask, id, status: "open" }], 100);
      if ("error" in result) throw new Error(result.error);
      return { ...book, asks: result.asks, lastAskId: result.lastAskId };
    };
    const original = writeTaskResumePacket(change(packet(), a), { dir });
    const renamed = change(original, b, "A1");
    const path = join(dir, "thread-1.json");
    const raw = readFileSync(path, "utf8");
    if (mode === "failed save") {
      const write = atomic.writeFileAtomic;
      vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, ...args) => {
        if (file === path) throw new Error("interrupted save");
        write(file, ...args);
      });
      expect(() => writeTaskResumePacket(renamed, { dir })).toThrow("interrupted save");
    } else {
      stageTaskResumePacket(renamed, { dir });
      expect(readFileSync(path + ".staged", "utf8").slice(65)).toBe(raw);
      expect(readTaskResumePacket("thread-1", { dir })).toEqual(renamed);
      if (mode === "lost stage") rmSync(path + ".staged");
      else expect(settleTaskResumePacket("thread-1", { dir })).toEqual(renamed);
    }
    const restored = readTaskResumePacket("thread-1", { dir })!;
    expect(readFileSync(path, "utf8")).toBe(raw);
    const settled = mode === "settled stage";
    expect(restored).toEqual(settled ? renamed : original);
    expect(change(restored, settled ? b : a).lastAskId).toBe(1);
    expect(change(restored, settled ? a : b).lastAskId).toBe(2);
  });

  describe("read failures", () => {
    const a = "x".repeat(80) + "a";
    const b = "x".repeat(80) + "b";
    const change = (book: TaskResumePacket, ask: string, ref: string, now: number, id?: string) => {
      const result = mergeTaskAsks(book, [{ ask, id, ref, status: "open" }], now);
      if ("error" in result) throw new Error(result.error);
      return { ...book, asks: result.asks, lastAskId: result.lastAskId, updatedAt: now };
    };
    const target = (book: TaskResumePacket, ask: string) => {
      const result = mergeTaskAsks(book, [{ ask, ref: "job-3", status: "done" }], 400);
      if ("error" in result) throw new Error(result.error);
      return result.asks.find((row) => row.status === "done")?.id;
    };
    const outcome = (book: TaskResumePacket | null) => book && [book.asks?.[0].ref, target(book, a), target(book, b)];
    let faultCalls = 0;
    // a busy code keeps failing for `times` calls: one short hold, or a hold that outlasts the read's retries
    const failRead = (file: string, nth: number, code: string, run: () => unknown, { call = "readFileSync", times = 1 }: { call?: "readFileSync" | "lstatSync"; times?: number } = {}) => {
      const read = fs[call] as (...args: unknown[]) => unknown;
      let calls = 0;
      let error: unknown;
      const fault = vi.spyOn(fs, call).mockImplementation(((path: string, ...rest: unknown[]) => {
        if (path === file && ++calls >= nth && calls < nth + times) throw Object.assign(new Error(`${code}: read failed`), { code });
        return read(path, ...rest);
      }) as never);
      syncBuiltinESMExports();
      try {
        run();
      } catch (caught) {
        error = caught;
      } finally {
        fault.mockRestore();
        syncBuiltinESMExports();
      }
      expect(calls, "the injected read ran").toBeGreaterThanOrEqual(nth);
      faultCalls = calls;
      return error;
    };
    const saved = () => join(dir, "thread-1.json");

    it.each([
      ["readFileSync", "EBUSY", 0], ["readFileSync", "EBUSY", 1], ["readFileSync", "EIO", 0], ["readFileSync", "EIO", 1],
      ["lstatSync", "EBUSY", 0], ["lstatSync", "EIO", 0], ["lstatSync", "EIO", 1],
    ] as const)("keeps the saved identity when %s of the saved record fails while staging (%s, +%i ms)", (call, code, delta) => {
      const original = writeTaskResumePacket(change(packet(), a, "job-1", 100), { dir });
      const raw = readFileSync(saved(), "utf8");
      const error = failRead(saved(), 1, code, () => stageTaskResumePacket(change(original, b, "job-2", 100 + delta, "A1"), { dir }), { call, times: Infinity });
      settleTaskResumePacket("thread-1", { dir });
      const restored = readTaskResumePacket("thread-1", { dir });
      expect(outcome(restored)).toEqual(["job-1", "A1", "A2"]);
      expect(restored).toEqual(original);
      expect(readFileSync(saved(), "utf8")).toBe(raw);
      expect(error).toMatchObject({ code });
    });

    it.each([
      ["second stage read", ".json.staged", 2],
      ["first stage read", ".json.staged", 1],
      ["sidecar read", ".promises.json", 1],
      ["second saved read", ".json", 2],
    ] as const)("keeps a valid stage and its marks together when its %s fails during settlement", (_, end, nth) => {
      for (const delta of [0, 1]) {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir);
        const original = writeTaskResumePacket(change(packet(), a, "job-1", 100), { dir });
        const renamed = stageTaskResumePacket(change(original, b, "job-2", 100 + delta, "A1"), { dir });
        const error = failRead(join(dir, "thread-1" + end), nth, "EIO", () => settleTaskResumePacket("thread-1", { dir }));
        expect(outcome(readTaskResumePacket("thread-1", { dir })), `+${delta} ms`).toEqual(["job-2", "A2", "A1"]);
        expect(error).toMatchObject({ code: "EIO" });
        expect(settleTaskResumePacket("thread-1", { dir })).toEqual(renamed);
        expect(readTaskResumePacket("thread-1", { dir })).toEqual(renamed);
      }
    });

    it.each([
      ["first saved read", "readFileSync", ".json", 1, true],
      ["first stage stat", "lstatSync", ".json.staged", 1, true],
      ["marks read before the main write", "readFileSync", ".promises.json", 2, true],
      ["marks read after the main write", "readFileSync", ".promises.json", 3, false],
    ] as const)("keeps a valid stage and its marks together when its %s fails during settlement", (_, call, end, nth, beforeWrite) => {
      for (const delta of [0, 1]) {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir);
        const original = writeTaskResumePacket(change(packet(), a, "job-1", 100), { dir });
        const renamed = stageTaskResumePacket(change(original, b, "job-2", 100 + delta, "A1"), { dir });
        let settled: unknown;
        const error = failRead(join(dir, "thread-1" + end), nth, "EIO", () => (settled = settleTaskResumePacket("thread-1", { dir })), { call });
        expect(outcome(readTaskResumePacket("thread-1", { dir })), `+${delta} ms`).toEqual(["job-2", "A2", "A1"]);
        // a fault after the main write is cleanup: the record and its versioned marks landed, so the save stands
        if (beforeWrite) expect(error).toMatchObject({ code: "EIO" });
        else expect([error, settled]).toEqual([undefined, renamed]);
        // after the main write the stage no longer matches and is dropped, not committed again
        expect(settleTaskResumePacket("thread-1", { dir })).toEqual(beforeWrite ? renamed : null);
        expect(readTaskResumePacket("thread-1", { dir })).toEqual(renamed);
        expect(existsSync(join(dir, "thread-1.json.staged"))).toBe(false);
      }
    });

    it.each([
      ["readFileSync", "EBUSY"], ["readFileSync", "EPERM"], ["lstatSync", "EBUSY"], ["lstatSync", "EPERM"],
    ] as const)("reads, stages and settles through a short hold when %s answers %s", (call, code) => {
      const original = writeTaskResumePacket(change(packet(), a, "job-1", 100), { dir });
      let read: unknown;
      expect(failRead(saved(), 1, code, () => (read = readTaskResumePacket("thread-1", { dir })), { call, times: 3 })).toBeUndefined();
      expect(read).toEqual(original);
      let renamed: unknown;
      expect(failRead(saved(), 1, code, () => (renamed = stageTaskResumePacket(change(original, b, "job-2", 100, "A1"), { dir })), { call, times: 3 })).toBeUndefined();
      expect(failRead(saved(), 1, code, () => settleTaskResumePacket("thread-1", { dir }), { call, times: 3 })).toBeUndefined();
      expect(readTaskResumePacket("thread-1", { dir })).toEqual(renamed);
      expect(outcome(readTaskResumePacket("thread-1", { dir }))).toEqual(["job-2", "A2", "A1"]);
    });

    it("gives up on a read that stays busy and never takes it for a missing record", () => {
      writeTaskResumePacket(change(packet(), a, "job-1", 100), { dir });
      expect(failRead(saved(), 1, "EBUSY", () => readTaskResumePacket("thread-1", { dir }), { times: Infinity })).toMatchObject({ code: "EBUSY" });
      expect(faultCalls, "the same six tries as a busy rename").toBe(6);
    });

    it.each([
      ["write", writeTaskResumePacket],
      ["stage", stageTaskResumePacket],
    ] as const)("restores the saved version when its exact plain text is given back on %s over a different stage", (_, save) => {
      const original = writeTaskResumePacket(change(packet(), a, "job-1", 100), { dir });
      const plain = JSON.parse(readFileSync(saved(), "utf8"));
      stageTaskResumePacket(change(original, b, "job-2", 100, "A1"), { dir });
      expect(outcome(save(plain, { dir }))).toEqual(["job-1", "A1", "A2"]);
      expect(outcome(readTaskResumePacket("thread-1", { dir }))).toEqual(["job-1", "A1", "A2"]);
      expect(readTaskResumePacket("thread-1", { dir })).toEqual(original);
    });
  });

  it.each([
    ["write", writeTaskResumePacket],
    ["stage", stageTaskResumePacket],
  ] as const)("returns plain rewrites with their saved identities on %s", (_, save) => {
    const titles = ["a", "b"].map((end) => "x".repeat(80) + end);
    const updates = titles.map((ask) => ({ ask, status: "open" as const }));
    const added = mergeTaskAsks(undefined, updates, 100);
    if ("error" in added) throw new Error(added.error);
    writeTaskResumePacket(packet({ asks: added.asks, lastAskId: added.lastAskId }), { dir });
    const plain = JSON.parse(readFileSync(join(dir, "thread-1.json"), "utf8"));
    const saved = save({ ...plain, nextAction: "Review" }, { dir });
    expect(saved).toEqual(readTaskResumePacket("thread-1", { dir }));
    expect(mergeTaskAsks(saved, updates.toReversed(), 101)).toMatchObject({ lastAskId: 2 });
  });

  it("keeps an identical stage readable if its final marks cannot be committed", () => {
    const original = { ...asks[0], ask: "x".repeat(79) + "…", matchKey: "a".repeat(64) };
    const edited = { ...original, matchKey: "b".repeat(64) };
    writeTaskResumePacket(packet({ asks: [original] }), { dir });
    stageTaskResumePacket(packet({ asks: [edited] }), { dir });
    const write = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, ...args) => {
      if (file.endsWith(".promises.json")) throw new Error("marks unavailable");
      write(file, ...args);
    });
    expect(() => settleTaskResumePacket("thread-1", { dir })).toThrow("marks unavailable");
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual([edited]);
  });

  it("keeps the new identity if a save lands before the marks are pruned", () => {
    const original = { ...asks[0], ask: "x".repeat(79) + "…", matchKey: "a".repeat(64) };
    const edited = { ...original, ref: "job-2", matchKey: "b".repeat(64) };
    writeTaskResumePacket(packet({ asks: [original] }), { dir });
    const write = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, ...args) => {
      write(file, ...args);
      if (file === join(dir, "thread-1.json")) throw new Error("after rename");
    });
    expect(() => writeTaskResumePacket(packet({ asks: [edited] }), { dir })).toThrow("after rename");
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual([edited]);
  });

  it("keeps clipped identities beside the packet and separate across staged edits", () => {
    const original = { ...asks[0], ask: "x".repeat(79) + "…", matchKey: "a".repeat(64) };
    const edited = { ...original, changedAt: 300, matchKey: "b".repeat(64) };
    const promise = { ...asks[1], kind: "promise" as const, key: "c".repeat(64) };
    const path = join(dir, "thread-1.json");
    const marks = join(dir, "thread-1.promises.json");
    writeTaskResumePacket(packet({ asks: [original, promise] }), { dir });
    const plain = JSON.parse(readFileSync(path, "utf8"));
    expect(plain.asks[0]).not.toHaveProperty("matchKey");
    expect(plain.asks[1]).not.toHaveProperty("key");
    const oldMark = z.union([z.number(), z.object({ at: z.number(), key: z.string().length(64), promise: z.literal(true).optional() }).strict()]);
    expect(z.record(z.string(), oldMark).safeParse(JSON.parse(readFileSync(marks, "utf8"))).success).toBe(true);
    const read = () => readTaskResumePacket("thread-1", { dir })?.asks;
    const returned = writeTaskResumePacket({ ...plain, nextAction: "Keep working" }, { dir });
    expect(returned.asks).toEqual([original, promise]);
    expect(read()).toEqual([original, promise]);
    stageTaskResumePacket(packet({ asks: [edited, promise] }), { dir });
    expect(read()).toEqual([edited, promise]);
    rmSync(path + ".staged");
    expect(read()).toEqual([original, promise]);
    stageTaskResumePacket(packet({ asks: [edited, promise] }), { dir });
    expect(settleTaskResumePacket("thread-1", { dir })?.asks).toEqual([edited, promise]);
    expect(readFileSync(marks, "utf8")).not.toContain(original.matchKey);
    const renamed = { ...asks[0], changedAt: edited.changedAt };
    writeTaskResumePacket(packet({ asks: [renamed, promise] }), { dir });
    expect(read()).toEqual([renamed, promise]);
    expect(readFileSync(marks, "utf8")).not.toContain(edited.matchKey);
  });

  it("keeps an ask's parts beside the record, so an older build still reads it, and drops them with the ask", () => {
    const bundled: TaskAsk = { id: "A4", ask: "Card swipe: tall state + smooth release", status: "open", until: 1_800_000_000_000, at: 130, changedAt: 140, parts: [
      { ask: "Card swipe: tall state", status: "open", until: 1_800_000_000_000, changedAt: 140 },
      { ask: "smooth release", status: "done", ref: "PR #2394", changedAt: 140 },
    ] };
    expect(writeTaskResumePacket(packet({ asks: [...asks, bundled] }), { dir }).asks).toEqual([...asks, bundled]);
    const raw = JSON.parse(readFileSync(join(dir, "thread-1.json"), "utf8"));
    // dbaa3b1c0's reader: strict asks with no parts
    expect(() => z.array(taskAskSchema.omit({ parts: true }).strict()).parse(raw.asks)).not.toThrow();
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual([...asks, bundled]);
    stageTaskResumePacket(packet({ asks: [...asks, bundled], nextAction: "Staged" }), { dir });
    expect(settleTaskResumePacket("thread-1", { dir })?.asks?.at(-1)).toEqual(bundled);
    writeFileSync(join(dir, "thread-1.json"), JSON.stringify({ ...raw, nextAction: "Saved by an older build" }));
    expect(readTaskResumePacket("thread-1", { dir })?.asks?.at(-1)).toEqual(bundled);
    writeTaskResumePacket(packet({ asks: [{ ...bundled, id: "A5", at: 150 }] }), { dir });
    expect(JSON.parse(readFileSync(join(dir, "thread-1.parts.json"), "utf8"))).toEqual({ A5: { at: 150, parts: bundled.parts } });
    expect(deleteTaskResumePacket("thread-1", { dir })).toBe(true);
    expect(existsSync(join(dir, "thread-1.parts.json"))).toBe(false);
  });

  it("keeps every ask's parts that parse when one entry does not, and keeps a damaged parts file aside before a save replaces it", () => {
    const owed = (id: string, at: number, parts: TaskAsk["parts"]): TaskAsk => ({ id, ask: "Tall card + smooth release", status: "building", at, changedAt: at, parts });
    const first = owed("A1", 130, [{ ask: "Tall card", status: "done", ref: "PR #2", changedAt: 140 }, { ask: "smooth release", status: "building", changedAt: 140 }]);
    const second = owed("A2", 150, [{ ask: "Tall card", status: "building", changedAt: 160 }, { ask: "smooth release", status: "declined", changedAt: 160 }]);
    const aside = (name: string) => readdirSync(dir).filter((item) => item.startsWith(`${name}.unreadable-`)).map((item) => readFileSync(join(dir, item), "utf8"));
    writeTaskResumePacket(packet({ asks: [first, second] }), { dir });
    const file = join(dir, "thread-1.parts.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // a later build's field on a part keeps the entry, its status and its ref
    writeFileSync(file, JSON.stringify({ ...stored, A2: { ...stored.A2, parts: [{ ...stored.A2.parts[0], by: "later" }, stored.A2.parts[1]] } }));
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual([first, second]);
    expect(errors).not.toHaveBeenCalled();
    const bad = JSON.stringify({ ...stored, A2: { ...stored.A2, parts: [{ ...stored.A2.parts[0], status: "shipped" }, stored.A2.parts[1]] } });
    writeFileSync(file, bad);
    const read = readTaskResumePacket("thread-1", { dir })!;
    expect(read.asks?.[0]).toEqual(first);
    expect(read.asks?.[1]).not.toHaveProperty("parts");
    expect(errors).toHaveBeenCalledTimes(1);
    writeTaskResumePacket({ ...read, nextAction: "Saved after the damage" }, { dir });
    expect(aside("thread-1.parts.json")).toEqual([bad]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ A1: stored.A1 });

    writeTaskResumePacket(packet({ threadId: "thread-2", asks: [first, second] }), { dir });
    const cutFile = join(dir, "thread-2.parts.json");
    const cut = readFileSync(cutFile, "utf8").slice(0, -5);
    writeFileSync(cutFile, cut);
    errors.mockClear();
    expect(readTaskResumePacket("thread-2", { dir })?.asks?.map((item) => item.parts)).toEqual([undefined, undefined]);
    expect(errors).toHaveBeenCalledTimes(1);
    writeTaskResumePacket(packet({ threadId: "thread-2", asks: [first, second] }), { dir });
    expect(aside("thread-2.parts.json")).toEqual([cut]);
    expect(readTaskResumePacket("thread-2", { dir })?.asks).toEqual([first, second]);
  });

  it("keeps a damaged parts file's readable entries when the save that keeps it aside fails to write", () => {
    const owed = (id: string, at: number): TaskAsk => ({ id, ask: "Tall card + smooth release", status: "building", at, changedAt: at, parts: [{ ask: "Tall card", status: "building", changedAt: at }, { ask: "smooth release", status: "building", changedAt: at }] });
    const [first, second] = [owed("A1", 130), owed("A2", 150)];
    writeTaskResumePacket(packet({ asks: [first, second] }), { dir });
    const file = join(dir, "thread-1.parts.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    const bad = JSON.stringify({ ...stored, A2: { ...stored.A2, parts: "shipped" } });
    writeFileSync(file, bad);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const read = readTaskResumePacket("thread-1", { dir })!;
    const real = atomic.writeFileAtomic;
    const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, ...rest) => {
      if (String(path).endsWith(".parts.json")) throw new Error("disk full");
      return real(path, ...rest);
    });
    expect(() => writeTaskResumePacket({ ...read, nextAction: "Saved after the damage" }, { dir })).toThrow("disk full");
    write.mockRestore();
    expect(readTaskResumePacket("thread-1", { dir })?.asks?.[0]).toEqual(first);
    expect(readdirSync(dir).filter((item) => item.startsWith("thread-1.parts.json.unreadable-")).map((item) => readFileSync(join(dir, item), "utf8"))).toEqual([bad]);
    writeTaskResumePacket({ ...read, nextAction: "Saved after the damage" }, { dir });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ A1: stored.A1 });
  });

  it("keeps every promise and key mark that parses when one does not, and keeps a damaged marks file aside before a save replaces it", () => {
    const promise: TaskAsk = { id: "A5", ask: "I'll update the file src/Header.ts.", status: "open", kind: "promise", key: "b".repeat(64), at: 130, changedAt: 130 };
    const keyed: TaskAsk = { id: "A6", ask: "Can you ship it?", status: "open", key: "c".repeat(64), at: 140, changedAt: 140 };
    writeTaskResumePacket(packet({ asks: [promise, keyed] }), { dir });
    const file = join(dir, "thread-1.promises.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(file, JSON.stringify({ ...stored, A6: { ...stored.A6, by: "later" } }));
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual([promise, keyed]);
    expect(errors).not.toHaveBeenCalled();
    const bad = JSON.stringify({ ...stored, A6: { ...stored.A6, key: "not a key" } });
    writeFileSync(file, bad);
    const read = readTaskResumePacket("thread-1", { dir })!;
    const { key: _lost, ...plain } = keyed;
    expect(read.asks).toEqual([promise, plain]);
    expect(errors).toHaveBeenCalledTimes(1);
    writeTaskResumePacket({ ...read, nextAction: "Saved after the damage" }, { dir });
    expect(readdirSync(dir).filter((item) => item.startsWith("thread-1.promises.json.unreadable-")).map((item) => readFileSync(join(dir, item), "utf8"))).toEqual([bad]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ A5: stored.A5 });
  });

  it("keeps the saved record's promise and key marks until the record replacing it is on disk", () => {
    const filed: TaskAsk = { id: "A5", ask: "I'll update the file src/Header.ts.", status: "open", kind: "promise", key: "b".repeat(64), at: 130, changedAt: 130 };
    writeTaskResumePacket(packet({ asks: [...asks, filed] }), { dir });
    const real = atomic.writeFileAtomic;
    const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, ...rest) => {
      if (String(path).endsWith("thread-1.json")) throw new Error("disk full");
      return real(path, ...rest);
    });
    expect(() => writeTaskResumePacket(packet({ asks }), { dir })).toThrow("disk full");
    write.mockRestore();
    expect(readTaskResumePacket("thread-1", { dir })?.asks?.at(-1), "a failed write").toEqual(filed);
    stageTaskResumePacket(packet({ asks }), { dir });
    rmSync(join(dir, "thread-1.json.staged"));
    expect(readTaskResumePacket("thread-1", { dir })?.asks?.at(-1), "a stage that never landed").toEqual(filed);
    writeTaskResumePacket(packet({ asks }), { dir });
    const marks = readdirSync(dir).filter((name) => name.endsWith(".promises.json")).map((name) => readFileSync(join(dir, name), "utf8")).join("");
    expect(marks, "the committed record's own marks only").not.toContain("A5");
  });

  it("loads a record saved with an ask due time and wake id, asks and plan intact", () => {
    const old = [{ id: "A1", ask: "Send the brief", status: "open" as const, due: 1_800_000_000_000, wake: "wake-1", at: 100, changedAt: 100 }];
    writeFileSync(join(dir, "thread-1.json"), JSON.stringify(packet({ asks: old })));
    const loaded = readTaskResumePacket("thread-1", { dir });
    expect(loaded?.asks).toEqual(old);
    expect(loaded?.plan).toEqual(packet().plan);
  });

  it("drops closed asks first to fit 16 KiB beside the open ones and never an open one", () => {
    const many = Array.from({ length: 40 }, (_, index): TaskAsk => ({
      id: `A${index + 1}`,
      ask: `${index}:${"가".repeat(70)}`,
      status: index % 2 ? "open" : "done",
      ref: "r".repeat(80),
      at: index,
      changedAt: index,
    }));
    const completed = Array.from({ length: 30 }, (_, index) => ({ note: `${index}:${"x".repeat(250)}`, at: index }));

    const saved = writeTaskResumePacket(packet({ asks: many, completed }), { dir });

    const rest = { ...saved, asks: saved.asks?.filter((ask) => ask.status !== "open") };
    expect(Buffer.byteLength(JSON.stringify(rest, null, 2), "utf8")).toBeLessThanOrEqual(TASK_STATE_MAX_BYTES);
    const dropped = many.filter((ask) => !saved.asks?.some((kept) => kept.id === ask.id));
    expect(dropped.length).toBeGreaterThan(0);
    expect(dropped).toEqual(many.filter((ask) => ask.status === "done").slice(0, dropped.length));
    expect(saved.completed.length).toBeGreaterThan(0);
  });

  it("saves and reads back 100 open asks past the 16 KiB budget", () => {
    const open = Array.from({ length: 100 }, (_, index): TaskAsk => ({
      id: `A${index + 1}`, ask: `${index}:${"가".repeat(70)}`, status: "open", ref: "r".repeat(80), at: index, changedAt: index,
    }));

    const saved = writeTaskResumePacket(packet({ asks: open }), { dir });

    expect(statSync(join(dir, "thread-1.json")).size).toBeGreaterThan(TASK_STATE_MAX_BYTES);
    expect(saved.asks).toEqual(open);
    expect(readTaskResumePacket("thread-1", { dir })?.asks).toEqual(open);
  });

  it("keeps the highest ask id across saves after that ask is gone", () => {
    const top: TaskAsk = { id: "A7", ask: "old", status: "done", at: 1, changedAt: 1 };
    expect(writeTaskResumePacket(packet({ asks: [top] }), { dir }).lastAskId).toBe(7);
    writeTaskResumePacket({ ...readTaskResumePacket("thread-1", { dir })!, asks: [] }, { dir });
    expect(readTaskResumePacket("thread-1", { dir })?.lastAskId).toBe(7);
  });

  it("replaces an old packet without leaving temporary files", () => {
    writeTaskResumePacket(packet(), { dir });
    writeTaskResumePacket(packet({ nextAction: "Publish after approval" }), { dir });

    expect(readTaskResumePacket("thread-1", { dir })?.nextAction).toBe("Publish after approval");
    writeTaskResumePacket(packet({ nextAction: "" }), { dir });
    expect(readTaskResumePacket("thread-1", { dir })?.nextAction).toBe("");
    expect(existsSync(join(dir, "thread-1.json"))).toBe(true);
    expect(readFileSync(join(dir, "thread-1.json"), "utf8")).not.toContain("Finish the comparison table");
  });

  it("stages a send's record with no fsync and reads it back", () => {
    const before = writeTaskResumePacket(packet(), { dir });
    const write = vi.spyOn(atomic, "writeFileAtomic");

    const staged = stageTaskResumePacket(packet({ instructionId: "message-2", updatedAt: 300 }), { dir });

    expect(write).not.toHaveBeenCalled();
    expect(readTaskResumePacket("thread-1", { dir })).toEqual(staged);
    expect(JSON.parse(readFileSync(join(dir, "thread-1.json"), "utf8"))).toEqual(before);
  });

  it("stages the same file text a direct write saves", () => {
    const next = packet({ goal: "Use token=abcdefgh12345678 to prepare the brief", updatedAt: 300 });
    const direct = mkdtempSync(join(tmpdir(), "orbit-task-state-"));
    try {
      expect(stageTaskResumePacket(next, { dir })).toEqual(writeTaskResumePacket(next, { dir: direct }));
      expect(readFileSync(join(dir, "thread-1.json.staged"), "utf8").slice(65)).toBe(readFileSync(join(direct, "thread-1.json"), "utf8"));
    } finally {
      rmSync(direct, { recursive: true, force: true });
    }
  });

  it("settles a staged record into the saved file once", () => {
    writeTaskResumePacket(packet(), { dir });
    const staged = stageTaskResumePacket(packet({ instructionId: "message-2", updatedAt: 300 }), { dir });
    const write = vi.spyOn(atomic, "writeFileAtomic");

    settleTaskResumePacket("thread-1", { dir });
    settleTaskResumePacket("thread-1", { dir });

    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(join(dir, "thread-1.json"), "utf8"))).toEqual(staged);
    expect(existsSync(join(dir, "thread-1.json.staged"))).toBe(false);
  });

  it("settles a staged record stamped before the saved one", () => {
    writeTaskResumePacket(packet({ updatedAt: 500 }), { dir });
    const staged = stageTaskResumePacket(packet({ instructionId: "message-2", updatedAt: 300 }), { dir });

    expect(readTaskResumePacket("thread-1", { dir })).toEqual(staged);
    settleTaskResumePacket("thread-1", { dir });
    expect(JSON.parse(readFileSync(join(dir, "thread-1.json"), "utf8"))).toEqual(staged);
  });

  it.each([
    ["torn", (text: string) => text.slice(0, 200)],
    ["one a later save could not remove", (text: string) => text],
  ])("keeps the saved record when the staged one is %s", (label, leftover) => {
    const path = join(dir, "thread-1.json.staged");
    let saved = writeTaskResumePacket(packet(), { dir });
    stageTaskResumePacket(packet({ nextAction: "staged", updatedAt: 900 }), { dir });
    const text = leftover(readFileSync(path, "utf8"));
    if (label !== "torn") saved = writeTaskResumePacket(packet({ nextAction: "written", updatedAt: 300 }), { dir });
    writeFileSync(path, text);

    expect(readTaskResumePacket("thread-1", { dir })).toEqual(saved);
    settleTaskResumePacket("thread-1", { dir });
    expect(JSON.parse(readFileSync(join(dir, "thread-1.json"), "utf8"))).toEqual(saved);
    expect(existsSync(path)).toBe(false);
  });

  it("drops a staged record on the next write and on delete", () => {
    stageTaskResumePacket(packet({ nextAction: "staged", updatedAt: 300 }), { dir });
    const saved = writeTaskResumePacket(packet({ nextAction: "written" }), { dir });
    expect(readTaskResumePacket("thread-1", { dir })).toEqual(saved);
    expect(existsSync(join(dir, "thread-1.json.staged"))).toBe(false);

    stageTaskResumePacket(packet({ nextAction: "staged", updatedAt: 300 }), { dir });
    expect(deleteTaskResumePacket("thread-1", { dir })).toBe(true);
    expect(readTaskResumePacket("thread-1", { dir })).toBeNull();
  });

  it("treats unknown versions and malformed files as absent without deleting them", () => {
    const path = join(dir, "thread-1.json");
    writeFileSync(path, JSON.stringify({ v: 2, threadId: "thread-1" }));
    const unknown = readFileSync(path, "utf8");

    expect(readTaskResumePacket("thread-1", { dir })).toBeNull();
    expect(readFileSync(path, "utf8")).toBe(unknown);

    writeFileSync(path, "not json");
    expect(readTaskResumePacket("thread-1", { dir })).toBeNull();
    expect(readFileSync(path, "utf8")).toBe("not json");
  });

  it("ignores oversized and symbolic-link records", () => {
    const path = join(dir, "thread-1.json");
    writeFileSync(path, "x".repeat(TASK_STATE_MAX_BYTES + 1));
    expect(readTaskResumePacket("thread-1", { dir })).toBeNull();

    if (process.platform !== "win32") {
      const target = join(dir, "target.json");
      writeFileSync(target, JSON.stringify(packet()));
      rmSync(path);
      symlinkSync(target, path);
      expect(readTaskResumePacket("thread-1", { dir })).toBeNull();
    }
  });

  it("deletes only a valid task sidecar", () => {
    writeTaskResumePacket(packet(), { dir });

    expect(deleteTaskResumePacket("thread-1", { dir })).toBe(true);
    expect(deleteTaskResumePacket("thread-1", { dir })).toBe(false);
    expect(() => deleteTaskResumePacket("../outside", { dir })).toThrow("invalid task thread id");
  });

  it.skipIf(process.platform === "win32")("writes private file permissions", () => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "thread-1.json");
    writeFileSync(path, "old");
    chmodSync(path, 0o644);

    writeTaskResumePacket(packet(), { dir });

    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("task state update", () => {
  it("clears a next action when the update sends an empty string", () => {
    const empty = taskStateUpdateSchema([]).safeParse({
      fromBotId: "bot-1",
      fromThreadId: "thread-1",
      next_action: "",
    });
    expect(empty.success).toBe(true);
    if (!empty.success) return;
    const settled = packet({
      instructionId: "message-2",
      settledInstructionId: "message-2",
      nextAction: "Run the full export",
      nextActionInstructionId: "message-1",
      flushReason: "turn-end",
    });
    assignTaskNextAction(settled, empty.data.next_action ?? "");
    expect(settled.nextAction).toBe("");
    expect(settled.nextActionInstructionId).toBeUndefined();
    expect(isCompletedTaskRecord(settled)).toBe(true);

    const spaces = taskStateUpdateSchema([]).safeParse({
      fromBotId: "bot-1",
      fromThreadId: "thread-1",
      next_action: "   ",
    });
    expect(spaces.success).toBe(false);

    const padded = taskStateUpdateSchema([]).safeParse({
      fromBotId: "bot-1",
      fromThreadId: "thread-1",
      next_action: "  Verify citations  ",
    });
    expect(padded.success).toBe(true);
    if (padded.success) expect(padded.data.next_action).toBe("Verify citations");
  });
});

describe("task state asks update", () => {
  const parse = (body: Record<string, unknown>, clipped: string[] = []) =>
    taskStateUpdateSchema(clipped).safeParse({ fromBotId: "bot-1", fromThreadId: "thread-1", ...body });

  it("accepts asks alone, trims refs and clips long words", () => {
    const clipped: string[] = [];
    const parsed = parse({
      asks: [
        { ask: `Review ${"the picker ".repeat(10)}`, status: "waiting-for-user", ref: " PR #1348 " },
        { id: "A2", status: "done" },
      ],
    }, clipped);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.asks?.[0]?.ask?.length).toBeLessThanOrEqual(80);
    expect(parsed.data.asks?.[0]?.ref).toBe("PR #1348");
    expect(parsed.data.asks?.[1]).toEqual({ id: "A2", status: "done" });
    expect(clipped).toEqual(["asks.0.ask (116 > 80)"]);
  });

  it("derives clipped ask identities from the full words and rejects caller keys", () => {
    const prefix = "x".repeat(80);
    const update = { ask: prefix + "a", status: "open" };
    const parsed = parse({ asks: [update, { ...update, ask: prefix + "b" }, { ...update, ask: prefix }] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const [first, second, short] = parsed.data.asks!;
    expect(first.ask).toBe(second.ask);
    expect(first.matchKey).toMatch(/^[0-9a-f]{64}$/);
    expect(second.matchKey).not.toBe(first.matchKey);
    expect(short).toEqual({ ask: prefix, status: "open" });
    for (const field of ["key", "matchKey"]) {
      expect(parse({ asks: [{ ...update, [field]: "a".repeat(64) }] }).success).toBe(false);
    }
  });

  it("takes parked with an until date", () => {
    const parsed = parse({ asks: [{ id: "A1", status: "parked", until: " 2026-12-01 " }] });
    expect(parsed.success && parsed.data.asks).toEqual([{ id: "A1", status: "parked", until: "2026-12-01" }]);
  });

  it("rejects an unknown status and names asks among the allowed fields", () => {
    const parsed = parse({ asks: [{ ask: "Fix login", status: "pending" }] });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(taskStateUpdateError(parsed.error)).toContain("allowed: goal, plan, completed_note, next_action, blockers, artifacts, asks.");
  });
});

describe("taskStateUpdateError", () => {
  const schema = z.object({
    goal: z.string().optional(),
    plan: z.array(z.object({ step: z.string().min(1) }).strict()).optional(),
  }).strict();
  const error = (body: unknown) => {
    const parsed = schema.safeParse(body);
    if (parsed.success) throw new Error("expected a parse failure");
    return taskStateUpdateError(parsed.error);
  };

  it("names an unknown field and the allowed ones", () => {
    const text = error({ goal: "ship", notes: "x" });
    expect(text).toContain("unknown field notes");
    expect(text).toContain("allowed: goal, plan, completed_note, next_action, blockers, artifacts");
  });

  it("names the failing path", () => {
    expect(error({ plan: "step one" })).toMatch(/: plan: /);
    expect(error({ plan: [{ step: "" }] })).toMatch(/: plan\.0\.step: /);
  });

  it("bounds the detail length", () => {
    const text = error({ ["x".repeat(1000)]: 1 });
    expect(text.length).toBeLessThan(400);
  });

  it("names the field, its limit and the length sent", () => {
    const schema = z.object({
      goal: z.string().max(500).optional(),
      plan: z.array(z.object({ step: z.string().max(200) }).strict()).max(20).optional(),
    }).strict();
    const fail = (body: unknown) => {
      const parsed = schema.safeParse(body);
      if (parsed.success) throw new Error("expected a parse failure");
      return taskStateUpdateError(parsed.error, body);
    };
    const goal = "x".repeat(501);
    expect(fail({ goal })).toContain("goal: 501 characters, limit 500");
    const plan = Array.from({ length: 21 }, () => ({ step: "a" }));
    expect(fail({ plan })).toContain("plan: 21 items, limit 20");
    expect(fail({ plan: [{ step: "y".repeat(201) }] })).toContain("plan.0.step: 201 characters, limit 200");
  });

  it("does not count an inherited constructor or toString", () => {
    const schema = z.object({ goal: z.string().max(5) }).strict();
    const parsed = schema.safeParse({ goal: "123456" });
    if (parsed.success) throw new Error("expected a parse failure");
    const at = (key: string, body: object) => {
      const issue = parsed.error.issues[0];
      if (!issue) throw new Error("expected an issue");
      return taskStateUpdateError(new z.ZodError([{ ...issue, path: [key] }]), body);
    };
    const inherited: object = Object.create({ constructor: "c".repeat(40), toString: "t".repeat(30) });
    expect(at("constructor", inherited)).toContain("constructor: limit 5");
    expect(at("constructor", inherited)).not.toContain("40");
    expect(at("toString", inherited)).toContain("toString: limit 5");
    expect(at("toString", inherited)).not.toContain("30");
    expect(at("constructor", { constructor: "c".repeat(40) })).toContain("constructor: 40 characters, limit 5");
  });
});

describe("task state clipping", () => {
  let cwd: string;
  let outside: string;

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "orbit-task-clip-"));
    cwd = join(root, "task");
    outside = join(root, "outside");
    mkdirSync(join(cwd, "repro"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(cwd, "brief.md"), "x");
    writeFileSync(join(outside, "notes.md"), "x");
  });

  afterEach(() => {
    rmSync(join(cwd, ".."), { recursive: true, force: true });
  });

  type Fields = Omit<z.input<ReturnType<typeof taskStateUpdateSchema>>, "fromBotId" | "fromThreadId">;
  const sized = (length: number) => `${Array.from({ length }, (_, index) => `word${index}`).join(" ").slice(0, length - 1)}x`;

  const submit = (fields: Fields) => {
    const clipped: string[] = [];
    const parsed = taskStateUpdateSchema(clipped).safeParse({ fromBotId: "bot-1", fromThreadId: "thread-1", ...fields });
    if (!parsed.success) return { error: taskStateUpdateError(parsed.error), saved: undefined, clipped, kept: [], dropped: [] };
    return { saved: parsed.data, clipped, ...groundTaskArtifacts(parsed.data.artifacts ?? [], cwd) };
  };
  const rejection = (parsed: z.ZodSafeParseResult<unknown>) => (parsed.success ? "saved" : taskStateUpdateError(parsed.error));

  it("saves a plan step over 200 characters, clipped", () => {
    const plan = Array.from({ length: 13 }, (_, index) => ({ step: index === 12 ? sized(228) : `step ${index}`, status: "pending" as const }));
    const result = submit({ plan });
    expect(result).not.toHaveProperty("error");
    const step = result.saved?.plan?.[12]?.step ?? "";
    expect(step.length).toBeLessThanOrEqual(200);
    expect(step.endsWith("…")).toBe(true);
    expect(result.clipped).toEqual(["plan.12.step (228 > 200)"]);
  });

  it("saves a next action over 300 characters, clipped", () => {
    const result = submit({ next_action: sized(303) });
    expect(result).not.toHaveProperty("error");
    expect(result.saved?.next_action?.length).toBeLessThanOrEqual(300);
    expect(result.saved?.next_action?.endsWith("…")).toBe(true);
    expect(result.clipped).toEqual(["next_action (303 > 300)"]);
  });

  it("saves a completed note over 300 characters, clipped", () => {
    const result = submit({ completed_note: sized(354) });
    expect(result).not.toHaveProperty("error");
    expect(result.saved?.completed_note?.length).toBeLessThanOrEqual(300);
    expect(result.saved?.completed_note?.endsWith("…")).toBe(true);
    expect(result.clipped).toEqual(["completed_note (354 > 300)"]);
  });

  it("drops an artifact outside the task folder and keeps the rest", () => {
    const outsideFile = join(outside, "notes.md");
    const device = "\\\\?\\Z:\\nope\\notes.md";
    const result = submit({
      artifacts: [
        { ref: "brief.md", label: "Brief" },
        { ref: outsideFile, label: "Notes" },
        { ref: join(cwd, "repro"), label: "Repro folder" },
        { ref: device, label: "Device" },
        { ref: join(outside, "gone.md"), label: "Gone" },
      ],
    });
    expect(result).not.toHaveProperty("error");
    expect(result.kept).toEqual([{ ref: realpathSync(join(cwd, "brief.md")), label: "Brief" }]);
    expect(result.dropped).toEqual([outsideFile, join(cwd, "repro"), device, join(outside, "gone.md")]);
  });

  it("keeps a file from any folder on this PC for a bot on Auto, with or without a task folder", () => {
    const elsewhere = join(outside, "notes.md");
    const refs = ["brief.md", elsewhere, outside, "\\\\server\\share\\notes.md", join(outside, "gone.md"), `..${sep}outside${sep}notes.md`];
    const artifacts = refs.map((ref) => ({ ref, label: "L" }));
    const saved = groundTaskArtifacts(artifacts, cwd, true);
    expect(saved.kept.map((item) => item.ref)).toEqual([realpathSync(join(cwd, "brief.md")), realpathSync(elsewhere)]);
    expect(saved.dropped).toEqual(refs.slice(2));
    expect(groundTaskArtifacts(artifacts, "", true).kept.map((item) => item.ref)).toEqual([realpathSync(elsewhere)]);
    expect(taskStateNotice([], [refs[4]!], cwd, true)).toBe(`Dropped artifacts that are not files on this PC: ${refs[4]}.`);
  });

  it.each([[true, 200], [false, 400]])("saves a file without a task folder only for a bot on Auto (%s)", async (autoApprove, code) => {
    const bot = { id: "bot-1", threadId: "thread-1", autoApprove };
    const persistTaskPacket = vi.fn((saved: TaskResumePacket) => saved);
    const routes = createInternalRoutes({
      store: { bot: () => bot, conversationForBot: () => ({ bot }), taskByThread: () => undefined, groupTaskByThread: () => undefined, messagesFor: () => [] },
      taskPacketForWrite: () => packet({ artifacts: [] }), persistTaskPacket, readOnlyTurn: () => false,
    } as unknown as Parameters<typeof createInternalRoutes>[0]);
    const ref = join(outside, "notes.md");
    let status = 0;
    const req = new EventEmitter() as IncomingMessage;
    const pending = routes.taskState(req, { writeHead(value: number) { status = value; }, getHeader() {}, setHeader() {}, end() {} } as unknown as ServerResponse);
    req.emit("data", JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, artifacts: [{ ref, label: "Notes" }] }));
    req.emit("end");
    await pending;
    expect(status).toBe(code);
    expect(persistTaskPacket.mock.calls.flatMap(([saved]) => saved.artifacts)).toEqual(autoApprove ? [{ ref: realpathSync(ref), label: "Notes" }] : []);
  });

  it("saves a mixed update and reports the clip and the drop in one line", () => {
    const missing = join(outside, "gone.md");
    const result = submit({
      completed_note: "n".repeat(354),
      plan: [{ step: "a", status: "done" }, { step: "b".repeat(228), status: "active" }],
      artifacts: [{ ref: "brief.md", label: "Brief" }, { ref: missing, label: "Notes" }],
    });
    expect(result).not.toHaveProperty("error");
    expect(result.kept).toHaveLength(1);
    expect(taskStateNotice(result.clipped, result.dropped, cwd)).toBe(
      `Clipped to fit: plan.1.step (228 > 200), completed_note (354 > 300). Dropped artifacts that are not files inside ${cwd}: ${missing}.`,
    );
  });

  it("gives a clean save no notice", () => {
    const result = submit({ goal: "Ship", artifacts: [{ ref: "brief.md", label: "Brief" }] });
    expect(taskStateNotice(result.clipped, result.dropped, cwd)).toBe("");
  });

  it("clips every length-limited string", () => {
    const result = submit({
      goal: "g".repeat(501),
      blockers: [{ kind: "input", note: "b".repeat(301) }],
      artifacts: [{ ref: "brief.md", label: "l".repeat(201) }],
    });
    expect(result).not.toHaveProperty("error");
    expect(result.clipped).toEqual([
      "goal (501 > 500)",
      "blockers.0.note (301 > 300)",
      "artifacts.0.label (201 > 200)",
    ]);
  });

  it("cuts at a word boundary when one is near and hard when not", () => {
    expect(submit({ goal: `${"a".repeat(480)} ${"b".repeat(60)}` }).saved?.goal).toBe(`${"a".repeat(480)}…`);
    expect(submit({ goal: "c".repeat(900) }).saved?.goal).toBe(`${"c".repeat(499)}…`);
  });

  it("leaves a string at its limit alone and never splits a surrogate pair", () => {
    const exact = submit({ goal: "g".repeat(500) });
    expect(exact.saved?.goal).toBe("g".repeat(500));
    expect(exact.clipped).toEqual([]);
    expect(submit({ goal: `${"a".repeat(498)}😀😀` }).saved?.goal).toBe(`${"a".repeat(498)}…`);
  });

  it("cuts before a drive path instead of inside it", () => {
    const step = "Read C:\\work\\" + "release\\".repeat(23) + "report.md";
    expect(step.length).toBe(206);
    const result = submit({ plan: [{ step, status: "active" }] });
    expect(result.saved?.plan?.[0]?.step).toBe("Read…");
    expect(result.clipped).toEqual(["plan.0.step (206 > 200)"]);
  });

  it("keeps no part of a spaced Windows path cut anywhere inside", () => {
    const path = "C:\\Program Files\\Wink\\resources\\app.asar";
    for (const prefixLen of [160, 170, 180]) {
      const prefix = "p".repeat(prefixLen);
      const result = submit({ plan: [{ step: `${prefix} Open ${path} now`, status: "pending" }] });
      expect(result.saved?.plan?.[0]?.step).toBe(`${prefix} Open…`);
    }
  });

  it("keeps no part of a forward-slash path cut inside", () => {
    const path = "./src/components/" + "sub/".repeat(10) + "ChatView.tsx";
    const prefix = "q".repeat(150);
    const result = submit({ plan: [{ step: `${prefix} see ${path}`, status: "pending" }] });
    expect(result.saved?.plan?.[0]?.step).toBe(`${prefix} see…`);
  });

  it("keeps a path that fits whole before the cut", () => {
    const path = "C:\\Program Files\\Wink\\resources\\app.asar";
    const result = submit({ plan: [{ step: `Open ${path} ${"word ".repeat(50)}`, status: "pending" }] });
    const saved = result.saved?.plan?.[0]?.step ?? "";
    expect(saved).toContain(path);
    expect(saved.endsWith("…")).toBe(true);
  });

  it("clips Korean with no path at a word boundary", () => {
    const result = submit({ next_action: "확인 ".repeat(120) });
    const saved = result.saved?.next_action ?? "";
    expect(saved.length).toBeLessThanOrEqual(300);
    expect(saved.endsWith("…")).toBe(true);
    expect(saved).toContain("확인");
    expect(saved).not.toContain("  ");
  });

  it("drops an over-limit artifact ref whole", () => {
    const ref = "r".repeat(501);
    const result = submit({ artifacts: [{ ref, label: "Brief" }] });
    expect(result).not.toHaveProperty("error");
    expect(result.clipped).toEqual([]);
    expect(result.kept).toEqual([]);
    expect(result.dropped).toEqual([ref]);
    expect(taskStateNotice(result.clipped, result.dropped, cwd)).toBe(
      `Dropped artifacts that are not files inside ${cwd}: ${ref}.`,
    );
  });

  it("still rejects what clipping does not cover", () => {
    const schema = taskStateUpdateSchema([]);
    const ids = { fromBotId: "bot-1", fromThreadId: "thread-1" };
    expect(rejection(schema.safeParse({ ...ids, notes: "x" }))).toContain("unknown field notes");
    expect(rejection(schema.safeParse({ ...ids, goal: "   " }))).toContain("goal");
    expect(rejection(schema.safeParse({ ...ids, plan: [{ step: "", status: "pending" }] }))).toContain("plan.0.step");
    expect(rejection(schema.safeParse({ ...ids, goal: 5 }))).toContain("goal");
    expect(rejection(schema.safeParse({ ...ids, plan: "step one" }))).toContain("plan");
    expect(rejection(schema.safeParse(ids))).toContain("at least one task field is required");
  });

  it("trims long lists with a note instead of refusing the update", () => {
    const clipped: string[] = [];
    const parsed = taskStateUpdateSchema(clipped).safeParse({
      fromBotId: "bot-1",
      fromThreadId: "thread-1",
      plan: Array.from({ length: 25 }, (_, index) => ({ step: `step ${index}`, status: index < 2 ? "active" : "pending" })),
      blockers: Array.from({ length: 12 }, (_, index) => ({ kind: "input", note: `blocker ${index}` })),
      artifacts: Array.from({ length: 22 }, (_, index) => ({ ref: `file-${index}.md`, label: `File ${index}` })),
      asks: Array.from({ length: 30 }, (_, index) => ({ ask: `ask ${index}`, status: "open" })),
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.plan?.map((item) => item.step)).toEqual(Array.from({ length: 20 }, (_, index) => `step ${index}`));
    expect(parsed.data.plan?.filter((item) => item.status === "active")).toHaveLength(1);
    expect(parsed.data.blockers?.[0]?.note).toBe("blocker 2");
    expect(parsed.data.artifacts).toHaveLength(20);
    expect(parsed.data.asks).toHaveLength(30);
    expect(clipped).toEqual(["plan (25 > 20)", "plan (2 active > 1, later ones set to pending)", "blockers (12 > 10)", "artifacts (22 > 20)"]);
  });

  it("keeps every plan step and leaves only the first active one active", () => {
    const clipped: string[] = [];
    const parsed = taskStateUpdateSchema(clipped).safeParse({
      fromBotId: "bot-1",
      fromThreadId: "thread-1",
      plan: [{ step: "a", status: "done" }, { step: "b", status: "active" }, { step: "c", status: "active" }, { step: "d", status: "active" }],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.plan).toEqual([
      { step: "a", status: "done" }, { step: "b", status: "active" }, { step: "c", status: "pending" }, { step: "d", status: "pending" },
    ]);
    expect(clipped).toEqual(["plan (3 active > 1, later ones set to pending)"]);
  });
});
