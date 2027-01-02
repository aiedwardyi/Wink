import { afterEach, describe, expect, it } from "vitest";

import { asksNudge, mergeTaskAsks, shownChecks, type TaskAsk } from "./task-asks.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 19, 9).getTime();
const ask = (id: number, age = 5, overrides: Partial<TaskAsk> = {}): TaskAsk => ({
  id: `A${id}`, ask: `ask number ${id}`, status: "building", ref: `PR #${id}`,
  at: NOW - age * DAY, changedAt: NOW - age * DAY, ...overrides,
});

const checkIds = (sent: string) => {
  const block = sent.split("\n[")[0]!;
  return block.startsWith("[Wink quiet check") ? Array.from(block.matchAll(/^- (A\d+) /gm), match => match[1]) : [];
};

describe("daily quiet asks check", () => {
  const savedTz = process.env.TZ;
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("checks a building ask with a PR ref quiet 5 days on the first turn of the day", () => {
    const sent = asksNudge([ask(1)], NOW, "ok thanks");
    expect(sent).toContain("a ref alone is not progress");
    expect(sent).toContain("update_task_state");
    expect(checkIds(sent)).toEqual(["A1"]);
  });

  it("checks an open ask with a branch ref quiet 5 days", () => {
    expect(checkIds(asksNudge([ask(2, 5, { status: "open", ref: "branch feat/drafts" })], NOW, "ok"))).toEqual(["A2"]);
  });

  it("checks an open promise quiet 2 days", () => {
    const promise = ask(3, 2, { status: "open", kind: "promise", ref: undefined, shown: NOW - 2 * DAY });
    expect(checkIds(asksNudge([promise], NOW, "ok"))).toEqual(["A3"]);
  });

  it("caps at 3 quietest first and skips asks changed within 24 hours", () => {
    const asks = [2, 6, 4, 8, 3, 1].map((age, i) => ask(i + 1, age));
    expect(checkIds(asksNudge(asks, NOW, "thanks"))).toEqual(["A4", "A2", "A3"]);
    expect(checkIds(asksNudge([ask(1, 1), ask(2, 1, { changedAt: NOW - DAY + 1 })], NOW, "ok"))).toEqual(["A1"]);
  });

  it("carries no check rows on a second turn even after all three checked asks close and fall off", () => {
    const asks = Array.from({ length: 45 }, (_, i) => ask(i + 1));
    const first = asksNudge(asks, NOW, "ok");
    expect(checkIds(first)).toEqual(["A1", "A2", "A3"]);
    const checkedAt = shownChecks(asks, first, NOW);
    const closed = mergeTaskAsks({ asks }, checkIds(first).map(id => ({ id, status: "done" })), NOW + 1);
    if ("error" in closed) throw new Error(closed.error);
    expect(closed.asks).toHaveLength(42);
    expect(asksNudge(closed.asks, NOW + 2, "ok", [], false, checkedAt)).toBe("");
    expect(shownChecks(asks, "ok", NOW)).toBeUndefined();
  });

  it("rotates past the 3 already checked on the next local day", () => {
    const asks = Array.from({ length: 6 }, (_, i) => ask(i + 1, 10 - i));
    const first = asksNudge(asks, NOW, "ok");
    expect(checkIds(first)).toEqual(["A1", "A2", "A3"]);
    const checked = shownChecks(asks, first, NOW);
    const second = asksNudge(asks, NOW + DAY, "ok", [], false, checked);
    expect(checkIds(second)).toEqual(["A4", "A5", "A6"]);
    expect(checkIds(asksNudge(asks, NOW + 2 * DAY, "ok", [], false, shownChecks(asks, second, NOW + DAY, checked)))).toEqual(["A1", "A2", "A3"]);
  });

  it("gives every ask a turn before repeating one when three rows wrap around five asks", () => {
    const asks = Array.from({ length: 5 }, (_, i) => ask(i + 1));
    let checkedAt: Record<string, number> | undefined;
    const seen = [];
    for (let day = 0; day < 5; day++) {
      const now = NOW + day * DAY;
      const sent = asksNudge(asks, now, "ok", [], false, checkedAt);
      checkedAt = shownChecks(asks, sent, now, checkedAt);
      seen.push(...checkIds(sent));
    }
    expect(seen).toEqual(Array.from({ length: 15 }, (_, i) => `A${i % 5 + 1}`));
  });

  it("skips parked, waiting, question, done, declined and plain open asks until eligible", () => {
    const excluded = [
      ask(1, 5, { status: "open", until: NOW + DAY }), ask(2, 5, { status: "waiting-for-user" }),
      ask(3, 5, { status: "open", kind: "question" }), ask(4, 5, { status: "done" }),
      ask(5, 5, { status: "declined" }), ask(6, 5, { status: "open", ref: undefined }),
    ];
    expect(checkIds(asksNudge([...excluded, ask(7)], NOW, "thanks"))).toEqual(["A7"]);
    expect(asksNudge(excluded, NOW, "thanks")).not.toContain("[Wink quiet check");
    expect(checkIds(asksNudge(excluded, NOW + DAY, "thanks"))).toEqual(["A1"]);
  });

  it("respects local midnight under TZ=Asia/Seoul and TZ=America/Los_Angeles", () => {
    const before = Date.parse("2026-12-19T14:30:00Z");
    const seoul = Date.parse("2026-12-19T15:30:00Z");
    const la = Date.parse("2026-12-20T08:30:00Z");
    const asks = [5, 4, 3, 2].map((age, i) => ask(i + 1, age));
    process.env.TZ = "Asia/Seoul";
    const first = asksNudge(asks, before, "ok");
    expect(checkIds(first)).toEqual(["A1", "A2", "A3"]);
    const checked = shownChecks(asks, first, before);
    const next = (now: number) => checkIds(asksNudge(asks, now, "ok", [], false, checked));
    expect(next(seoul)).toEqual(["A4", "A1", "A2"]);
    process.env.TZ = "America/Los_Angeles";
    expect(next(seoul)).toEqual([]);
    expect(next(la)).toEqual(["A4", "A1", "A2"]);
  });

  it.each(["amber calendar", "status?"])("lists each checked ask once on %s", text => {
    const asks = [
      ask(1, 6, { ref: undefined }), ask(2, 5, { ask: "Restore amber calendar", status: "open" }),
      ask(3, 4, { status: "open", kind: "promise", shown: 0 }), ask(4, 0),
    ];
    const sent = asksNudge(asks, NOW, text, [], true);
    expect(checkIds(sent)).toEqual(["A1", "A2", "A3"]);
    if (text === "status?") expect(sent).toContain("4 open, including 3 above");
    expect(sent.match(/^- A\d+ /gm)).toEqual(["- A1 ", "- A2 ", "- A3 ", "- A4 "]);
    const checkedAt = shownChecks(asks, sent, NOW);
    expect(Object.keys(checkedAt!)).toHaveLength(3);
    expect(asksNudge(asks, NOW, text, [], true, checkedAt)).not.toContain("[Wink quiet check");
  });
});
