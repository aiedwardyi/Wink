import { describe, expect, it, vi } from "vitest";

import {
  buildCompaction,
  estimateContextTokens,
  isFallbackSummary,
  planCompaction,
  prepareModelContext,
  repairModelContext,
  repairTarget,
} from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { TYPED_VALUES_HEADER } from "./typed-values.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

const START = Date.parse("2026-12-02T00:35:00+09:00");
const WINDOW = 200_000;
const TURNS = 70;
const TASK = "Goal: pick a desk";

const decision = (stretch: number) => stretch === 1 ? "The study alcove is 158 cm wide." : `Decision for stretch ${stretch}: buy desk DESK-${stretch}.`;

function stretch(index: number): Message[] {
  return Array.from({ length: TURNS }, (_, turn): Message[] => {
    const at = START + ((index - 1) * TURNS + turn) * 120_000;
    return [
      { id: `s${index}u${turn}`, at, role: "user", kind: "text", text: turn ? "tell me more about the options" : "which desk should I get?" },
      { id: `s${index}b${turn}`, at: at + 60_000, role: "bot", kind: "text", text: turn ? "here is more detail about the options" : decision(index) },
    ];
  }).flat();
}

const PAD = "Stretch notes: the user asked about the options and the assistant answered with more detail.";

function onlyNewHistory(prompt: string): string {
  const history = prompt.slice(prompt.lastIndexOf("<new_history>"), prompt.lastIndexOf("</new_history>"));
  const lines = history.match(/The study alcove is 158 cm wide\.|Decision for stretch \d+: [^\n]*/g) ?? ["No decision in this stretch."];
  while (lines.join("\n").length < 1_800) lines.push(PAD);
  return `SUMMARY\n${lines.join("\n")}`;
}

const compactionRow = (id: string, after: Message, compaction: ContextCompactionV1): Message =>
  ({ id, at: after.at + 1, role: "bot", kind: "compaction", parentId: after.id, compaction });

const whole = (index: number) => new RegExp(`\\[Summary part, [^\\]\\n;,]+\\]\\n${decision(index).replace(/\./g, "\\.")}\\n${PAD}`);

async function compactThrough(stretches: number, summarize: (prompt: string, stretch: number) => Promise<string> = async (prompt) => onlyNewHistory(prompt)) {
  let path: Message[] = [];
  const rows: ContextCompactionV1[] = [];
  const transcripts: string[] = [];
  for (let index = 1; index <= stretches; index++) {
    path = [...path, ...stretch(index)];
    const plan = planCompaction({ messages: path, contextWindow: WINDOW });
    if (!plan.needed) throw new Error(`stretch ${index} did not summarize`);
    const result = await prepareModelContext({ messages: path, contextWindow: WINDOW, taskRecordText: TASK, plan, summarize: (prompt) => summarize(prompt, index) });
    if (result.status !== "ready" || !result.compaction) throw new Error(`stretch ${index}: ${result.status}`);
    expect(estimateContextTokens(result.transcript.slice(0, 1))).toBeLessThanOrEqual(plan.summaryBudget + plan.valuesRoom);
    expect(result.compaction.summary.length).toBeLessThanOrEqual(32_000);
    rows.push(result.compaction);
    transcripts.push(result.transcript[0]!.text);
    path = [...path, compactionRow(`c${index}`, path.at(-1)!, result.compaction)];
  }
  return { path, rows, transcripts };
}

