import { describe, expect, it } from "vitest";

import { callTaskContext } from "./call-context.ts";
import { applyPicks, currentPicks, pickKey, picksBlock, type PickChange } from "./picks.ts";
import { asksBlock, asksNudge, rotatedAsks, type TaskAsk } from "./task-asks.ts";
import { normalize, serializeBounded, type TaskResumePacket } from "./task-state.ts";
import { buildTurnContext, taskRecordBlock, withSystemChanges } from "./turn-context.ts";

const NOW = Date.UTC(2026, 11, 2, 13, 30);
const DAY = 24 * 60 * 60 * 1000;
const listedIds = (text: string) => new Set(Array.from(text.matchAll(/^- (A\d+) /gm), (match) => match[1]!));

function buildDecisions(): string {
  const base = Date.UTC(2026, 10, 1, 9, 0);
  const changes: PickChange[] = [
    { kind: "pick", at: base - 60_000, key: "topic 0000 layout", picked: "OLD-SUPERSEDED-CHOICE", said: "use old choice" },
    ...Array.from({ length: 310 }, (_, i): PickChange => {
      const at = base + i * 60_000;
      const key = `topic ${String(i).padStart(4, "0")} layout`;
      const picked = i === 0
        ? "LATEST-CORRECTION-CHOICE"
        : `option ${i}: keep the chosen layout for area ${i} intact`;
      if (i % 4 === 1) {
        // SAFETY: applyPicks reads only these binding fields; a verified one is minted by validatePickBinding.
        const binding = { at, thread: "t1", messageId: `m${i}`, questionId: `q${i}`, files: [], overPictures: [], named: true } as never;
        return { kind: "pick", at, key, picked, said: picked, tapped: true, binding };
      }
      const entry: PickChange = { kind: "pick", at, key, picked, said: `go with ${picked}` };
      if (i % 4) entry.tapped = true;
      return entry;
    }),
    { kind: "tweak", at: base + 311 * 60_000, key: "topic 0001 layout", said: "keep the full follow-up condition on the verified card even past eighty characters total" },
  ];
  return applyPicks("", changes)!.text;
}

function buildRequests(count = 1_300): TaskAsk[] {
  const base = Date.UTC(2026, 11, 2, 13, 0);
  return Array.from({ length: count }, (_, i) => ({
    id: `A${i + 1}`,
    kind: "question" as const,
    ask: `Check the archived item ${i + 1} and confirm its display in the selected folder.`.padEnd(76, "."),
    status: "open" as const,
    at: base + i,
    changedAt: base + i,
    choices: "Leave the archived item here, move it to the spare shelf, or check later.",
  }));
}

