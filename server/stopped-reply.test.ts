import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import type { Message } from "./store.ts";
import { stoppedReplies, stoppedRepliesSinceLastUserTurn } from "./stopped-reply.ts";

const event = (turnId: string, patch: Record<string, unknown>) => ({
  provider: "claudeAgent", eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), threadId: "t1", turnId, ...patch,
}) as RuntimeEvent;
const delta = (turnId: string, text: string) => event(turnId, { type: "content.delta", streamKind: "assistant_text", delta: text });
const done = (turnId: string, ok: boolean) => event(turnId, { type: "turn.completed", ok });

function rig() {
  const saved: Array<{ threadId: string; text?: string; engine?: string }> = [];
  const tracker = stoppedReplies((threadId, row) => saved.push({ threadId, ...row }));
  const feed = (e: RuntimeEvent) => tracker.observe(e, () => e.type === "turn.completed" && !e.ok);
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

  it("is empty when the last reply finished", () => {
    expect(stoppedRepliesSinceLastUserTurn([row("u1", { role: "user", text: "Hi" }), row("b1", { text: "Hello" }), row("u2", { role: "user", text: "More" })], new Set(["u2"]))).toEqual([]);
  });
});