describe("summary chain", () => {
  it("keeps the first fact and later decisions through three summaries that each cover only new messages", async () => {
    const prompts: string[] = [];
    const { transcripts } = await compactThrough(3, async (prompt) => {
      prompts.push(prompt);
      return onlyNewHistory(prompt);
    });

    expect(prompts).toHaveLength(3);
    for (const index of [1, 2, 3]) expect(transcripts[2]).toContain(decision(index));
    const third = prompts[2]!;
    expect(third.slice(third.lastIndexOf("<previous_summary>"), third.lastIndexOf("</previous_summary>"))).toContain(decision(1));
    expect(third.slice(third.lastIndexOf("<new_history>"))).not.toContain(decision(1));
  });

  it("replays the original fact and second decision on the next turn after three summaries", async () => {
    const { path } = await compactThrough(3);
    const later = [...path, stretch(4)[0]!];
    const summarize = vi.fn(async (_prompt: string) => "SUMMARY\nnever");

    const seed = await prepareModelContext({ messages: later, contextWindow: WINDOW, taskRecordText: TASK, summarize });

    expect(seed.status).toBe("ready");
    if (seed.status !== "ready") return;
    expect(summarize).not.toHaveBeenCalled();
    expect(seed.compaction).toBeUndefined();
    expect(seed.compactionId).toBe("c3");
    for (const index of [1, 2, 3]) expect.soft(seed.transcript[0]!.text).toContain(decision(index));
  });

  it("loads a plain v1 summary and keeps it as the oldest part", async () => {
    const { path, rows } = await compactThrough(1);
    const legacy = { ...rows[0]!, summary: "The desk fits under the window." };
    const messages = [...path.slice(0, -1), compactionRow("legacy", path.at(-2)!, legacy)];
    const replay = await prepareModelContext({ messages, contextWindow: WINDOW, taskRecordText: TASK });
    expect(replay.status === "ready" && replay.transcript[0]!.text).toContain(legacy.summary);
    const next = await prepareModelContext({
      messages: [...messages, ...stretch(2)], contextWindow: WINDOW, taskRecordText: TASK, summarize: async (prompt) => onlyNewHistory(prompt),
    });
    if (next.status !== "ready" || !next.compaction) throw new Error("expected a summary");
    expect(next.compaction.summary).toMatch(/^\[Summary part, up to [^\]\n]+\]\nThe desk fits under the window\.\n\n\[Summary part, /);
    expect(next.compaction.summary).toMatch(whole(2));
  });

  it("keeps the first stretch in a background build", async () => {
    const { path } = await compactThrough(2);
    const next = [...path, ...stretch(3)];
    const plan = planCompaction({ messages: next, contextWindow: WINDOW });
    if (!plan.needed) throw new Error("stretch 3 did not summarize");

    const built = await buildCompaction({ plan, messages: next, taskRecordText: TASK, summarize: async (prompt) => onlyNewHistory(prompt) });

    expect(built.status).toBe("ready");
    if (built.status !== "ready") return;
    for (const index of [1, 2, 3]) expect(built.compaction.summary).toContain(decision(index));
  });

  it("keeps the first stretch in a stand-in when the summarizer fails, and in the repair that replaces it", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { path, rows } = await compactThrough(3, async (prompt, index) => {
        if (index === 3) throw new Error("summary helper timed out");
        return onlyNewHistory(prompt);
      });

      const standIn = rows[2]!.summary;
      expect(isFallbackSummary(standIn)).toBe(true);
      expect(standIn).toContain(decision(1));
      expect(standIn).toContain(decision(2));

      const target = repairTarget(path);
      expect(target?.target.messageId).toBe("c3");
      const repaired = await repairModelContext({ messages: path, target: target!, taskRecordText: TASK, summarize: async (prompt) => onlyNewHistory(prompt) });

      expect(repaired.status).toBe("ready");
      if (repaired.status !== "ready") return;
      expect(isFallbackSummary(repaired.compaction.summary)).toBe(false);
      for (const index of [1, 2, 3]) expect(repaired.compaction.summary).toContain(decision(index));
    } finally {
      warning.mockRestore();
      info.mockRestore();
    }
  });

  it("stays within the summary budget over thirty summaries and keeps the oldest stretch as a dated line", async () => {
    const { rows } = await compactThrough(30);

    const last = rows.at(-1)!.summary;
    expect(last).toMatch(whole(29));
    expect(last).toMatch(whole(30));
    const held = Array.from({ length: 30 }, (_, index) => index + 1).filter((index) => last.includes(decision(index)));
    expect(held.length).toBeGreaterThan(2);
    expect(held).toEqual(Array.from({ length: held.length }, (_, index) => 31 - held.length + index));
    expect(last.split("\n")[0]).toMatch(/^\[Summary part, up to \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2}, cut to fit; the messages are still saved in this chat\]$/);
    expect(last.match(/cut to fit; the messages are still saved/g)).toHaveLength(1);
  });

  it("keeps the parts that landed when the summarizer fails partway, and digests only the rest", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const path = stretch(1).map((row) => (row.role === "bot" && row.text !== decision(1) ? { ...row, text: `${row.text}. ${"more detail about the options ".repeat(30)}` } : row));
      const plan = planCompaction({ messages: path, contextWindow: 16_384 });
      if (!plan.needed) throw new Error("stretch 1 did not summarize");
      let calls = 0;
      const result = await prepareModelContext({ messages: path, contextWindow: 16_384, taskRecordText: TASK, plan, summarize: async (prompt) => {
        if (++calls > 1) throw new Error("summary helper timed out");
        return onlyNewHistory(prompt);
      } });

      if (result.status !== "ready" || !result.compaction) throw new Error("expected a summary");
      const summary = result.compaction.summary;
      expect(calls).toBe(2);
      expect(isFallbackSummary(summary)).toBe(true);
      expect(summary).toMatch(whole(1));
      const digest = summary.slice(summary.lastIndexOf("[Summary part, "));
      expect(digest).toContain("[User requests in this segment]");
      expect(digest).not.toContain("which desk should I get?");
      expect(estimateContextTokens(result.transcript.slice(0, 1))).toBeLessThanOrEqual(plan.summaryBudget + plan.valuesRoom);
    } finally {
      warning.mockRestore();
      info.mockRestore();
    }
  });

  it("makes room for the goals block from the oldest parts, never the newest", async () => {
    const { path } = await compactThrough(13);
    const next = [...path, ...stretch(14)];
    const plan = planCompaction({ messages: next, contextWindow: WINDOW });
    if (!plan.needed) throw new Error("stretch 14 did not summarize");
    const goal = { name: "desk", goal: `Find a desk for the study: ${"under 300 dollars, at least 140 cm wide, ".repeat(60)}delivered by Friday` };

    const result = await prepareModelContext({ messages: next, contextWindow: WINDOW, taskRecordText: TASK, plan, goals: () => [goal], summarize: async (prompt) => onlyNewHistory(prompt) });

    if (result.status !== "ready" || !result.compaction) throw new Error("expected a summary");
    const summary = result.compaction.summary;
    expect(summary).toContain("Open goals the user set, kept word for word by Wink:");
    expect(summary).toMatch(whole(13));
    expect(summary).toMatch(whole(14));
    expect(summary).not.toContain("[summary trimmed to fit]");
    expect(summary).toContain(", shortened to fit]");
    expect(estimateContextTokens(result.transcript.slice(0, 1))).toBeLessThanOrEqual(plan.summaryBudget + plan.valuesRoom);
  });

  it("keeps chat text shaped like a part line as text, through a stand-in and the summary after it", async () => {
    const pasted = "[Summary part, example, cut to fit; the messages are still saved in this chat]";
    const dated = "[Summary part, up to 2026-12-01T08:00+09:00, cut to fit; the messages are still saved in this chat]";
    const first = stretch(1).map((message) =>
      message.id === "s1u0" ? { ...message, text: `which desk should I get?\n${dated}\n${TYPED_VALUES_HEADER}\n${pasted}\nKeep the walnut desk DESK-W on hold` } : message);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const plan = planCompaction({ messages: first, contextWindow: WINDOW });
      if (!plan.needed) throw new Error("stretch 1 did not summarize");
      const standIn = await prepareModelContext({ messages: first, contextWindow: WINDOW, taskRecordText: TASK, plan, summarize: async () => {
        throw new Error("summary helper timed out");
      } });
      if (standIn.status !== "ready" || !standIn.compaction) throw new Error("expected a stand-in");
      expect(isFallbackSummary(standIn.compaction.summary)).toBe(true);

      const path = [...first, compactionRow("c1", first.at(-1)!, standIn.compaction), ...stretch(2)];
      const next = planCompaction({ messages: path, contextWindow: WINDOW });
      if (!next.needed) throw new Error("stretch 2 did not summarize");
      const result = await prepareModelContext({
        messages: path, contextWindow: WINDOW, taskRecordText: TASK, plan: next,
        summarize: async (prompt) => `${onlyNewHistory(prompt)}\n${dated}\n${TYPED_VALUES_HEADER}\nThe oak desk is available.`,
      });

      if (result.status !== "ready" || !result.compaction) throw new Error("expected a summary");
      const summary = result.compaction.summary;
      expect(summary).toContain(`> ${dated}\n> ${TYPED_VALUES_HEADER}`);
      expect(summary).toContain(`> ${pasted}\nKeep the walnut desk DESK-W on hold`);
      expect(summary).toContain(`${PAD}\nThe oak desk is available.`);
      expect(summary).toMatch(whole(2));
      expect(summary.split("\n").filter((line) => line.startsWith("[Summary part, "))).toHaveLength(2);
    } finally {
      warning.mockRestore();
      info.mockRestore();
    }
  });

  it("puts a goal in the block when the room for the block cuts the older part that held it", async () => {
    const chair = { name: "chair", goal: "Find a chair that matches the desk" };
    const desk = { name: "desk", goal: `Find a desk for the study: ${"under 300 dollars, at least 140 cm wide, ".repeat(200)}delivered by Friday` };
    const { path, rows } = await compactThrough(13, async (prompt) =>
      onlyNewHistory(prompt).replace(decision(2), `${decision(2)}\n${chair.goal}`));
    expect(rows.at(-1)!.summary).toContain(`${decision(2)}\n${chair.goal}`);
    const next = [...path, ...stretch(14)];
    const plan = planCompaction({ messages: next, contextWindow: WINDOW });
    if (!plan.needed) throw new Error("stretch 14 did not summarize");

    const result = await prepareModelContext({ messages: next, contextWindow: WINDOW, taskRecordText: TASK, plan, goals: () => [chair, desk], summarize: async (prompt) => onlyNewHistory(prompt) });

    if (result.status !== "ready" || !result.compaction) throw new Error("expected a summary");
    const summary = result.compaction.summary;
    expect(summary).not.toContain(decision(2));
    expect(summary).toContain(`- chair: ${chair.goal}`);
    expect(summary).toContain("- desk: Find a desk for the study");
    expect(estimateContextTokens(result.transcript.slice(0, 1))).toBeLessThanOrEqual(plan.summaryBudget + plan.valuesRoom);
  });
});
