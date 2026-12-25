import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import type { Message } from "./store.ts";
import { stoppedReplies, stoppedRepliesSinceLastUserTurn, turnEndRow, turnEndStamp, type GroupTurn, type StoppedRow } from "./stopped-reply.ts";

const event = (turnId: string, patch: Record<string, unknown>) => ({
  provider: "claudeAgent", eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), threadId: "t1", turnId, ...patch,
}) as RuntimeEvent;
const delta = (turnId: string, text: string) => event(turnId, { type: "content.delta", streamKind: "assistant_text", delta: text });
const done = (turnId: string, ok: boolean) => event(turnId, { type: "turn.completed", ok });

function rig() {
  const saved: Array<{ threadId: string; text?: string; engine?: string }> = [];
  const tracker = stoppedReplies((threadId, row) => saved.push({ threadId, ...row }));
  const feed = (e: RuntimeEvent) => tracker.observe(e, () => (e.type === "turn.completed" && !e.ok ? "failed" : undefined));
  return { saved, feed };
}

describe("stoppedReplies", () => {
  it("saves the streamed words when the turn ends early", () => {
    const { saved, feed } = rig();
    feed(delta("a", "Half of "));
    feed(delta("a", "the answer"));
    feed(event("a", { type: "content.delta", streamKind: "reasoning_text", delta: "thinking" }));
    feed(done("a", false));
    expect(saved).toEqual([{ threadId: "t1", text: "Half of the answer", engine: "claudeAgent" }]);
  });

  it("saves nothing when nothing streamed", () => {
    const { saved, feed } = rig();
    feed(delta("a", "  "));
    feed(done("a", false));
    expect(saved).toEqual([]);
  });

  it("saves nothing once the block completed or the turn finished whole", () => {
    const { saved, feed } = rig();
    feed(delta("a", "Whole answer"));
    feed(event("a", { type: "item.completed", itemType: "assistant_text", text: "Whole answer" }));
    feed(done("a", false));
    feed(delta("b", "Tail"));
    feed(done("b", true));
    expect(saved).toEqual([]);
  });

  it("keeps the replacement turn's block when the stopped turn settles late", () => {
    const { saved, feed } = rig();
    feed(delta("a", "old"));
    feed(delta("b", "new"));
    feed(done("a", false));
    feed(done("b", false));
    expect(saved.map((row) => row.text)).toEqual(["new"]);
  });
});

describe("a group turn's stopped row", () => {
  const pixel = { botId: "pixel", name: "Pixel", color: "blue" };
  const cut = (turn: GroupTurn, end: "failed" | "cancelled") => {
    const saved: StoppedRow[] = [];
    const tracker = stoppedReplies((_threadId, row) => saved.push(row), () => turn);
    tracker.observe(delta("a", "Half of the outline"), () => undefined);
    tracker.observe(done("a", false), () => end);
    return saved;
  };

  it("takes its bot, its line and how it ended from the turn", () => {
    expect(cut({ from: pixel, turnLineId: "m1", ask: false }, "cancelled")).toEqual([{ text: "Half of the outline", engine: "claudeAgent", from: pixel, turnLineId: "m1", askEnd: "cancelled" }]);
    expect(cut({ from: pixel, turnLineId: "m1", ask: false }, "failed")[0]).toMatchObject({ turnLineId: "m1", askEnd: "failed" });
  });

  it("of an ask takes no line or end: the ask's own end row ends it", () => {
    expect(cut({ from: pixel, turnLineId: "m1", ask: true }, "cancelled")).toEqual([{ text: "Half of the outline", engine: "claudeAgent", from: pixel }]);
  });

  it("takes a turn, never a bare speaker", () => {
    // @ts-expect-error a speaker with no turn line can't name a stopped row's bot
    stoppedReplies(() => {}, () => pixel);
  });
});