describe("decision recall and first-turn request coverage", () => {
  it("sends the last saved plan step and every open promise even on a plain restart", () => {
    const plan = Array.from({ length: 20 }, (_, i) => ({ status: "pending" as const, step: "Check the archive " + "in detail ".repeat(12) + i }));
    const asks = buildRequests(6).map(ask => ({ ...ask, kind: "promise" as const }));
    const record = { goal: "Release", completed: [], blockers: [], nextAction: "", plan, asks };
    const turn = buildTurnContext({ text: "continue", transcript: [], fresh: false, rewound: false, recycled: true,
      replaysNatively: false, taskRecord: record });
    for (const { step } of plan) expect(turn.turnText).toContain(step);
    for (const { ask } of asks) expect(turn.turnText).toContain(ask);
  });

  it("delivers all 310 complete decisions with superseding corrections and all 1,300 request IDs on the first status turn", () => {
    const timeline = buildDecisions();
    const picks = currentPicks(timeline);
    expect(picks).toHaveLength(310);

    const block = picksBlock(timeline);
    const lines = new Set(block.split("\n").map((line) => line.split(" + tweaks: ")[0]));
    const ownRows = picks.filter((entry) => {
      const head = `- ${pickKey(entry.key) === pickKey(entry.picked)
        ? `${entry.picked} (${entry.id.slice(5, 10)})`
        : `${entry.key} (${entry.id.slice(5, 10)}): ${entry.picked}`}`;
      return lines.has(head) || [...lines].some((line) => line.startsWith(`${head} (`));
    });
    expect(ownRows).toHaveLength(310);
    expect(block).toContain("LATEST-CORRECTION-CHOICE");
    expect(block).not.toContain("OLD-SUPERSEDED-CHOICE");
    expect(block).toContain("keep the full follow-up condition on the verified card even past eighty characters total");

    const updated = applyPicks(timeline, [{
      kind: "pick",
      at: Date.UTC(2026, 10, 2, 9, 0),
      key: "topic 0000 layout",
      picked: "WARM-SUPERSEDING-CHOICE",
      said: "switch to warm superseding choice",
    }])!.text;
    const warmDiff = withSystemChanges("Which label is active?", block, picksBlock(updated));
    expect(warmDiff).not.toBeNull();
    expect(warmDiff!.split("[Added:]")[0]).toContain("LATEST-CORRECTION-CHOICE");
    expect(warmDiff!.split("[Added:]")[1]).toContain("WARM-SUPERSEDING-CHOICE");

    const requests = buildRequests(1_300);
    const statusText = "What is the status of all open requests?";
    const asksText = asksNudge(requests, NOW, statusText);
    const turn = buildTurnContext({
      text: statusText,
      transcript: [{ role: "user", text: statusText }],
      rewound: false,
      fresh: false,
      replaysNatively: false,
      asksText,
    });
    const ids = listedIds(turn.turnText);
    expect(ids.size).toBe(1_300);
    expect(ids.has("A1")).toBe(true);
    expect(ids.has("A1300")).toBe(true);
    expect(turn.turnText).not.toContain("more wait for the next turn");
    expect(rotatedAsks(requests, NOW)).toBeNull();
  });

  it("keeps ordinary turns quiet, preserves full action rows, keeps detail in saved state, and carries all 1,300 requests across compaction and switch", () => {
    const requests = buildRequests(1_300);
    const packet: TaskResumePacket = {
      v: 1,
      threadId: "t1",
      botId: "b1",
      goal: "Check archived items",
      plan: [],
      completed: [],
      evidence: [],
      artifacts: [],
      blockers: [],
      nextAction: "",
      asks: requests,
      lastAskId: 1_300,
      updatedAt: NOW,
      updatedBy: "bot",
      flushReason: "progress",
      turnsAtWrite: 0,
    };

    // ordinary chat stays quiet when nothing matches or needs a verdict
    expect(asksNudge(requests, NOW, "thanks")).toBe("");

    // SAFETY: serializeBounded serializes a normalized TaskResumePacket to JSON.
    const saved = JSON.parse(serializeBounded(normalize(packet))) as TaskResumePacket;
    expect(saved.asks).toHaveLength(1_300);
    expect(saved.asks![0]).toMatchObject({
      id: "A1",
      at: requests[0]!.at,
      choices: requests[0]!.choices,
    });
    expect(callTaskContext({ threadId: "t1", tasks: [] }, () => saved)).toContain(`(choices: "${requests[0]!.choices}")`);

    // action rows keep date and choices/ref while non-action rows use the short format
    const mixed: TaskAsk[] = [
      { id: "A1", ask: "Review the release build", status: "waiting-for-user", ref: "PR #9", at: NOW - 4 * DAY, changedAt: NOW - 4 * DAY },
      { id: "A2", ask: "Hold until next week", status: "open", until: NOW + 5 * DAY, at: NOW - DAY, changedAt: NOW - DAY },
      { id: "A3", ask: "Check the amber archive", status: "building", ref: "card X", choices: "A / B", at: NOW - 1_000, changedAt: NOW - 1_000 },
      { id: "A4", ask: "Pick a color for the banner?", status: "open", kind: "question", choices: "Blue / Gold", at: NOW - 1_000, changedAt: NOW - 1_000 },
    ];
    const list = asksBlock(mixed, NOW, true);
    expect(list).toContain("- A1 waiting-for-user needs verdict 11-28: Review the release build (PR #9)");
    expect(list).toContain("- A2 parked back 12-07: Hold until next week");
    expect(list).toContain("- A3 building: Check the amber archive (card X)");
    expect(list).toContain("- A4 open question: Pick a color for the banner?");
    // named ask on an ordinary turn still shows its date and choices
    expect(asksNudge(mixed, NOW, "amber archive status check?")).not.toBe("");
    expect(asksNudge(mixed, NOW, "amber archive please")).toContain("- A3 building 12-02: Check the amber archive (choices: A / B) (card X)");

    // compaction and fresh-session (engine switch) paths carry all 1,300 requests without deferral
    const recordText = taskRecordBlock({
      goal: packet.goal,
      plan: [],
      completed: [],
      blockers: [],
      nextAction: "",
      asks: requests,
    }, 6_000, { now: NOW });
    for (const boundary of [{ recycled: true, recycleReason: "compaction" as const }, { fresh: true }]) {
      const assembled = buildTurnContext({
        text: "continue",
        transcript: [{ role: "user", text: "continue" }],
        rewound: false,
        fresh: false,
        replaysNatively: false,
        taskRecordText: recordText,
        ...boundary,
      });
      expect(listedIds(assembled.turnText).size).toBe(1_300);
      expect(assembled.turnText).not.toContain("more wait for the next turn");
    }
  });
});
