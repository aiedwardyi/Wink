import { describe, expect, it } from "vitest";

import { buildCompaction, planCompaction, prepareModelContext } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { buildResumeFallback, replayDayLine } from "./turn-context.ts";

const midnight = new Date(2026, 2, 3).getTime();
const row = (id: string, text: string, at: number, role: Message["role"] = "user"): Message => ({ id, text, at, role, kind: "text" });
const chip = (id: string, name: string, at: number): Message => ({ ...row(id, "", at, "bot"), kind: "activity", tool: { name, ok: true } });
const native = { contextWindow: 1_000_000, nativeAt: 90_000, nativePrompt: { last: 200_000 }, taskRecordText: "" };

describe("replay dates", () => {
  it("fits the last 1:1 turn in both compaction paths with tools across midnight", async () => {
    const input = {
      ...native,
      messages: [
        row("u1", "start the harbor log", midnight - 86_400_000),
        row("u2", "here is the log", midnight - 60_000),
        chip("m", "Read", midnight - 1_000),
        chip("t", "Edit", midnight),
        row("b2", "x".repeat(242_702), midnight + 1_000, "bot"),
      ],
      summarize: async () => "SUMMARY\nThe user started a harbor log.",
    };
    const plan = planCompaction(input);
    if (!plan.needed) throw new Error(plan.status);
    const foreground = await prepareModelContext({ ...input, plan });
    const background = await buildCompaction({ ...input, plan });
    expect.soft(foreground).toMatchObject({ status: "ready", budgetTokens: 81_000, estimatedTokens: 80_992 });
    expect(background).toMatchObject({ status: "ready" });
  });

  it("keeps a 1:1 reply with an out-of-range timestamp in a fitting replay", async () => {
    const input = {
      contextWindow: 8_192,
      taskRecordText: "",
      messages: [row("u1", "x".repeat(12_180), midnight - 86_400_000), row("b1", "ok", 8_640_000_000_000_001, "bot"), row("u2", "what happened?", midnight)],
    };
    const prepared = await prepareModelContext(input);
    expect(prepared).toMatchObject({ status: "ready", estimatedTokens: 4_084, compacted: false });
    if (prepared.status !== "ready") throw new Error(prepared.status);
    expect(prepared.transcript[1]).toEqual({ id: "b1", role: "assistant", text: "ok" });
  });

  it("uses a plain boundary label if compaction must cover an invalid timestamp", async () => {
    const prepared = await prepareModelContext({
      contextWindow: 8_192,
      taskRecordText: "",
      messages: [row("u1", "x".repeat(12_222), midnight - 86_400_000), row("b1", "ok", 8_640_000_000_000_001, "bot"), row("u2", "what happened?", midnight)],
      summarize: async () => "SUMMARY\nThe user started a harbor log.",
    });
    expect(prepared).toMatchObject({
      status: "ready",
      compacted: true,
      transcript: [
        { text: expect.stringContaining("Covers the conversation up to an earlier message") },
        { text: "what happened?" },
      ],
    });
  });

  it("skips any timestamp that cannot be formatted as a calendar date", () => {
    for (const time of [undefined, null, "0", Number.NaN, Number.POSITIVE_INFINITY, 8_640_000_000_000_001, 0n]) {
      expect(replayDayLine(time)).toBeUndefined();
    }
  });

  it("keeps a room tool run undated across midnight and dates the next message", async () => {
    const write = chip("c", "Write", midnight);
    delete (write as Partial<Message>).at;
    const ready = await prepareModelContext({
      contextWindow: 8_192,
      taskRecordText: "",
      includeSpeakers: true,
      messages: [row("u", "work Monday", midnight - 60_000), chip("a", "Read", midnight - 1_000), chip("b", "Edit", midnight), write, row("next", "finished Tuesday", midnight + 1_000)],
    });
    expect(ready).toMatchObject({
      status: "ready",
      transcript: [
        { text: "-- Mon, Mar 2, 2026 --\nUser: work Monday" },
        { text: "Bot: [3 tool calls: Read 1, Edit 1, Write 1]" },
        { text: "-- Tue, Mar 3, 2026 --\nUser: finished Tuesday" },
      ],
    });
    if (ready.status !== "ready") throw new Error(ready.status);
    expect(ready.transcript[1]).not.toHaveProperty("day");
  });

  it("keeps the newest message when a rejected native resume falls back to replay", async () => {
    const prepared = await prepareModelContext({
      ...native,
      messages: [row("older", "Please review my decision", midnight - 86_400_000), row("newest", "x".repeat((81_000 - 6) * 3 - 12) + " KEEP-LATEST", midnight)],
      summaryGrace: {
        knownWindow: 1_000_000, requestText: "Continue", fresh: false, rewound: false, recycle: false, local: false,
        nativeAt: 90_000, native: { instanceId: "a", cursor: "s", seed: { instanceId: "a", cursor: "s", compactionId: null }, prompt: undefined },
      },
    });
    if (prepared.status !== "ready") throw new Error(prepared.status);
    expect(prepared.transcript).toHaveLength(1);
    expect(buildResumeFallback({ text: "Continue", transcript: prepared.transcript })).toContain(" KEEP-LATEST");
  });
});