describe("turnEndRow", () => {
  const pixel = { botId: "pixel", name: "Pixel", color: "blue" };
  const turn: GroupTurn = { from: pixel, turnLineId: "m1", ask: false };
  const row = (id: string, patch: Partial<Message>): Message => ({ id, role: "bot", kind: "text", at: 1, from: pixel, turnLineId: "m1", ...patch });

  it("is the turn's last words, not its first line before a tool call", () => {
    const rows = [row("r1", { text: "Let me look at the files first." }), row("a1", { kind: "activity", tool: { name: "Read", ok: true } }), row("r2", { text: "Here is the plan: three steps." })];
    expect(turnEndRow(rows, turn)?.id).toBe("r2");
    expect(turnEndRow([...rows, row("s1", { text: "Half", stopped: true, askEnd: "cancelled" })], turn)?.id).toBe("s1");
  });

  it("skips other bots, other lines, hidden notes and blank rows, and falls back to a picture", () => {
    const rows = [
      row("p1", { kind: "screen" }),
      row("q1", { text: "quick", quick: { state: "answer" } }),
      row("n1", { text: "note", summarized: true }),
      row("b1", { text: "  " }),
      row("o1", { text: "other", from: { botId: "mochi", name: "Mochi", color: "red" } }),
      row("l1", { text: "older", turnLineId: "m0" }),
    ];
    expect(turnEndRow(rows, turn)?.id).toBe("p1");
    expect(turnEndRow(rows.slice(1), turn)).toBeUndefined();
    expect(turnEndRow(rows, { ...turn, turnLineId: undefined })).toBeUndefined();
  });

  it("stamps a cut turn's end row with how it ended; an ask turn ends on its ask's own line", () => {
    const rows = [row("r1", { text: "Let me look at the files first." }), row("a1", { kind: "activity", tool: { name: "Read", ok: true } })];
    expect(turnEndStamp(rows, turn, undefined)).toEqual({ id: "r1", patch: { turnEnd: true } });
    expect(turnEndStamp(rows, turn, "cancelled")).toEqual({ id: "r1", patch: { turnEnd: true, askEnd: "cancelled" } });
    expect(turnEndStamp(rows, turn, "failed")).toEqual({ id: "r1", patch: { turnEnd: true, askEnd: "failed" } });
    expect(turnEndStamp(rows, { ...turn, ask: true }, "cancelled")).toEqual({ id: "r1", patch: { turnEnd: true } });
  });

  it("counts a finished answer as its seat's vote, but none from Jennova", () => {
    const line = row("m1", { role: "user", from: undefined, text: "Tea or coffee?", council: { seats: [{ botId: "pixel", name: "Pixel" }, { botId: "mochi", name: "Mochi" }] } });
    const patch = (engine: string) => turnEndStamp([row("r1", { text: "Tea, for me.", engine })], turn, undefined, line)!.patch;
    expect(patch("claudeAgent")).toEqual({ turnEnd: true, vote: { full: true } });
    expect(patch("glimmerAgent")).toEqual({ turnEnd: true });
  });
});

describe("stoppedRepliesSinceLastUserTurn", () => {
  const row = (id: string, patch: Partial<Message>): Message => ({ id, role: "bot", kind: "text", at: 1, ...patch });

  it("carries the stopped rows after the last user line, cut-off mark first", () => {
    const messages = [
      row("u0", { role: "user", text: "First" }),
      row("s0", { text: "Older stop", stopped: true }),
      row("u1", { role: "user", text: "Second" }),
      row("s1", { text: "Half of the answer", stopped: true }),
      row("u2", { role: "user", text: "Go on" }),
    ];
    const [note] = stoppedRepliesSinceLastUserTurn(messages, new Set(["u2"]));
    expect(note).toMatch(/stopped before you finished/);
    expect(note).toContain("Half of the answer");
    expect(note).not.toContain("Older stop");
  });

  it("carries them past a line said on a call", () => {
    const messages = [row("u1", { role: "user", text: "Second" }), row("s1", { text: "Half of the answer", stopped: true }), row("v1", { role: "user", text: "Hm", call: { id: "c-0123456789ab" } }), row("u2", { role: "user", text: "Go on" })];
    expect(stoppedRepliesSinceLastUserTurn(messages, new Set(["u2"]))[0]).toContain("Half of the answer");
  });

  it("is empty when the last reply finished", () => {
    expect(stoppedRepliesSinceLastUserTurn([row("u1", { role: "user", text: "Hi" }), row("b1", { text: "Hello" }), row("u2", { role: "user", text: "More" })], new Set(["u2"]))).toEqual([]);
  });
});
