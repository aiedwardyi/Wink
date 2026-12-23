import { expect, it } from "vitest";
import { estimateContextTokens, planCompaction } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { handoffReferences, packHandoff } from "./switch-context.ts";

it("hands off a recent user instruction inserted before another PC's summary exactly once", () => {
  const now = 10_000_000;
  const instruction = "Use only the south entrance at Thornfield.";
  const current: Message = { id: "current", role: "user", kind: "text", text: "Continue the plan.", at: now };
  const messages: Message[] = [
    { id: "fork", role: "bot", kind: "text", text: "Conference plan", at: now - 5_000 },
    { id: "inserted", role: "user", kind: "text", text: instruction, sendId: "first-send", at: now - 4_000 },
    { id: "report", role: "bot", kind: "text", text: "Attendance report", at: now - 3_000 },
    { id: "saved", role: "bot", kind: "compaction", at: now - 2_000, compaction: {
      v: 1, summary: "Attendance is 400.", coveredThroughId: "report", firstKeptId: null,
      contextWindow: 128_000, estimatedTokensBefore: 600, sourceMessageCount: 2, uncoveredIds: ["inserted"],
    } },
    current,
  ];
  const excludeIds = new Set([current.id]);
  const plan = planCompaction({
    messages, contextWindow: 128_000, retainUnits: true, ownerHandoff: true, excludeIds,
    referenceMessages: handoffReferences(messages, excludeIds),
  });
  if (plan.needed || plan.status !== "fits") throw new Error("Expected a small replay");
  expect(plan.transcript.filter(row => row.text === instruction)).toHaveLength(1);
  const result = packHandoff({
    messages, current, plan, excludeIds, userName: "User", window: 128_000, now,
    driverKind: "codex", model: "test", request: current.text!, system: "Instructions",
  });
  expect(result.compactionId).toBe("saved");
  const ordinary = structuredClone(messages);
  const saved = ordinary[3]!.compaction as { uncoveredIds?: string[] };
  delete saved.uncoveredIds;
  const ordinaryPlan = planCompaction({
    messages: ordinary, contextWindow: 128_000, retainUnits: true, ownerHandoff: true, excludeIds,
    referenceMessages: handoffReferences(ordinary, excludeIds),
  });
  const control = packHandoff({
    messages: ordinary, current, plan: ordinaryPlan, excludeIds, userName: "User", window: 128_000, now,
    driverKind: "codex", model: "test", request: current.text!, system: "Instructions",
  });
  expect(result.transcript.filter(row => row.text === instruction)).toHaveLength(1);
  expect(result.transcript).toEqual(control.transcript);
  expect(estimateContextTokens(result.transcript)).toBe(93);
});
