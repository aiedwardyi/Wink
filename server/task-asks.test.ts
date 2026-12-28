import { describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { addQuestionAsk, answerQuestionAsk, ASK_VERDICT_MS, asksBlock, asksHeardBy, asksNudge, fileLeftovers, isOpenAsk, isStatusTurn, MAX_STATUS_ASKS_BYTES, mergeTaskAsks, rotatedAsks, shownChecks, shownVerdicts, TASK_ASKS_PROMPT, type TaskAsk } from "./task-asks.ts";
import { withClosed } from "./ask-prs.ts";
import { readTaskResumePacket, taskStateUpdateSchema, writeTaskResumePacket } from "./task-state.ts";
import { seedTaskResumePacket } from "./task-state-fold.ts";
import { taskRecordBlock } from "./turn-context.ts";
import { turnLeftovers } from "./turn-leftovers.ts";

const HOUR = 60 * 60 * 1000;
const NOW = new Date(2026, 10, 12, 9, 0).getTime();
const ask = (id: number, overrides: Partial<TaskAsk> = {}): TaskAsk => ({
  id: `A${id}`,
  ask: `ask number ${id}`,
  status: "open",
  at: NOW - HOUR,
  changedAt: NOW - HOUR,
  ...overrides,
});
const saved = (result: ReturnType<typeof mergeTaskAsks>) => {
  if ("error" in result) throw new Error(result.error);
  return result;
};
// The repo's own estimate, as in context-compaction.ts: three UTF-8 bytes a token.
const tokens = (text: string) => Math.ceil(Buffer.byteLength(text, "utf8") / 3);
const DAY = 24 * HOUR;
const listed = (block: string) => block.split("\n").filter((line) => line.startsWith("- A"));
const record = (asks: TaskAsk[]) => ({ goal: "Ship", plan: [], completed: [], blockers: [], nextAction: "", asks });

it("keeps the same asks and the exact instructions on a turn with Wink tools", () => {
  const asks = [ask(3, { shown: 0, ask: "Where is the report?" }), ask(4, { status: "building", ref: "Pier 9", changedAt: NOW - DAY })];
  const before = structuredClone(asks);
  const sent = (ownTools: boolean) => asksNudge(asks, NOW, "thanks", [], false, {}, ownTools);
  const plain = sent(true);
  expect(asks).toEqual(before);
  expect(sent(false)).toMatchInlineSnapshot(`
    "[Wink quiet check - a ref alone is not progress. Check first, never start work twice. For each, show proof (merged, released or test output) and close it, do the next step now and record it, or park it with a date and why. For decisions only the user can make, ask the user about at most 3 at a time. Record each outcome by ID through update_task_state.]
    - A4 building: ask number 4 (Pier 9)
    [Wink asks the last turn may have left open, unchecked - 1: check the transcript, files and running processes first; give or do in this reply what is still owed now, then close each by ID, set it building with the job's ref, or leave it open if the user put it off, through update_task_state; never start one twice.]
    - A3 open unchecked 11-12: Where is the report?"
  `);
  expect(listed(plain)).toEqual(listed(sent(false)));
  expect(shownChecks(asks, plain, NOW)).toEqual(shownChecks(asks, sent(false), NOW));
  expect(plain).not.toMatch(/update_task_state|close each|park it/);
});

it("keeps the same waiting rows due and a person's own words intact", () => {
  const asks = [1, 2, 3, 4].map(id => ask(id, { status: "waiting-for-user", changedAt: NOW - 4 * DAY }));
  const elsewhere = [ask(5, { ask: "Please explain update_task_state and ask_user" })];
  const plain = asksNudge(asks, NOW, "status?", elsewhere, true, {}, true);
  expect(plain).toContain(elsewhere[0]!.ask);
  expect(shownVerdicts(asks, plain)).toEqual(["A1", "A2", "A3", "A4"]);
  expect(plain).not.toMatch(/needs verdict|build, park or close|update them in/);
});

it("shows a skipped question to the bot that asked it alone, and to none of a group in what they share", () => {
  const card = (botId: string, subtitle: string): Message => ({ id: subtitle, at: 1, role: "bot", kind: "options", from: { botId, name: botId, color: "blue" }, card: { title: "Q", subtitle, options: [], askUser: true } });
  const long = `Which hall ${"and which day ".repeat(12)}?`;
  const rows = [card("one", "Which menu?"), card("two", long)];
  const asks = [ask(1), ...rows.flatMap((row) => addQuestionAsk(undefined, row.card!.subtitle, [], NOW)!.asks)];
  const heard = (botId?: string) => asksHeardBy(asks, rows, botId)!.map((each) => each.ask.slice(0, 10));
  expect([heard("one"), heard("two"), heard()]).toEqual([["ask number", "Which menu"], ["ask number", "Which hall"], ["ask number"]]);
});

describe("task asks", () => {
  it.each([
    ["Fix src/Header.ts", "Fix src/header.ts"],
    ["Update README.md in .", "Update README.md in .."],
    ["Add shortcut Ctrl+.", "Add shortcut Ctrl+?"],
    ["Update docs/Help", "Update docs/Help!"],
    ["Document Ruby Array.sort", "Document Ruby Array.sort!"],
    ["Add .gitignore pattern logs/run", "Add .gitignore pattern logs/run?"],
    ["Replace ' with ’", "Replace ’ with '"],
    ["Update docs/What's-New.md", "Update docs/What’s-New.md"],
  ])("keeps %s open when closing %s before and after clipping", (first, second) => {
    for (const prefix of ["", "Review the updated launch graphics and adjust the export settings before cutting the "]) {
      const threadId = "literal-endings";
      const packet = seedTaskResumePacket({ botId: "fixture", threadId, text: first, messageId: "m1", now: NOW, turnsAtWrite: 0 });
      const parse = (ask: string, status: string) =>
        taskStateUpdateSchema([]).parse({ fromBotId: packet.botId, fromThreadId: threadId, asks: [{ ask: prefix + ask, status }] }).asks!;
      const book = saved(mergeTaskAsks(packet, parse(first, "open"), NOW));
      writeTaskResumePacket({ ...packet, asks: book.asks, lastAskId: book.lastAskId });
      const closed = saved(mergeTaskAsks(readTaskResumePacket(threadId)!, parse(second, "done"), NOW + 1));
      expect.soft(closed.asks.map(({ status }) => status), prefix + first).toEqual(["open", "done"]);
      const exact = saved(mergeTaskAsks(closed, parse(first, "done"), NOW + 2));
      expect(exact.asks.map(({ status }) => status)).toEqual(["done", "done"]);
    }
  });

  it("matches the new literal ending after a rename by id", () => {
    const book = saved(mergeTaskAsks(undefined, [{ ask: "Update docs/Help", status: "open" }], NOW));
    const edited = saved(mergeTaskAsks(book, [{ id: "A1", ask: "Update docs/Help!", status: "building" }], NOW + 1));
    const closed = saved(mergeTaskAsks(edited, [{ ask: "UPDATE docs/Help!", status: "done" }], NOW + 2));
    expect(closed.asks).toMatchObject([{ id: "A1", ask: "Update docs/Help!", status: "done" }]);
  });

  it.each(["Could you update docs/Help", "Could you review the launch documentation and the keyboard shortcuts for the desktop app in docs/Help"])(
    "keeps a filed ask's prose deduplication separate from closing %s", (text) => {
      const filed = fileLeftovers(undefined, [{ ask: text + "?" }], NOW)!;
      expect(fileLeftovers(filed, [{ ask: text }], NOW)).toBeNull();
      const other = saved(mergeTaskAsks(filed, [{ ask: text, status: "done" }], NOW));
      expect(other.asks.map(({ status }) => status)).toEqual(["open", "done"]);
      const exact = saved(mergeTaskAsks(other, [{ ask: text + "?", status: "done" }], NOW));
      expect(exact.asks.map(({ status }) => status)).toEqual(["done", "done"]);
    },
  );

  it("recognizes the full request after an id renames a filed ask to a clipped label", () => {
    const filed = fileLeftovers(undefined, [{ ask: "Could you review the launch documentation?" }], NOW)!;
    const ask = "Could you review the launch documentation and the keyboard shortcuts for the desktop app in docs/Help?";
    const renamed = saved(mergeTaskAsks(filed, [{ id: "A1", ask, status: "building" }], NOW));
    expect(fileLeftovers(renamed, [{ ask }], NOW)).toBeNull();
    expect(fileLeftovers(renamed, [{ ask: ask.slice(0, -1) }], NOW)).toBeNull();
  });

  it("adds each ask with an id and the time it was asked", () => {
    const { asks, note } = saved(mergeTaskAsks(undefined, [
      { ask: "Fix the login redirect", status: "open" },
      { ask: "Review the installer", status: "waiting-for-user", ref: "PR #12" },
    ], NOW));
    expect(asks).toEqual([
      { id: "A1", ask: "Fix the login redirect", status: "open", at: NOW, changedAt: NOW },
      { id: "A2", ask: "Review the installer", status: "waiting-for-user", ref: "PR #12", at: NOW, changedAt: NOW },
    ]);
    expect(note).toBe("Asks saved: added A1, A2; 2 open.");
  });

  it("updates an ask by id and keeps every ask the update left out", () => {
    const { asks } = saved(mergeTaskAsks({ asks: [ask(1), ask(2, { ref: "PR #3" })] }, [{ id: "a2", status: "building", ref: "card RELEASE" }], NOW));
    expect(asks).toEqual([ask(1), ask(2, { status: "building", ref: "card RELEASE", changedAt: NOW })]);
    const cleared = saved(mergeTaskAsks({ asks: asks }, [{ id: "A2", status: "building", ref: "" }], NOW)).asks;
    expect(cleared[1]).not.toHaveProperty("ref");
  });

  it("closes an ask into history instead of deleting it", () => {
    const { asks, note } = saved(mergeTaskAsks({ asks: [ask(1), ask(2)] }, [{ id: "A1", status: "done" }], NOW));
    expect(asks).toEqual([ask(1, { status: "done", changedAt: NOW }), ask(2)]);
    expect(note).toBe("Asks saved; 1 open.");
    expect(asksBlock(asks, NOW)).toBe("[Wink asks list - 1 open.]\n- A2 open: ask number 2");
  });

  it("updates the open ask with the same words instead of adding a twin", () => {
    const { asks } = saved(mergeTaskAsks({ asks: [ask(1, { ask: "Fix the login redirect" })] }, [{ ask: "fix the LOGIN  redirect", status: "building" }], NOW));
    expect(asks).toEqual([ask(1, { ask: "Fix the login redirect", status: "building", changedAt: NOW })]);
  });

  it("keeps two 81-character asks distinct through clipping, reload and repeats", () => {
    const threadId = "ask-identity";
    const packet = seedTaskResumePacket({ botId: "fixture", threadId, text: "Check inventory", messageId: "m1", now: NOW, turnsAtWrite: 0 });
    const prefix = "x".repeat(80);
    const display = "x".repeat(79) + "…";
    const parse = (ask: string, status: string, ref: string) =>
      taskStateUpdateSchema([]).parse({ fromBotId: packet.botId, fromThreadId: threadId, asks: [{ ask, status, ref }] }).asks!;
    const first = saved(mergeTaskAsks(packet, parse(prefix + "a", "building", "job-1"), NOW));
    const second = saved(mergeTaskAsks(first, parse(prefix + "b", "waiting-for-user", "job-2"), NOW + 1));
    expect(second.asks).toMatchObject([
      { id: "A1", ask: display, status: "building", ref: "job-1" },
      { id: "A2", ask: display, status: "waiting-for-user", ref: "job-2" },
    ]);
    writeTaskResumePacket({ ...packet, asks: second.asks, lastAskId: second.lastAskId });
    const restored = readTaskResumePacket(threadId)!;
    expect(restored.asks).toEqual(second.asks);
    const replay = saved(mergeTaskAsks(restored, [
      ...parse(prefix + "b", "building", "job-3"),
      ...parse(prefix + "a", "open", ""),
      { id: "a2", status: "done" },
    ], NOW + 2));
    expect(replay.lastAskId).toBe(2);
    expect(replay.asks).toMatchObject([
      { id: "A1", ask: display, status: "open" },
      { id: "A2", ask: display, status: "done", ref: "job-3" },
    ]);
    expect(replay.asks[0]).not.toHaveProperty("ref");
  });

  it("never treats an old clipped display as proof of a full match", () => {
    const display = "x".repeat(79) + "…";
    const original = ask(1, { ask: display });
    const full = "x".repeat(80) + " export";
    const result = saved(mergeTaskAsks({ asks: [original] }, [
      { ask: full, status: "open" },
      { ask: full.toUpperCase(), status: "building" },
      { id: "A2", ask: display, status: "waiting-for-user" },
      { ask: full, status: "building" },
    ], NOW));
    expect(result.asks).toMatchObject([original, { id: "A2", ask: display, status: "building" }]);
    expect(result.lastAskId).toBe(2);
  });

  it("keeps an obsolete filing key from closing an ask renamed by ID", () => {
    const original = "x".repeat(80) + "a";
    const filed = fileLeftovers(undefined, [{ ask: original }], NOW)!;
    const renamed = saved(mergeTaskAsks(filed, [{ id: "A1", ask: "Check search", status: "open" }], NOW + 1));
    const replay = saved(mergeTaskAsks(renamed, [{ ask: original, status: "done" }], NOW + 2));
    expect(replay.asks).toMatchObject([
      { id: "A1", ask: "Check search", status: "open" },
      { id: "A2", status: "done" },
    ]);
    expect(asksBlock(renamed.asks, NOW + 2)).toContain("A1 open unchecked");
    expect(fileLeftovers(renamed, [{ ask: "Check search" }], NOW + 2)).toBeNull();
    expect(fileLeftovers(renamed, [{ ask: original }], NOW + 2)?.lastAskId).toBe(2);
  });

  it("ignores supplied identity marks even on direct updates", () => {
    const original = "x".repeat(80) + "a";
    const book = saved(mergeTaskAsks(undefined, [{ ask: original, status: "open" }], NOW));
    const forged = { ask: "Other work", status: "done" as const, matchKey: book.asks[0].matchKey };
    const replay = saved(mergeTaskAsks(book, [forged], NOW + 1));
    expect(replay.asks).toMatchObject([{ id: "A1", status: "open" }, { id: "A2", status: "done" }]);
    expect(replay.asks[1]).not.toHaveProperty("matchKey");
  });

  it("never treats a legacy ellipsis as a full match after punctuation is stripped", () => {
    const display = "x".repeat(79) + "…";
    const legacy = ask(1, { ask: display });
    const result = saved(mergeTaskAsks({ asks: [legacy] }, [{ ask: display + "?", status: "done" }], NOW));
    expect(result.asks).toMatchObject([legacy, { id: "A2", status: "done" }]);
  });

  it("matches full titles across filing and ID edits without changing reminders", () => {
    const first = "x".repeat(80) + "a";
    const next = "x".repeat(80) + "b";
    const update = (ask: string, id?: string) => ({ ask, id, status: "open" as const });
    const added = saved(mergeTaskAsks(undefined, [update(first)], NOW));
    expect(added.asks[0].ask).toHaveLength(80);
    expect(asksBlock(added.asks, NOW)).not.toContain("unchecked");
    expect(asksBlock(added.asks, NOW + ASK_VERDICT_MS)).toContain("needs verdict");
    expect(fileLeftovers(added, [{ ask: first }], NOW)).toBeNull();
    const edited = saved(mergeTaskAsks(added, [update(next, "A1"), update(next), update(first)], NOW + 1));
    expect(edited.note).toContain("added A2; merged into A1");
    const short = saved(mergeTaskAsks(edited, [update("New title", "A1"), update("New title"), update(next)], NOW + 2));
    expect(short.note).toContain("added A3; merged into A1");
    const filed = fileLeftovers(undefined, [{ ask: first }], NOW)!;
    const repeated = saved(mergeTaskAsks(filed, [update(first), update(next)], NOW + 1));
    expect(repeated.note).toContain("added A2; merged into A1");
    expect(asksBlock(repeated.asks, NOW + 1)).toContain("A1 open unchecked");
  });

  it("restarts an ask's clock when the bot raises it again unchanged", () => {
    const { asks } = saved(mergeTaskAsks({ asks: [ask(1, { status: "waiting-for-user", changedAt: 0 })] }, [{ id: "A1", status: "waiting-for-user" }], NOW));
    expect(asks).toEqual([ask(1, { status: "waiting-for-user", changedAt: NOW })]);
    expect(asksNudge(asks, NOW, "thanks")).toBe("");
  });

  it("tells every bot to file a yes to its own proposal as an ask not started yet", () => {
    expect(TASK_ASKS_PROMPT).toContain("Add each ask the user makes to update_task_state asks in the same turn, counting a yes to something you proposed; open means not started yet.");
  });

  it("tells every bot the plan, building asks and the asks list are its only lists for asks and work", () => {
    expect(TASK_ASKS_PROMPT).toContain("Keep three lists for asks and work only: the plan is the to-do for now, asks marked building are the sprint, and the asks list holds every open ask; never start a separate list file, and keep your other records.");
  });

  it("keeps a decided ask not started under newer ones and reopens a declined one by id", () => {
    const decided = saved(mergeTaskAsks(undefined, [{ ask: "Fold decided work into asks", status: "open" }, { ask: "Old idea", status: "declined" }], NOW - 2 * HOUR));
    let asks: TaskAsk[] = decided.asks;
    for (let index = 0; index < 45; index += 1) asks = saved(mergeTaskAsks({ asks, lastAskId: index + 2 }, [{ ask: `newer ${index}`, status: "open" }], NOW)).asks;
    expect(asks[0]).toEqual({ id: "A1", ask: "Fold decided work into asks", status: "open", at: NOW - 2 * HOUR, changedAt: NOW - 2 * HOUR });
    expect(asks.map((item) => item.id)).not.toContain("A2");
    expect(listed(asksBlock(asks, NOW))).toHaveLength(46);
    expect(asksBlock(asks, NOW, true)).toContain("- A1 open: Fold decided work into asks");
    const declined = [ask(1), ask(2, { status: "declined" })];
    const reopened = saved(mergeTaskAsks({ asks: declined }, [{ id: "A2", status: "open" }], NOW)).asks;
    expect(reopened[1]).toEqual(ask(2, { changedAt: NOW }));
    expect(saved(mergeTaskAsks({ asks: declined }, [{ ask: "ask number 2", status: "open" }], NOW)).asks.map((item) => [item.id, item.status])).toEqual([["A1", "open"], ["A2", "declined"], ["A3", "open"]]);
  });

it("lists all 221 open asks on an ordinary turn, not the oldest five", () => {
    const open = Array.from({ length: 221 }, (_, index) => ask(index + 1, { ask: `${"x".repeat(70)} ${index + 1}`.slice(0, 80), at: NOW - 10 * 24 * HOUR, changedAt: NOW - 10 * 24 * HOUR }));
    const listed = asksNudge(open, NOW, "thanks").split("\n").filter((line) => line.startsWith("- A"));
    expect(listed).toHaveLength(221);
  });

  it("refuses an unknown id and a new ask with no words", () => {
    expect(mergeTaskAsks({ asks: [ask(1)] }, [{ id: "A9", status: "done" }], NOW)).toEqual({ error: "Unknown ask id A9. Open asks: A1." });
    expect(mergeTaskAsks({ asks: [ask(1)] }, [{ status: "open" }], NOW)).toEqual({ error: "A new ask needs ask, the user's words in brief; send id to update one." });
  });

  it("drops the oldest closed asks past 40 and never refuses an open one", () => {
    const kept = Array.from({ length: 40 }, (_, index) => ask(index + 1, { status: index < 3 ? "done" : "open" }));
    const { asks } = saved(mergeTaskAsks({ asks: kept }, [{ ask: "One more", status: "open" }, { ask: "And another", status: "open" }], NOW));
    expect(asks.map((item) => item.id)).toEqual([...Array.from({ length: 38 }, (_, index) => `A${index + 3}`), "A41", "A42"]);
    const open = Array.from({ length: 40 }, (_, index) => ask(index + 1));
    const forty = saved(mergeTaskAsks({ asks: open }, [{ ask: "The 41st", status: "open" }], NOW));
    expect(forty.asks.map((item) => item.id)).toEqual(Array.from({ length: 41 }, (_, index) => `A${index + 1}`));
    expect(forty.note).toBe("Asks saved: added A41; 41 open.");
    let many: TaskAsk[] = forty.asks;
    for (let index = 42; index <= 100; index += 1) many = saved(mergeTaskAsks({ asks: many }, [{ ask: `ask ${index}`, status: "open" }], NOW)).asks;
    expect(many).toHaveLength(100);
    expect(many.at(-1)).toMatchObject({ id: "A100", ask: "ask 100", status: "open" });
  });

  it("never gives a closed id that fell off to a new ask", () => {
    const open = Array.from({ length: 41 }, (_, index) => ask(index + 1));
    const closed = saved(mergeTaskAsks({ asks: open }, [{ id: "A41", status: "done" }], NOW));
    expect(closed.asks.map((item) => item.id)).not.toContain("A41");
    const added = saved(mergeTaskAsks(closed, [{ ask: "A new one", status: "open" }], NOW));
    expect(added.asks.at(-1)).toMatchObject({ id: "A42", ask: "A new one" });
    expect(addQuestionAsk(added, "Ship it?", [], NOW)?.asks.at(-1)?.id).toBe("A43");
    expect(mergeTaskAsks(added, [{ id: "A41", status: "building" }], NOW)).toEqual({ error: expect.stringMatching(/^Unknown ask id A41\./) });
  });

  it("lists 300 full-length asks on every path that carries the list", () => {
    const open = Array.from({ length: 300 }, (_, index) => ask(index + 1, { ask: "가".repeat(80), ref: "r".repeat(80) }));
    const old = open.map(({ ref: _, ...item }) => ({ ...item, changedAt: NOW - 4 * DAY }));
    expect(listed(asksBlock(open, NOW))).toHaveLength(300);
    expect(listed(asksNudge(open, NOW, "status?"))).toHaveLength(300);
    expect(listed(asksNudge(old, NOW, "thanks"))).toHaveLength(300);
    expect(listed(taskRecordBlock(record(open), 6_000, { now: NOW }))).toHaveLength(300);
    expect(rotatedAsks(open, NOW)).toBeNull();
    expect(asksBlock(open, NOW).split("\n")[0]).toBe("[Wink asks list - 300 open.]");
  });

  it("rotates least recently shown first past the byte ceiling and counts the rest in the header", () => {
    const open = Array.from({ length: 600 }, (_, index) => ask(index + 1, { ask: "가".repeat(80), ref: "r".repeat(80) }));
    const first = asksBlock(open, NOW);
    const shown = listed(first);
    expect(Buffer.byteLength(shown.join("\n"), "utf8")).toBeLessThanOrEqual(MAX_STATUS_ASKS_BYTES);
    expect(first.split("\n")[0]).toBe(`[Wink asks list - 600 open. ${600 - shown.length} more wait for the next turn, least recently shown first.]`);
    const ids = rotatedAsks(open, NOW)!;
    expect(ids).toEqual(shown.map((line) => line.split(" ")[1]));
    const stamped = open.map((item) => ids.includes(item.id) ? { ...item, shown: NOW } : item);
    const next = listed(asksBlock(stamped, NOW + 1)).map((line) => line.split(" ")[1]);
    expect(next).toEqual(expect.arrayContaining(open.filter((item) => !ids.includes(item.id)).map((item) => item.id)));
    expect(new Set([...ids, ...next]).size).toBe(600);
  });

  it("keeps parked asks under the byte ceiling and rotates them with the open ones", () => {
    const parked = Array.from({ length: 1_000 }, (_, index) => ask(index + 1, { ask: "가".repeat(80), until: NOW + DAY + index }));
    for (const block of [asksBlock(parked, NOW), asksNudge(parked, NOW, "status?")]) {
      expect(Buffer.byteLength(listed(block).join("\n"), "utf8")).toBeLessThanOrEqual(MAX_STATUS_ASKS_BYTES);
    }
    const ids = rotatedAsks(parked, NOW)!;
    expect(ids).toEqual(listed(asksBlock(parked, NOW)).map((line) => line.split(" ")[1]));
    const next = listed(asksBlock(parked.map((item) => ids.includes(item.id) ? { ...item, shown: NOW } : item), NOW + 1)).map((line) => line.split(" ")[1]);
    expect(next[0]).not.toBe(ids[0]);
  });

  it.each(["open", "building", "waiting-for-user"] as const)("flags a %s ask with no ref and no change for 3 days as needing a verdict", (status) => {
    const fresh = ask(1, { status, changedAt: NOW - ASK_VERDICT_MS + 1 });
    const due = ask(2, { status, changedAt: NOW - ASK_VERDICT_MS });
    const block = asksBlock([fresh, due], NOW);
    expect(block).toContain(`- A2 ${status} needs verdict 11-12`);
    expect(block).toContain(status === "waiting-for-user" ? `- A1 ${status} 11-12` : `- A1 ${status}: ask number 1`);
    const checkedAt = { [`A1:${fresh.at}`]: NOW };
    expect(asksNudge([fresh], NOW, "thanks", [], false, checkedAt)).toBe("");
    expect(listed(asksNudge([fresh, due], NOW, "thanks", [], false, checkedAt))).toEqual([`- A2 ${status} needs verdict 11-12: ask number 2`]);
  });

  it("flags a waiting-for-user ask with a ref and no change for 3 days, to check whether the user already did their part", () => {
    const waiting = ask(1, { status: "waiting-for-user", ref: "VM ready", changedAt: NOW - 4 * DAY });
    expect(listed(asksNudge([waiting], NOW, "thanks"))).toEqual(["- A1 waiting-for-user needs verdict 11-12: ask number 1 (VM ready)"]);
    expect(asksBlock([waiting], NOW)).toContain("1 needs a verdict: no ref and no change in 3+ days, or waiting on the user that long, so check whether the user already did their part, then build, park or close it yourself");
  });

  it("never flags a fresh waiting ask, an open or building ask with a ref, or a parked one", () => {
    for (const quiet of [
      ask(1, { status: "waiting-for-user", ref: "VM ready", changedAt: NOW - 2 * DAY }),
      ask(2, { status: "building", ref: "PR #3", changedAt: 0 }),
      ask(3, { ref: "PR #4", changedAt: 0 }),
      ask(4, { ref: "VM ready", until: NOW + DAY, changedAt: 0 }),
    ]) expect(asksNudge([quiet], NOW, "thanks", [], false, { [`${quiet.id}:${quiet.at}`]: NOW }), quiet.id).toBe("");
  });

  it("brings the newest asks waiting on the user to a typed reply, so a bare done reaches the one they finished", () => {
    const vm = ask(1, { ask: "Set up the teacher VM", status: "waiting-for-user", ref: "VM ready; his logins", changedAt: NOW - 2 * DAY });
    expect(asksNudge([vm], NOW, "done", [], true).split("\n")).toEqual([
      "[Wink asks waiting on the user - 1 open, newest first. If this message finishes or answers one, update it by ID and go on; otherwise leave them alone and do not nag.]",
      "- A1 waiting-for-user 11-12: Set up the teacher VM (VM ready; his logins)",
    ]);
    expect(asksNudge([vm], NOW, "done")).toBe("");
    expect(asksNudge([vm], NOW, "status?", [], true)).not.toContain("waiting on the user -");
    const many = Array.from({ length: 30 }, (_, index) => ask(index + 1, { status: "waiting-for-user", ref: "VM ready", changedAt: NOW - DAY + index }));
    expect(asksNudge(many, NOW, "done", [], true).split("\n").slice(1)).toEqual(["- A30 waiting-for-user 11-12: ask number 30 (VM ready)", "- A29 waiting-for-user 11-12: ask number 29 (VM ready)", "- A28 waiting-for-user 11-12: ask number 28 (VM ready)", "- +27 more waiting on the user; a status question lists them"]);
  });

  it("shows at most 3 stale waiting asks for a verdict on an ordinary turn, a full list too, and every one on a status question", () => {
    const many = Array.from({ length: 30 }, (_, index) => ask(index + 1, { status: "waiting-for-user", ref: "VM ready", changedAt: NOW - 4 * DAY }));
    for (const typed of [false, true]) {
      const block = asksNudge(many, NOW, "thanks", [], typed);
      expect(listed(block).filter((line) => line.includes("needs verdict"))).toEqual(["- A1 waiting-for-user needs verdict 11-12: ask number 1 (VM ready)", "- A2 waiting-for-user needs verdict 11-12: ask number 2 (VM ready)", "- A3 waiting-for-user needs verdict 11-12: ask number 3 (VM ready)"]);
      expect(block).toContain("30 need a verdict");
      expect(block).toContain(" 27 more show on a status question.");
      expect(listed(block)).toHaveLength(typed ? 6 : 3);
    }
    expect(listed(asksNudge(many, NOW, "status?"))).toHaveLength(30);
    const full = listed(taskRecordBlock(record(many), 6_000, { now: NOW }));
    expect([full.length, full.filter((line) => line.includes("needs verdict")).length], "a compacted turn's full list").toEqual([30, 3]);
    const stale = Array.from({ length: 5 }, (_, index) => ask(index + 1, { changedAt: NOW - 4 * DAY }));
    expect(listed(asksNudge(stale, NOW, "thanks"))).toHaveLength(5);
  });

  it("names a stale waiting ask the verdict rows held back, by its words or its ref, without a fourth verdict", () => {
    const many = Array.from({ length: 30 }, (_, index) => ask(index + 1, { status: "waiting-for-user", ref: "VM ready", changedAt: NOW - 4 * DAY + index }));
    many[3] = ask(4, { ask: "Set up the amber satellite", status: "waiting-for-user", ref: "zircon observatory", changedAt: NOW - 4 * DAY + 3 });
    const plain = Array.from({ length: 5 }, (_, index) => ask(index + 31, { changedAt: NOW - 4 * DAY }));
    for (const text of ["amber satellite done", "zircon observatory done"]) {
      for (const asks of [many, [...many, ...plain]]) {
        const rows = listed(asksNudge(asks, NOW, text, [], true));
        expect(rows, text).toContain("- A4 waiting-for-user 11-12: Set up the amber satellite (zircon observatory)");
        expect(rows.filter((line) => line.includes("waiting-for-user needs verdict")).map((line) => line.split(" ")[1]), text).toEqual(["A1", "A2", "A3"]);
        expect(rows.filter((line) => line.includes("open needs verdict")), text).toHaveLength(asks.length - many.length);
      }
    }
  });

  it("names an ask the verdict budget left out", () => {
    const old = Array.from({ length: 550 }, (_, index) => ask(index + 1, { ask: "가".repeat(80), changedAt: NOW - 4 * DAY }));
    const waits = [551, 552, 553, 554].map((id) => ask(id, { ask: id === 551 ? "Set up the amber satellite" : `wait ${id}`, status: "waiting-for-user", ref: "VM ready", changedAt: NOW - 4 * DAY }));
    const sent = asksNudge([...old, ...waits], NOW, "amber satellite done", [], true);
    expect(sent).not.toContain("- A551 waiting-for-user needs verdict");
    expect(listed(sent)).toContain("- A551 waiting-for-user 11-12: Set up the amber satellite (VM ready)");
  });

  it("lets a ref add a name match but never take away a title's", () => {
    const asks = [ask(1, { ask: "Set up the amber satellite" }), ...[2, 3, 4].map((id) => ask(id, { ref: "amber satellite" }))];
    expect(listed(asksNudge(asks, NOW, "amber satellite done"))).toEqual(["- A1 open 11-12: Set up the amber satellite"]);
  });

  it("keeps question cards and promises moved to waiting out of the waiting rows", () => {
    const vm = ask(1, { ask: "Set up the teacher VM", status: "waiting-for-user", ref: "VM ready", changedAt: NOW - 2 * DAY });
    const moved = [2, 3, 4].map((id) => ask(id, { status: "waiting-for-user", kind: id === 4 ? "promise" : "question" }));
    expect(asksNudge([vm, ...moved], NOW, "done", [], true).split("\n")).toEqual([
      "[Wink asks waiting on the user - 1 open, newest first. If this message finishes or answers one, update it by ID and go on; otherwise leave them alone and do not nag.]",
      "- A1 waiting-for-user 11-12: Set up the teacher VM (VM ready)",
    ]);
  });

  it("picks the rows once per turn, so 20,000 waiting asks render quickly", () => {
    const asks = Array.from({ length: 20_000 }, (_, index) => ask(index + 1, { status: "waiting-for-user", ref: "VM ready", changedAt: NOW - 4 * DAY + index }));
    const start = performance.now();
    expect(listed(asksNudge(asks, NOW, "thanks", [], true))).toHaveLength(6);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("moves on to the least recently shown stale waiting asks, so daily typed turns reach all 30 before one repeats", () => {
    let asks = Array.from({ length: 30 }, (_, index) => ask(index + 1, { status: "waiting-for-user", ref: "VM ready", changedAt: NOW - 4 * DAY + index }));
    const verdicts = (sent: string) => listed(sent).filter((line) => line.includes("needs verdict")).map((line) => line.split(" ")[1]);
    expect(shownVerdicts(asks, asksNudge(asks, NOW, "done", [], true)), "never the passive rows A30, A29, A28").toEqual(["A1", "A2", "A3"]);
    const turns: string[][] = [];
    for (let turn = 0; turn < 12; turn++) {
      const now = NOW + turn * DAY;
      const sent = asksNudge(asks, now, ["thanks", "hello", "sounds good", "nice", "got it"][turn % 5]!, [], true);
      turns.push(verdicts(sent));
      const ids = shownVerdicts(asks, sent);
      asks = asks.map((item) => ids.includes(item.id) ? { ...item, shown: now } : item);
    }
    expect(turns.slice(0, 10).flat()).toEqual(asks.map((item) => item.id));
    expect(turns.slice(10)).toEqual([["A1", "A2", "A3"], ["A4", "A5", "A6"]]);
  });


  it("shows the work in progress with its ref and leaves parked work out of a typed reply", () => {
    const asks = [ask(1, { status: "building", ref: "PR #3", changedAt: 0 }), ask(2, { ref: "VM ready", until: NOW + DAY, changedAt: 0 })];
    expect(listed(asksNudge(asks, NOW, "done", [], true))).toEqual(["- A1 building: ask number 1 (PR #3)"]);
    expect(asksNudge(asks, NOW, "done", [], false, { [`A1:${asks[0]!.at}`]: NOW })).toBe("");
  });

  it("keeps the verdict nudge on an engine's own ask worded as a question, and spares a filed leftover only while unchecked", () => {
    const own = ask(1, { ask: "Could you fix the login redirect?", changedAt: NOW - ASK_VERDICT_MS });
    expect(listed(asksNudge([own], NOW, "thanks"))).toEqual(["- A1 open needs verdict 11-12: Could you fix the login redirect?"]);
    const filed = fileLeftovers({ asks: [], lastAskId: 0 }, [{ ask: "Could you fix the login redirect?" }], NOW - ASK_VERDICT_MS)!.asks[0]!;
    expect(asksBlock([{ ...filed, shown: NOW - ASK_VERDICT_MS }], NOW)).not.toContain("needs verdict");
    const waiting = saved(mergeTaskAsks({ asks: [filed], lastAskId: 1 }, [{ id: "A1", status: "waiting-for-user", ref: "APK on the drive" }], NOW - ASK_VERDICT_MS)).asks;
    expect(listed(asksNudge(waiting, NOW, "done", [], true))).toEqual(["- A1 waiting-for-user needs verdict 11-09: Could you fix the login redirect? (APK on the drive)"]);
  });

  it("never takes a path in another case for a repeat of an ask filed without a key", () => {
    const done = ask(1, { ask: "Could you fix src/Header.ts?", status: "done" });
    const added = fileLeftovers({ asks: [done], lastAskId: 1 }, [{ ask: "Could you fix src/header.ts?" }, { ask: "Could you fix src/Header.ts" }], NOW);
    expect(added?.asks.map((item) => item.ask)).toEqual(["Could you fix src/Header.ts?", "Could you fix src/header.ts?"]);
    expect(fileLeftovers({ asks: [ask(1, { ask: "COULD you fix the Header" })], lastAskId: 1 }, [{ ask: "could you fix the header." }], NOW), "plain words still match in any case").toBeNull();
  });

  it("lists only the asks needing a verdict on an ordinary turn, and the full list on a status turn or a fresh session", () => {
    const asks = [...Array.from({ length: 20 }, (_, index) => ask(index + 1)), ask(21, { changedAt: 0 })];
    expect(asksNudge(asks, NOW, "thanks").split("\n")).toEqual([
      "[Wink asks list - 21 open, 1 needs a verdict: no ref and no change in 3+ days, so build, park or close it yourself, and ask the user about at most 3 at a time. 20 more show on a status question.]",
      "- A21 open needs verdict 11-12: ask number 21",
    ]);
    expect(asksNudge(asks.slice(0, 20), NOW, "thanks")).toBe("");
    expect(listed(asksNudge(asks, NOW, "status?"))).toHaveLength(21);
    const backlog = Array.from({ length: 1_000 }, (_, index) => ask(index + 1, { ask: "가".repeat(80), changedAt: 0 }));
    expect(Buffer.byteLength(listed(asksNudge(backlog, NOW, "thanks")).join("\n"), "utf8")).toBeLessThanOrEqual(MAX_STATUS_ASKS_BYTES);
    expect(listed(taskRecordBlock(record(asks), 6_000, { now: NOW }))).toHaveLength(21);
    const header = [...asks.slice(0, 20), ask(22, { ask: "make the header smaller on phone" }), ask(21, { changedAt: 0 })];
    expect(listed(asksNudge(header, NOW, "the header on phone"))).toEqual(["- A21 open needs verdict 11-12: ask number 21", "- A22 open 11-12: make the header smaller on phone"]);
  });

  it("never flags or lists a closed ask", () => {
    const old = [ask(1, { status: "done", changedAt: 0 }), ask(2, { status: "declined", changedAt: 0 })];
    expect(asksBlock(old, NOW)).toBe("");
    expect(asksBlock(undefined, NOW)).toBe("");
    expect(asksNudge(old, NOW, "status?")).toBe("");
  });

  it("lists asks needing a verdict first, then the oldest, every one of them", () => {
    const asks = [...Array.from({ length: 6 }, (_, index) => ask(index + 1)), ask(7, { changedAt: 0 })];
    expect(asksBlock(asks, NOW).split("\n")).toEqual([
      "[Wink asks list - 7 open, 1 needs a verdict: no ref and no change in 3+ days, so build, park or close it yourself, and ask the user about at most 3 at a time.]",
      "- A7 open needs verdict 11-12: ask number 7",
      ...[1, 2, 3, 4, 5, 6].map((id) => `- A${id} open: ask number ${id}`),
    ]);
  });

  it("lists every open ask on a status turn", () => {
    const asks = Array.from({ length: 8 }, (_, index) => ask(index + 1));
    const block = asksNudge(asks, NOW, "Morning! Where are we?");
    expect(block.split("\n")[0]).toBe("[Wink asks list - 8 open. Build any summary or status from this list.]");
    expect(block.split("\n")).toHaveLength(9);
    expect(asksBlock(asks, NOW, true)).toBe(block);
  });

  it.each(["Give me the morning summary", "status?", "write the release notes", "recap please", "what's left", "오늘 현황 정리해줘", "요약"])(
    "treats %j as a status turn",
    (text) => expect(isStatusTurn(text)).toBe(true),
  );

  it("lists every open ask for sprint and timeline questions in either language", () => {
    const asks = [ask(1), ask(2, { status: "building" }), ask(3, { status: "done" })];
    for (const text of ["check timeline", "SPRINT", "스프린트는?", "타임라인 확인"]) {
      expect(asksNudge(asks, NOW, text, [], true), text).toBe(asksBlock(asks, NOW, true));
    }
    expect(isStatusTurn("sprinting")).toBe(false);
  });

  it("shows the newest three building asks only on typed turns and never lists an ask twice", () => {
    const building = (id: number, changedAt = NOW + id) => ask(id, { status: "building", changedAt });
    const asks = [building(1, NOW + 6), building(2), building(3), building(4), { ...building(5), ask: "Resize calendar" },
      building(6, NOW - 4 * DAY), { ...building(7), shown: 0 }];
    const nudge = asksNudge(asks, NOW, "Resize calendar", [], true);
    expect(listed(nudge).map(row => row.split(" ")[1])).toEqual(["A6", "A7", "A1", "A5", "A4"]);
    expect(nudge).toContain("+2 more building");
    expect(asksNudge([building(1)], NOW, "hi")).toBe("");
    expect(asksNudge([], NOW, "hi", [], true)).toBe("");
    expect(listed(asksNudge(asks, NOW, "status", [], true))).toHaveLength(7);
  });

  it.each(["thanks", "fix the login bug", "진행해"])("treats %j as an ordinary turn", (text) => {
    expect(isStatusTurn(text)).toBe(false);
  });

  it("keeps the injected block small", () => {
    const list = (count: number) => Array.from({ length: count }, (_, index) => ask(index + 1, {
      ask: "Review the model picker look row",
      ...(index % 3 ? {} : { status: "waiting-for-user" as const, ref: `PR #${1300 + index}` }),
    }));
    expect(asksBlock(list(0), NOW)).toBe("");
    expect(tokens(asksBlock(list(5), NOW))).toBeLessThanOrEqual(150);
    expect(tokens(asksBlock(list(30), NOW))).toBeLessThanOrEqual(700);
    expect(tokens(asksBlock(list(30), NOW, true))).toBeLessThanOrEqual(700);
  });

  it("keeps every open ask on one short line with its words; waiting and verdict rows stay full", () => {
    const asks = [
      ask(1, { status: "building", ref: "PR #7", choices: "a or b" }),
      ask(2, { status: "waiting-for-user", ref: "PR #8" }),
      ask(3, { at: NOW - 4 * DAY, changedAt: NOW - 4 * DAY }),
      ask(4, { kind: "question" }),
    ];
    expect(listed(asksBlock(asks, NOW, true))).toEqual([
      "- A3 open needs verdict 11-08: ask number 3",
      "- A1 building: ask number 1 (PR #7)",
      "- A2 waiting-for-user 11-12: ask number 2 (PR #8)",
      "- A4 open question: ask number 4",
    ]);
  });

  describe("cleanup", () => {
    const parkedAsk = (id: number, until: number, overrides: Partial<TaskAsk> = {}) => ask(id, { until, ...overrides });
    const NOV = (day: number) => new Date(2026, 10, day).getTime();

    it("adds nothing for an empty list", () => {
      expect(asksBlock([], NOW)).toBe("");
      expect(asksNudge([], NOW, "status?")).toBe("");
      expect(asksNudge([], NOW, "thanks")).toBe("");
      expect(rotatedAsks([], NOW)).toBeNull();
    });

    it("lists a single ask", () => {
      expect(asksNudge([ask(1, { ref: "PR #9" })], NOW, "status?")).toBe("[Wink asks list - 1 open. Build any summary or status from this list.]\n- A1 open: ask number 1 (PR #9)");
    });

    it("parks an ask with a required until date, saved as open so the user's screen shows it as before", () => {
      expect(mergeTaskAsks({ asks: [ask(1)] }, [{ id: "A1", status: "parked" }], NOW)).toEqual({ error: "A parked ask needs until, the future date it comes back, like 2026-12-01." });
      expect(mergeTaskAsks({ asks: [ask(1)] }, [{ id: "A1", status: "parked", until: "2026-11-01" }], NOW)).toEqual({ error: expect.stringMatching(/^A parked ask needs until/) });
      expect(mergeTaskAsks({ asks: [ask(1)] }, [{ id: "A1", status: "parked", until: "soon" }], NOW)).toEqual({ error: expect.stringMatching(/^A parked ask needs until/) });
      const parked = saved(mergeTaskAsks({ asks: [ask(1), ask(2)] }, [{ id: "A1", status: "parked", until: "2026-11-15" }, { ask: "Renew the domain", status: "parked", until: "2026-11-20T09:00:00" }], NOW));
      expect(parked.asks[0]).toEqual(ask(1, { status: "open", until: NOV(15), changedAt: NOW }));
      expect(parked.asks[2]).toMatchObject({ id: "A3", status: "open", until: new Date(2026, 10, 20, 9).getTime() });
      expect(parked.note).toBe("Asks saved: added A3; 1 open, 2 parked.");
      expect(asksBlock(parked.asks, NOW).split("\n")).toEqual(["[Wink asks list - 1 open.]", "- A2 open: ask number 2", "- A1 parked back 11-15: ask number 1", "- A3 parked back 11-20: Renew the domain"]);
      const back = saved(mergeTaskAsks(parked, [{ id: "A1", status: "building" }], NOW));
      expect(back.asks[0]).not.toHaveProperty("until");
    });

    it("shows only the parked lines when every ask is parked, and never nags an ordinary turn", () => {
      const asks = [parkedAsk(1, NOV(20), { changedAt: 0 }), parkedAsk(2, NOV(14), { changedAt: 0 })];
      expect(asksNudge(asks, NOW, "status?").split("\n")).toEqual(["[Wink asks list - 0 open. Build any summary or status from this list.]", "- A2 parked back 11-14: ask number 2", "- A1 parked back 11-20: ask number 1"]);
      expect(asksNudge(asks, NOW, "thanks")).toBe("");
    });

    it("brings a parked ask back as open on its date, with its verdict clock started then", () => {
      const asks = [parkedAsk(1, NOV(12), { changedAt: NOW - 30 * DAY }), parkedAsk(2, NOV(20))];
      expect(asksBlock(asks, NOW).split("\n")).toEqual(["[Wink asks list - 1 open.]", "- A1 open: ask number 1", "- A2 parked back 11-20: ask number 2"]);
      expect(asksBlock(asks, NOV(15) + 1)).toContain("- A1 open needs verdict 11-12: ask number 1");
      expect(saved(mergeTaskAsks({ asks }, [{ ask: "One more", status: "open" }], NOW)).note).toBe("Asks saved: added A3; 2 open, 1 parked.");
    });

    it("merges an exact repeat of an open ask and says so", () => {
      const first = saved(mergeTaskAsks(undefined, [{ ask: "Show every open ask in the asks list", status: "open" }], NOW - HOUR));
      const again = saved(mergeTaskAsks(first, [{ ask: "show every OPEN ask in the  asks list", status: "building", ref: "PR #2000" }], NOW));
      expect(again.asks).toEqual([{ id: "A1", ask: "Show every open ask in the asks list", status: "building", ref: "PR #2000", at: NOW - HOUR, changedAt: NOW }]);
      expect(again.note).toBe("Asks saved: merged into A1; 1 open.");
      const other = saved(mergeTaskAsks({ asks: [ask(1, { ask: "Fix the login redirect" })] }, [{ ask: "Fix the logout redirect", status: "open" }], NOW));
      expect(other.note).toBe("Asks saved: added A2; 2 open.");
      expect(saved(mergeTaskAsks({ asks: [ask(1, { ask: "Fix the login redirect", status: "done" })] }, [{ ask: "fix the login redirect", status: "open" }], NOW)).note).toBe("Asks saved: added A2; 1 open.");
    });

    it("shows a parked ask in words and merges a repeat into it", () => {
      const glasses = parkedAsk(961, NOV(25), { ask: "glasses prompter demo" });
      expect(asksBlock([glasses], NOW)).toContain("- A961 parked back 11-25: glasses prompter demo");
      const again = saved(mergeTaskAsks({ asks: [glasses] }, [{ ask: "Glasses prompter demo", status: "parked", until: "2026-11-25" }], NOW));
      expect(again.asks).toHaveLength(1);
      expect(again.note).toBe("Asks saved: merged into A961; 0 open, 1 parked.");
    });

    it("brings the asks an ordinary turn names, and nothing when it names none", () => {
      const asks = [ask(1, { ask: "make the header smaller on phone" }), ask(2, { ask: "add dark mode to settings" }), parkedAsk(3, NOV(20), { ask: "email export for the report" })];
      const header = asksNudge(asks, NOW, "what did I ask you to change on the header?");
      expect(header.split("\n")).toEqual(["[Wink asks the user's message names - 1 of 3 open; a status question lists them all.]", "- A1 open 11-12: make the header smaller on phone"]);
      expect(asksNudge(asks, NOW, "when does the email export come back?")).toContain("- A3 parked back 11-20: email export for the report");
      expect(asksNudge(asks, NOW, "thanks")).toBe("");
      expect(asksNudge(asks, NOW, "ok do the next thing")).toBe("");
      expect(tokens(header)).toBeLessThanOrEqual(45);
    });

    it("names an ask by the words in its ref too", () => {
      const vm = ask(1, { ask: "Tell me when the setup is finished", status: "waiting-for-user", ref: "VM ready; his logins" });
      expect(listed(asksNudge([vm, ask(2)], NOW, "logins finished"))).toEqual(["- A1 waiting-for-user 11-12: Tell me when the setup is finished (VM ready; his logins)"]);
    });

    it("names at most 3 asks in about 100 tokens, and never on a word many asks share", () => {
      const asks = [
        ...["alpha bravo one", "alpha bravo two", "alpha bravo three"].map((words, index) => ask(index + 1, { ask: `ship the ${words} header` })),
        ...["charlie delta one", "charlie delta two", "charlie delta three"].map((words, index) => ask(index + 4, { ask: `ship the ${words} header` })),
      ];
      const named = asksNudge(asks, NOW, "where are the alpha bravo and charlie delta headers?");
      expect(listed(named).length).toBeGreaterThan(0);
      expect(listed(named).length).toBeLessThanOrEqual(3);
      expect(tokens(named)).toBeLessThanOrEqual(100);
      expect(asksNudge(asks, NOW, "what did I ask you to change on the header?")).toBe("");
      expect(asksNudge(asks, NOW, "ship the alpha build tonight")).toBe("");
    });

    it("keeps the same named asks when the shorter heading leaves room for another row", () => {
      const asks = [ask(1, { ask: "harbor pier red", key: "a".repeat(64) }), ask(2, { ask: "harbor pier blue", ref: "x".repeat(46) }), ask(3, { ask: "harbor pier black" })];
      const rows = (ownTools: boolean) => listed(asksNudge(asks, NOW, "harbor pier", [], true, {}, ownTools));
      expect(rows(true)).toEqual(rows(false));
    });

    it("clips a named ask too long for the budget instead of dropping it", () => {
      const title = "가나다라마바사아자차".repeat(8);
      const named = asksNudge([ask(1, { ask: title }), ask(2)], NOW, title);
      expect(named).toContain("- A1 open 11-12: 가나다라마바사아자차");
      expect(Buffer.byteLength(named, "utf8")).toBeLessThanOrEqual(300);
      expect(asksNudge([ask(1, { ask: "make the header smaller on phone" })], NOW, "the header on phone")).toContain("- A1 open 11-12: make the header smaller on phone\n".trimEnd());
    });

    it("brings the bot's asks from its other chats, without their ids", () => {
      const elsewhere = [ask(1, { ask: "make the header smaller on phone" }), parkedAsk(2, NOV(20), { ask: "email export for the report" })];
      expect(asksNudge(undefined, NOW, "what's left?", elsewhere).split("\n")).toEqual([
        "[Wink asks from the user's other chats with you - 2; update them in that chat.]",
        "- open 11-12: make the header smaller on phone",
        "- parked back 11-20: email export for the report",
      ]);
      expect(asksNudge([ask(3)], NOW, "the header please", elsewhere)).toContain("- open 11-12: make the header smaller on phone");
      expect(asksNudge([ask(3)], NOW, "thanks", elsewhere)).toBe("");
    });

    it("lists every ask in a room thread on a status turn, and only the one needing a verdict otherwise", () => {
      const room = Array.from({ length: 300 }, (_, index) => ask(index + 1, { ask: "r".repeat(80), changedAt: index ? NOW : NOW - 4 * DAY }));
      expect(listed(asksNudge(room, NOW, "@Bot where are we?"))).toHaveLength(300);
      expect(listed(asksNudge(room, NOW, "@Bot thanks"))).toEqual([`- A1 open needs verdict 11-12: ${"r".repeat(80)}`]);
      expect(listed(taskRecordBlock(record(room), 512, { now: NOW, allAsks: true }))).toHaveLength(300);
    });

    it("lists every ask in a fresh session after compaction, where the record rides", () => {
      const asks = Array.from({ length: 300 }, (_, index) => ask(index + 1, { ask: "c".repeat(80), ref: "PR #1" }));
      const block = taskRecordBlock(record(asks), 512, { now: NOW });
      expect(listed(block)).toHaveLength(300);
      expect(block).toContain("[Wink asks list - 300 open.]");
      expect(taskRecordBlock(record(asks), 512, { now: NOW, recovering: true, latestUserText: "continue" })).toContain(`${listed(block).at(-1)}`);
    });

    it("shows an ask edited mid-turn with its new words and status on the next list", () => {
      const before = [ask(1), ask(2)];
      expect(asksBlock(before, NOW)).toContain("- A1 open: ask number 1");
      const edited = saved(mergeTaskAsks({ asks: before }, [{ id: "A1", ask: "ask number one, reworded", status: "building", ref: "card X" }], NOW)).asks;
      expect(asksBlock(edited, NOW + 1).split("\n")).toEqual(["[Wink asks list - 2 open.]", "- A1 building: ask number one, reworded (card X)", "- A2 open: ask number 2"]);
    });

    it("never merges asks whose key words differ, even when most words match", () => {
      const french = saved(mergeTaskAsks(undefined, [{ ask: "Translate settings page into French", status: "open" }], NOW));
      const german = saved(mergeTaskAsks(french, [{ ask: "Translate settings page into German", status: "open" }], NOW));
      expect(german.note).toBe("Asks saved: added A2; 2 open.");
      expect(german.asks.map((item) => item.ask)).toEqual(["Translate settings page into French", "Translate settings page into German"]);
    });

    it("never merges two asks with the same words in another order", () => {
      const first = saved(mergeTaskAsks(undefined, [{ ask: "move header above footer", status: "open" }], NOW));
      const flipped = saved(mergeTaskAsks(first, [{ ask: "move footer above header", status: "open" }], NOW));
      expect(flipped.asks.map((item) => [item.id, item.ask, item.status])).toEqual([["A1", "move header above footer", "open"], ["A2", "move footer above header", "open"]]);
      expect(flipped.note).toBe("Asks saved: added A2; 2 open.");
    });

    it("merges a repeat into a parked ask, and the repeat's status wins", () => {
      const parked = saved(mergeTaskAsks(undefined, [{ ask: "Renew the domain", status: "parked", until: "2026-12-01" }], NOW));
      const again = saved(mergeTaskAsks(parked, [{ ask: "renew  the DOMAIN", status: "building" }], NOW));
      expect(again.asks).toHaveLength(1);
      expect(again.asks[0]).toMatchObject({ id: "A1", ask: "Renew the domain", status: "building" });
      expect(again.asks[0]).not.toHaveProperty("until");
      expect(again.note).toBe("Asks saved: merged into A1; 1 open.");
    });

    it("tells every bot the list is whole, how to park, that repeats merge and how to judge an old ask", () => {
      expect(TASK_ASKS_PROMPT).toContain("Wink lists every open ask in a fresh session and on a status question, otherwise the asks the user's words name and, on a message the user typed, the newest asks marked building or waiting on them, and merges a repeat into the ask it matches.");
      expect(TASK_ASKS_PROMPT).toContain("Park an ask with until when it waits on a date.");
      expect(TASK_ASKS_PROMPT).toContain("An ask with no ref, or waiting on the user, and no change in 3 days needs your verdict: build it (helper or time), park it or close it yourself, and ask the user about at most 3 at a time.");
      expect(TASK_ASKS_PROMPT).not.toMatch(/6\+? hours|raise them with the user now/);
    });
  });

  describe("skipped questions", () => {
    const question = (id: number, overrides: Partial<TaskAsk> = {}) => ask(id, { ask: `question ${id}?`, kind: "question", choices: "Yes / No", ...overrides });
    const GUIDE = " A question is your own card still unanswered on the user's screen: never re-ask it; close moot or answered ones.";

    it("files a skipped card as an open question with its choices, clipped to the ask limits", () => {
      expect(addQuestionAsk({ asks: [ask(1)] }, "  Ship   it now?  ", ["Ship", "Wait"], NOW)).toEqual({ asks: [
        ask(1),
        { id: "A2", ask: "Ship it now?", status: "open", kind: "question", choices: "Ship / Wait", at: NOW, changedAt: NOW },
      ], lastAskId: 2 });
      const [long] = addQuestionAsk(undefined, "q".repeat(500), ["c".repeat(200)], NOW)!.asks;
      expect(long).toMatchObject({ ask: `${"q".repeat(79)}…`, choices: `${"c".repeat(79)}…` });
      expect(addQuestionAsk(undefined, "Free text?", [], NOW)!.asks[0]).not.toHaveProperty("choices");
    });

    it("dedupes by words against open asks, and files again once the old one closed", () => {
      expect(addQuestionAsk({ asks: [question(1, { ask: "Ship it?" })] }, "ship  IT?", [], NOW)).toBeNull();
      expect(addQuestionAsk({ asks: [question(1, { ask: "Ship it?", status: "done" })] }, "Ship it?", [], NOW)?.asks.map((item) => item.id)).toEqual(["A1", "A2"]);
    });

    it("drops the oldest closed ask past 40 and files past 40 open", () => {
      const kept = Array.from({ length: 40 }, (_, index) => ask(index + 1, { status: index < 2 ? "done" : "open" }));
      expect(addQuestionAsk({ asks: kept }, "One more?", [], NOW)?.asks.map((item) => item.id)).toEqual([...Array.from({ length: 39 }, (_, index) => `A${index + 2}`), "A41"]);
      const open = Array.from({ length: 40 }, (_, index) => ask(index + 1));
      expect(addQuestionAsk({ asks: open }, "One more?", [], NOW)?.asks.map((item) => item.id)).toEqual(Array.from({ length: 41 }, (_, index) => `A${index + 1}`));
    });

    it("keeps every open question, so they never block the bot's own asks", () => {
      const questions = Array.from({ length: 10 }, (_, index) => question(index + 1));
      expect(addQuestionAsk({ asks: questions }, "One more?", [], NOW)?.asks.map((item) => item.id)).toEqual(Array.from({ length: 11 }, (_, index) => `A${index + 1}`));
      const full = [...questions, ...Array.from({ length: 30 }, (_, index) => ask(index + 11))];
      const { asks } = saved(mergeTaskAsks({ asks: full }, [{ ask: "One more", status: "open" }], NOW));
      expect(asks.map((item) => item.id)).toEqual(Array.from({ length: 41 }, (_, index) => `A${index + 1}`));
    });

    it("lets the bot close a question with the usual asks update", () => {
      const { asks } = saved(mergeTaskAsks({ asks: [question(1)] }, [{ id: "A1", status: "declined" }], NOW));
      expect(asks).toEqual([question(1, { status: "declined", changedAt: NOW })]);
      expect(asksBlock(asks, NOW, true)).toBe("");
    });

    it("takes back a question filed for the card just answered and closes an older one", () => {
      expect(answerQuestionAsk([question(1, { at: NOW })], "question 1?", NOW, NOW)).toEqual([]);
      expect(answerQuestionAsk([question(1)], "Question 1?", NOW, NOW)).toEqual([question(1, { status: "done", changedAt: NOW })]);
      expect(answerQuestionAsk([ask(1, { ask: "question 1?" })], "question 1?", NOW, NOW)).toBeNull();
    });

    it("lists questions after the user's asks, never needing a verdict, with the re-ask line", () => {
      const asks = [question(1, { changedAt: 0 }), ask(2)];
      expect(asksBlock(asks, NOW, true).split("\n")).toEqual([
        `[Wink asks list - 2 open. Build any summary or status from this list.${GUIDE}]`,
        "- A2 open: ask number 2",
        "- A1 open question: question 1?",
      ]);
      expect(asksNudge(asks, NOW, "thanks")).toBe("");
      expect(listed(asksBlock([ask(1, { changedAt: 0 }), ...Array.from({ length: 4 }, (_, index) => ask(index + 2)), question(9)], NOW)).at(-1)).toBe("- A9 open question: question 9?");
    });

    it("adds nothing to an ordinary turn and stays small on a status turn", () => {
      const list = (count: number) => Array.from({ length: count }, (_, index) => question(index + 1, {
        ask: "Should the model picker row keep the old look?",
        choices: "Keep / New look / Ask me later",
        changedAt: 0,
      }));
      expect([0, 5, 30].map((count) => tokens(asksNudge(list(count), NOW, "fix the login bug")))).toEqual([0, 0, 0]);
      expect(tokens(asksBlock(list(30), NOW))).toBeLessThanOrEqual(1_250);
      expect(tokens(asksNudge(list(5), NOW, "status?"))).toBeLessThanOrEqual(260);
      expect(tokens(asksNudge(list(30), NOW, "status?"))).toBeLessThanOrEqual(1_250);
    });
  });
});

describe("ask parts", () => {
  const FILED = 1796101308960;
  const CLOSED = 1796112108854;
  const bundled = (overrides: Partial<TaskAsk> = {}): TaskAsk => ({ id: "A1965", ask: "Card swipe: 3rd tall state + smooth half-drag release", status: "building", ref: "card swipe", at: FILED, changedAt: FILED, ...overrides });
  const row = (id: string, text: string, at: number): Message => ({ id, role: "bot", kind: "text", text, at });

  it("keeps the tall-card redesign owed when only the smooth release ships", () => {
    const book = { asks: [bundled()], lastAskId: 1965 };
    const report = [
      row("s2", "S2 delivered 1 of 3 behaviors: the smooth half-drag release. The tall state and its direct swipe-down collapse were deferred together.", CLOSED - 3_000_000),
      row("votes", "The taller card comes back later as its own redesign.", CLOSED - 2_600_000),
    ];
    const noted = fileLeftovers(book, turnLeftovers(report), CLOSED - 2_600_000) ?? book;
    const closed = mergeTaskAsks(noted, [{ id: "A1965", status: "done", ref: "PR #2394" }], CLOSED);
    const owed = "error" in closed ? noted.asks : closed.asks.flatMap((item) => [item, ...(item.parts ?? []).map((part) => ({ ...item, ...part }))]).filter(isOpenAsk);
    expect(owed.some((item) => /tall/i.test(item.ask)), "release-only evidence erased the outstanding tall-card work").toBe(true);
  });

  it("refuses a done that leaves a part owed and names the call that fixes it", () => {
    expect(mergeTaskAsks({ asks: [bundled()], lastAskId: 1965 }, [{ id: "A1965", status: "done", ref: "PR #2394" }], CLOSED)).toEqual({
      error: "A1965 has parts not settled: A1965.1 Card swipe: 3rd tall state; A1965.2 smooth half-drag release. Mark each delivered with its own ref (id A1965.1, status done, ref), declined, or parked with until; then close A1965.",
    });
  });

  it("parks the ask with its parked part, whatever order one call settles them in, and brings both back on that date", () => {
    const back = new Date(2026, 11, 9).getTime();
    const settle = [{ id: "A1965", status: "done" as const, ref: "PR #2394" }, { id: "A1965.2", status: "done" as const, ref: "PR #2394" }, { id: "A1965.1", status: "parked" as const, until: "2026-12-09" }];
    const { asks, note } = saved(mergeTaskAsks({ asks: [bundled()], lastAskId: 1965 }, settle, CLOSED));
    expect(asks[0]).toEqual(bundled({
      status: "open", ref: "PR #2394", until: back, changedAt: CLOSED,
      parts: [{ ask: "Card swipe: 3rd tall state", status: "open", until: back, changedAt: CLOSED }, { ask: "smooth half-drag release", status: "done", ref: "PR #2394", changedAt: CLOSED }],
    }));
    expect(note).toBe("Asks saved; 0 open, 1 parked. A1965 stays parked until its parked parts come back 12-09.");
    expect(listed(asksBlock(asks, CLOSED))).toEqual(["- A1965 parked back 12-09: Card swipe: 3rd tall state + smooth half-drag release", "- A1965.1 parked back 12-09: Card swipe: 3rd tall state", "- A1965.2 done: smooth half-drag release (PR #2394)"]);
    expect(listed(asksBlock(asks, back))).toEqual(["- A1965 open: Card swipe: 3rd tall state + smooth half-drag release (PR #2394)", "- A1965.1 open: Card swipe: 3rd tall state", "- A1965.2 done: smooth half-drag release (PR #2394)"]);
    expect(mergeTaskAsks({ asks, lastAskId: 1965 }, [{ id: "A1965", status: "done" }], back)).toHaveProperty("error");
    expect(saved(mergeTaskAsks({ asks, lastAskId: 1965 }, settle.slice(0, 2).reverse(), CLOSED)).asks).toEqual(asks.map((item) => ({ ...item, parts: item.parts })));
  });

  it("closes the ask once each part is delivered with its own ref or declined", () => {
    const { asks } = saved(mergeTaskAsks({ asks: [bundled()], lastAskId: 1965 }, [
      { id: "A1965.2", status: "done", ref: "PR #2394" }, { id: "A1965.1", status: "declined" }, { id: "A1965", status: "done", ref: "PR #2394" },
    ], CLOSED));
    expect(asks[0]).toMatchObject({ status: "done", parts: [{ status: "declined" }, { status: "done", ref: "PR #2394" }] });
  });

  it("files a bundled ask's parts, each with an id, and dedupes a retry by ask, part and disposition", () => {
    const filed = saved(mergeTaskAsks(undefined, [{ ask: "Timeline: open at newest + show its direction", status: "building", ref: "card timeline" }], NOW));
    expect(filed.asks[0]!.parts).toEqual([{ ask: "Timeline: open at newest", status: "building", changedAt: NOW }, { ask: "show its direction", status: "building", changedAt: NOW }]);
    const part = [{ id: "A1.1", status: "done" as const, ref: "PR #7" }];
    const once = saved(mergeTaskAsks(filed, part, NOW + HOUR)).asks;
    const twice = saved(mergeTaskAsks({ asks: once, lastAskId: 1 }, part, NOW + HOUR)).asks;
    const again = saved(mergeTaskAsks({ asks: twice, lastAskId: 1 }, [{ ask: "Timeline: open at newest + show its direction", status: "building" }, { id: "A1", ask: "Timeline: open at newest + show its direction", status: "building" }], NOW + HOUR));
    expect(twice).toEqual(once);
    expect(again.asks).toHaveLength(1);
    expect(again.asks[0]!.parts).toEqual(once[0]!.parts);
  });

  it("splits a whole ask at close when its new words join parts, keeping parts it had", () => {
    const whole = ask(1, { ask: "Media pane", status: "building" });
    const split = saved(mergeTaskAsks({ asks: [whole] }, [{ id: "A1", ask: "Media pane: first tab + second tab", status: "building" }], NOW)).asks;
    expect(split[0]!.parts?.map((part) => part.ask)).toEqual(["Media pane: first tab", "second tab"]);
    const grown = saved(mergeTaskAsks({ asks: split }, [{ id: "A1", ask: "Media pane: first tab + second tab + tab labels", status: "building" }], NOW)).asks;
    expect(grown[0]!.parts?.map((part) => part.ask)).toEqual(["Media pane: first tab", "second tab", "tab labels"]);
  });

  it("asks a part closing done for its own ref and names the parts an unknown one could be", () => {
    expect(mergeTaskAsks({ asks: [bundled()] }, [{ id: "A1965.2", status: "done" }], CLOSED)).toEqual({ error: "A part closes done with its own ref: send ref, the PR or card that delivered A1965.2." });
    expect(mergeTaskAsks({ asks: [bundled()] }, [{ id: "A1965.3", status: "done", ref: "PR #1" }], CLOSED)).toEqual({ error: "Unknown part A1965.3. Parts: A1965.1, A1965.2." });
    expect(mergeTaskAsks({ asks: [ask(1)] }, [{ id: "A1.1", status: "open" }], CLOSED)).toEqual({ error: "Unknown part A1.1. A1 has no parts; to split it, send its words with each part joined by +." });
  });

  it("files the parts a close's words name on a row saved without them, keeps the row as it was, and closes it once each is settled", () => {
    const long = "Fix the swipe gesture on tall cards so it never jumps on release + make the half-drag release animation smooth on low-end phones";
    // as an older build saved it: clipped, with its matchKey and no parts
    const older: TaskAsk = { ...saved(mergeTaskAsks(undefined, [{ ask: long, status: "building" }], FILED)).asks[0]! };
    delete older.parts;
    expect(older).toMatchObject({ ask: expect.stringMatching(/…$/), matchKey: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const split = saved(mergeTaskAsks({ asks: [older], lastAskId: 1 }, [{ ask: long, status: "done", ref: "PR #2" }, { ask: "Update the changelog", status: "open" }], CLOSED));
    expect(split.note).toBe("Asks saved: added A2; merged into A1; 2 open. A1 stays building; the parts its words name are saved now. A1 has parts not settled: A1.1 Fix the swipe gesture on tall cards so it never jumps on release; A1.2 make the half-drag release animation smooth on low-end phones. Mark each delivered with its own ref (id A1.1, status done, ref), declined, or parked with until; then close A1.");
    expect(split.asks[0]).toEqual({ ...older, changedAt: CLOSED, parts: [
      { ask: "Fix the swipe gesture on tall cards so it never jumps on release", status: "building", changedAt: CLOSED },
      { ask: "make the half-drag release animation smooth on low-end phones", status: "building", changedAt: CLOSED },
    ] });
    expect(split.asks[1]).toMatchObject({ id: "A2", ask: "Update the changelog", status: "open" });
    const first = saved(mergeTaskAsks(split, [{ id: "A1.1", status: "done", ref: "PR #2" }], CLOSED + HOUR));
    const both = saved(mergeTaskAsks(first, [{ id: "A1.2", status: "done", ref: "PR #3" }], CLOSED + HOUR));
    expect(saved(mergeTaskAsks(both, [{ id: "A1", status: "done", ref: "PR #3" }], CLOSED + HOUR)).asks[0]).toMatchObject({
      status: "done", parts: [{ status: "done", ref: "PR #2" }, { status: "done", ref: "PR #3" }],
    });
    // by id with no words no parts are known, so it closes whole
    const whole = saved(mergeTaskAsks({ asks: [older] }, [{ id: "A1", status: "done" }], CLOSED)).asks[0]!;
    expect(whole.status).toBe("done");
    expect(whole).not.toHaveProperty("parts");
  });

  it("names each part it files on a parked row closed by its words, and says the row stays parked", () => {
    const long = "Fix the swipe gesture on tall cards so it never jumps on release + make the half-drag release animation smooth on low-end phones";
    const back = new Date(2026, 11, 9).getTime();
    const older: TaskAsk = { ...saved(mergeTaskAsks(undefined, [{ ask: long, status: "parked", until: "2026-12-09" }], FILED)).asks[0]! };
    delete older.parts;
    expect(older).toMatchObject({ status: "open", until: back, matchKey: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const split = saved(mergeTaskAsks({ asks: [older], lastAskId: 1 }, [{ ask: long, status: "done", ref: "PR #2" }], CLOSED));
    expect(split.note).toBe("Asks saved: merged into A1; 0 open, 1 parked. A1 stays parked until 12-09; the parts its words name are saved now. A1 has parts not settled: A1.1 Fix the swipe gesture on tall cards so it never jumps on release; A1.2 make the half-drag release animation smooth on low-end phones. Mark each delivered with its own ref (id A1.1, status done, ref), declined, or parked with until; then close A1.");
    expect(split.asks[0]).toEqual({ ...older, changedAt: CLOSED, parts: [
      { ask: "Fix the swipe gesture on tall cards so it never jumps on release", status: "open", until: back, changedAt: CLOSED },
      { ask: "make the half-drag release animation smooth on low-end phones", status: "open", until: back, changedAt: CLOSED },
    ] });
  });

  it("leaves a one-part ask, a Wink-filed one and a closed one as they were", () => {
    expect(saved(mergeTaskAsks({ asks: [ask(1, { ask: "Fix the C++ build" })] }, [{ id: "A1", status: "done" }], NOW)).asks[0]).toEqual(ask(1, { ask: "Fix the C++ build", status: "done", changedAt: NOW }));
    const filed = ask(2, { ask: "Can you do A + B?", key: "a".repeat(64) });
    expect(saved(mergeTaskAsks({ asks: [filed] }, [{ id: "A2", status: "done" }], NOW)).asks[0]).toEqual({ ...filed, status: "done", changedAt: NOW });
    expect(saved(mergeTaskAsks({ asks: [bundled({ status: "done" })] }, [{ id: "A1965", status: "done" }], NOW)).asks[0]).toEqual(bundled({ status: "done", changedAt: NOW }));
    expect(saved(mergeTaskAsks(undefined, [{ ask: "Explain Cmd + K", status: "done" }], NOW)).asks[0]).not.toHaveProperty("parts");
  });

  it("splits the parts a bot files onto a captured question, so the release PR alone cannot close it", () => {
    const question = "Can you fix tall cards + smooth release?";
    const captured = fileLeftovers(undefined, [{ ask: question }], FILED)!;
    const filed = saved(mergeTaskAsks(captured, [{ ask: question, status: "building", ref: "PR 2394" }], FILED));
    expect(filed.note).toBe("Asks saved: merged into A1; 1 open.");
    expect(filed.asks[0]).toMatchObject({ key: captured.asks[0]!.key, parts: [{ ask: "Can you fix tall cards", status: "open" }, { ask: "smooth release?", status: "open" }] });
    expect(mergeTaskAsks(filed, [{ id: "A1", status: "done", ref: "PR 2394" }], CLOSED)).toHaveProperty("error");
    expect(saved(mergeTaskAsks(filed, [{ ask: question, status: "building", ref: "PR 2394" }], FILED)).asks).toEqual(filed.asks);
  });

  it("refuses a decline that leaves a part owed, so a full ledger never trims it", () => {
    const book = { asks: [...Array.from({ length: 40 }, (_, index) => ask(index + 1)), bundled()], lastAskId: 1965 };
    expect(mergeTaskAsks(book, [{ id: "A1965.2", status: "done", ref: "PR #2394" }, { id: "A1965", status: "declined" }], CLOSED)).toEqual({
      error: "A1965 has parts not settled: A1965.1 Card swipe: 3rd tall state. Mark each delivered with its own ref (id A1965.1, status done, ref), or declined; then close A1965.",
    });
  });

  it("refuses a bundle filed done, and files the parts of a repeated done that splits an ask the PR watcher closed", () => {
    expect(mergeTaskAsks(undefined, [{ ask: "Tall card + smooth release", status: "done", ref: "PR #2394" }], CLOSED)).toEqual({
      error: "\"Tall card + smooth release\" has parts that ship apart: add it open or building, then settle each part by id before closing it.",
    });
    const watched = withClosed([ask(1, { ask: "Fix the swipe", status: "building", ref: "PR #2394" })], ["A1"], CLOSED);
    expect(watched[0]!.status).toBe("done");
    const split = saved(mergeTaskAsks({ asks: watched }, [{ id: "A1", ask: "Fix the swipe: tall state + smooth release", status: "done", ref: "PR #2394" }], CLOSED));
    expect(split.note).toBe("Asks saved; 0 open. A1 stays done; the parts its words name are saved now. A1 has parts not settled: A1.1 Fix the swipe: tall state; A1.2 smooth release. Mark each delivered with its own ref (id A1.1, status done, ref), declined, or parked with until; then close A1.");
    expect(split.asks[0]).toEqual({ ...watched[0], ask: "Fix the swipe: tall state + smooth release", changedAt: CLOSED, parts: [
      { ask: "Fix the swipe: tall state", status: "open", changedAt: CLOSED }, { ask: "smooth release", status: "open", changedAt: CLOSED },
    ] });
    expect(saved(mergeTaskAsks(split, [{ id: "A1.1", status: "done", ref: "PR #2394" }], CLOSED)).asks[0]).toMatchObject({ parts: [{ status: "done", ref: "PR #2394" }, { status: "open" }] });
  });

  it("reopens a closed ask when one of its parts reopens", () => {
    const done = saved(mergeTaskAsks({ asks: [bundled()] }, [{ id: "A1965.1", status: "declined" }, { id: "A1965.2", status: "done", ref: "PR #2394" }, { id: "A1965", status: "done", ref: "PR #2394" }], CLOSED)).asks;
    expect(done[0]!.status).toBe("done");
    const reopened = saved(mergeTaskAsks({ asks: done }, [{ id: "A1965.1", status: "building" }], CLOSED + HOUR)).asks;
    expect(reopened[0]).toMatchObject({ status: "open", parts: [{ status: "building" }, { status: "done", ref: "PR #2394" }] });
    expect(reopened[0]).not.toHaveProperty("until");
  });

  it("keeps a legacy bundle's parts when its close retitles it to one of them", () => {
    const legacy = ask(1, { ask: "Tall card + smooth release", status: "building" });
    expect(mergeTaskAsks({ asks: [legacy] }, [{ id: "A1", ask: "smooth release", status: "done", ref: "PR #2394" }], CLOSED)).toEqual({
      error: "A1 has parts not settled: A1.1 Tall card; A1.2 smooth release. Mark each delivered with its own ref (id A1.1, status done, ref), declined, or parked with until; then close A1.",
    });
    expect(saved(mergeTaskAsks({ asks: [legacy] }, [{ id: "A1", ask: "smooth release", status: "building" }], CLOSED)).asks[0]!.parts?.map((part) => part.ask)).toEqual(["Tall card", "smooth release"]);
  });

  it("moves the ask's return with its parked part, and brings back a part parked under a closed ask on its date", () => {
    const sooner = new Date(2026, 11, 3).getTime();
    const later = new Date(2026, 11, 9).getTime();
    const settle = [{ id: "A1965.2", status: "done" as const, ref: "PR #2394" }, { id: "A1965.1", status: "parked" as const, until: "2026-12-09" }, { id: "A1965", status: "done" as const, ref: "PR #2394" }];
    const parked = saved(mergeTaskAsks({ asks: [bundled()] }, settle, CLOSED)).asks;
    const moved = saved(mergeTaskAsks({ asks: parked }, [{ id: "A1965.1", status: "parked", until: "2026-12-03" }], CLOSED)).asks;
    expect(moved[0]).toMatchObject({ status: "open", until: sooner });
    expect(listed(asksBlock(moved, sooner))).toEqual(["- A1965 open: Card swipe: 3rd tall state + smooth half-drag release (PR #2394)", "- A1965.1 open: Card swipe: 3rd tall state", "- A1965.2 done: smooth half-drag release (PR #2394)"]);
    const done = saved(mergeTaskAsks({ asks: [bundled()] }, [{ id: "A1965.1", status: "declined" }, { id: "A1965.2", status: "done", ref: "PR #2394" }, { id: "A1965", status: "done", ref: "PR #2394" }], CLOSED)).asks;
    const back = saved(mergeTaskAsks({ asks: done }, [{ id: "A1965.1", status: "parked", until: "2026-12-09" }], CLOSED)).asks;
    expect(back[0]).toMatchObject({ status: "open", until: later });
    expect(listed(asksBlock(back, later))).toContain("- A1965.1 open: Card swipe: 3rd tall state");
  });

  it("closes a shortcut or semicolon ask in one call, as one ask", () => {
    for (const words of ["Fix Ctrl + Enter", "Fix Ctrl + Enter shortcut", "Fix the + button", "Fix the login; it fails on Safari"]) {
      const legacy = ask(1, { ask: words, status: "building", ref: "PR #12" });
      expect(saved(mergeTaskAsks({ asks: [legacy] }, [{ id: "A1", status: "done", ref: "PR #12" }], NOW)).asks[0]).toEqual({ ...legacy, status: "done", changedAt: NOW });
      expect(saved(mergeTaskAsks(undefined, [{ ask: words, status: "building" }], NOW)).asks[0]).not.toHaveProperty("parts");
    }
  });

  it("closes an ask whose + joins two names as one ask, by a done with a ref and by its PR merging", () => {
    for (const words of ["C + C++", "Add C + C++ highlighting", "Workers + People = one tab", "Claude + Codex", "Put Copy + Move in the menu bar", "Wire Search + Open results to the panel", "Bind Ctrl + Shift + Add to zoom"]) {
      const filed = saved(mergeTaskAsks(undefined, [{ ask: words, status: "building", ref: "PR #12" }], NOW)).asks;
      expect(filed[0], words).not.toHaveProperty("parts");
      expect(mergeTaskAsks({ asks: filed }, [{ id: "A1", status: "done", ref: "PR #12" }], NOW), words).toMatchObject({ asks: [{ status: "done", ref: "PR #12" }] });
      expect(withClosed(filed, ["A1"], NOW)[0], words).toMatchObject({ status: "done" });
    }
  });

  it.each(["Rename Settings + Fix the crash on startup", "Fix Settings + Add tests to CI"])("keeps the second job open in %s", (ask) => {
    const filed = saved(mergeTaskAsks(undefined, [{ ask, status: "building" }], NOW));
    expect(filed.asks[0]!.parts?.map(part => part.ask)).toEqual(ask.split(" + "));
    const first = saved(mergeTaskAsks(filed, [{ id: "A1.1", status: "done", ref: "PR #12" }], NOW));
    expect(mergeTaskAsks(first, [{ id: "A1", status: "done", ref: "PR #12" }], NOW)).toMatchObject({ error: expect.stringContaining("A1.2") });
  });

  it.each(["Compare Claude + Codex", "Claude Code + OpenAI Codex", "Check iOS + Android compatibility"])("closes %s with one ref", (ask) => {
    const filed = saved(mergeTaskAsks(undefined, [{ ask, status: "building" }], NOW));
    expect(filed.asks[0]).not.toHaveProperty("parts");
    expect(mergeTaskAsks(filed, [{ id: "A1", status: "done", ref: "PR #12" }], NOW)).toMatchObject({ asks: [{ status: "done", ref: "PR #12" }] });
  });

  it("keeps a ninth part inside the last, so a close settles every one", () => {
    const nine = Array.from({ length: 9 }, (_, index) => `step ${index + 1}`).join(" + ");
    const filed = saved(mergeTaskAsks(undefined, [{ ask: nine, status: "building" }], NOW)).asks;
    expect(filed[0]!.parts?.map((part) => part.ask)).toEqual([...Array.from({ length: 7 }, (_, index) => `step ${index + 1}`), "step 8 + step 9"]);
    expect(mergeTaskAsks({ asks: filed }, [{ id: "A1", ask: "step 10 + step 11", status: "building" }], NOW)).toEqual({ error: "A1 holds at most 8 parts; add the rest as a new ask." });
  });

  it.each(["Rename the Settings + Fix the crash", "fix login + add logout", "Fix Settings + Add dark mode", "Fix Settings + Add dark mode + Move tabs to the top", "Rename Settings in the app + Fix the crash on startup"])("keeps both actions in %s", (words) => {
    const filed = saved(mergeTaskAsks(undefined, [{ ask: words, status: "building" }], NOW)).asks[0]!;
    expect(filed.parts?.map((part) => part.ask)).toEqual(words.split(" + "));
  });

  it("joins parts at a spaced + outside a key chord, a sum of two numbers or letters, and a mention of the sign", () => {
    const cases: Array<[string, string[]]> = [
      ["Ctrl + Shift + K", []],
      ["Alt + right click", []],
      ["Ship dark mode + documentation", ["Ship dark mode", "documentation"]],
      ["Polish the settings tab + home tab", ["Polish the settings tab", "home tab"]],
      ["Add a dark mode option + update docs", ["Add a dark mode option", "update docs"]],
      ["Fix Ctrl + Enter shortcut + update the docs", ["Fix Ctrl + Enter shortcut", "update the docs"]],
      ["Add a deploy command + a dry-run flag", ["Add a deploy command", "a dry-run flag"]],
      ["Support Windows + a Linux build", ["Support Windows", "a Linux build"]],
      ["Support Windows + command line tools", ["Support Windows", "command line tools"]],
      ["Add an export option + delete old exports", ["Add an export option", "delete old exports"]],
      ["Add an Export Option + Delete Old Exports", ["Add an Export Option", "Delete Old Exports"]],
      ["Support Windows + scroll restoration", ["Support Windows", "scroll restoration"]],
      ["Support Windows + mouse input", ["Support Windows", "mouse input"]],
      ["Can you fix this + deploy it?", ["Can you fix this", "deploy it?"]],
      ["Alt + Enter + update docs", ["Alt + Enter", "update docs"]],
      ["Fix Ctrl + Enter shortcut", []],
      ["Map Ctrl + Shift + K and Cmd + K", []],
      ["fix ctrl + shift + k", []],
      ["Fix Ctrl/Cmd + Enter to send", []],
      ["Fix Option + Delete", []],
      ["Shift + click selects a range", []],
      ["Fix (Alt + F4) on Windows", []],
      ["Fix Ctrl + Page Up switching tabs", []],
      ["Fix Cmd + right-click menu", []],
      ["Fix Ctrl + mouse wheel zoom", []],
      ["Fix Win + PrtScn screenshots", []],
      ["Fix Ctrl + Enter—it sends twice", []],
      ["Fix **Ctrl + Enter** handling", []],
      ["Fix Ctrl + Enter's handling", []],
      ["Map Ctrl + J/K to move", []],
      ["Fix the + button", []],
      ["Show + and - zoom buttons", []],
      ["Use + / - to zoom", []],
      ["Can you do A + B?", []],
      ["What's 15 + 27?", []],
    ];
    for (const [words, parts] of cases) {
      const filed = saved(mergeTaskAsks(undefined, [{ ask: words, status: "building" }], NOW)).asks[0]!;
      expect(filed.parts?.map((part) => part.ask) ?? [], words).toEqual(parts);
    }
  });

  it("fixes the parts of a question or promise Wink captures, and of a question card once the bot takes it on", () => {
    const left = fileLeftovers(undefined, [{ ask: "Can you fix tall cards + smooth release?" }, { ask: "add docs + tests", promise: true }], NOW)!;
    expect(left.asks.map((item) => item.parts?.map((part) => [part.ask, part.status]))).toEqual([[["Can you fix tall cards", "open"], ["smooth release?", "open"]], [["add docs", "open"], ["tests", "open"]]]);
    const card = addQuestionAsk(undefined, "Should I fix tall cards + smooth release?", ["Yes", "No"], NOW)!;
    expect(card.asks[0]).not.toHaveProperty("parts");
    expect(saved(mergeTaskAsks(card, [{ id: "A1", status: "done" }], NOW)).asks[0]).toMatchObject({ status: "done" });
    // taken on by id, the card is the bot's work: its words name its parts whether or when the person answers it
    const taken = saved(mergeTaskAsks(card, [{ id: "A1", status: "building", ref: "PR 5" }], NOW)).asks;
    expect(taken[0]).toMatchObject({ status: "building", ref: "PR 5", parts: [{ ask: "Should I fix tall cards", status: "building" }, { ask: "smooth release?", status: "building" }] });
    expect(taken[0]).not.toHaveProperty("kind");
    expect(answerQuestionAsk(taken, "Should I fix tall cards + smooth release?", NOW, NOW + HOUR)).toBeNull();
    // taken on and renamed in one update, it holds what the card's words named before the rename
    const renamed = saved(mergeTaskAsks(addQuestionAsk(undefined, "Should I add dark mode + update the docs?", ["Yes", "No"], NOW)!, [{ id: "A1", ask: "Add dark mode", status: "building", ref: "PR 5" }], NOW)).asks;
    expect(renamed[0]).toMatchObject({ ask: "Add dark mode", parts: [{ ask: "Should I add dark mode", status: "building" }, { ask: "update the docs?", status: "building" }] });
    expect(mergeTaskAsks({ asks: renamed }, [{ id: "A1", status: "done", ref: "PR 5" }], NOW)).toEqual({ error: expect.stringContaining("A1 has parts not settled") });
  });

  it("names parts from the full words, never from words cut to fit", () => {
    // a long question cut beside its shortcut is one ask, closed in one call
    const chord = fileLeftovers(undefined, [{ ask: "Hey, when you get a chance could you check why the composer ignores Ctrl + Enter when I type fast?" }], NOW)!;
    expect(chord.asks[0]!.ask).toMatch(/Ctrl \+ Ent…\?$/);
    expect(chord.asks[0]).not.toHaveProperty("parts");
    expect(saved(mergeTaskAsks(chord, [{ id: "A1", status: "done", ref: "PR 9" }], NOW)).asks[0]).toMatchObject({ status: "done", ref: "PR 9" });
    // a long bundle keeps each part its full words name, captured or filed
    const long = "Could you fix the tall cards on the board view and the list view + smooth the release animation + update the changelog?";
    const parts = ["Could you fix the tall cards on the board view and the list view", "smooth the release animation", "update the changelog?"];
    expect(fileLeftovers(undefined, [{ ask: long }], NOW)!.asks[0]!.parts?.map((part) => part.ask)).toEqual(parts);
    expect(saved(mergeTaskAsks(undefined, [{ ask: `${long.slice(0, 79)}…`, said: long, status: "building" }], NOW)).asks[0]!.parts?.map((part) => part.ask)).toEqual(parts);
    // a row saved before parts were, cut to fit, reads none from its words
    const older: TaskAsk = { ...chord.asks[0]!, status: "building", ref: "PR 9" };
    expect(listed(asksBlock([older], NOW))).toEqual([`- A1 building: ${older.ask} (PR 9)`]);
    expect(saved(mergeTaskAsks({ asks: [older] }, [{ id: "A1", status: "done", ref: "PR 9" }], NOW)).asks[0]).toMatchObject({ status: "done" });
  });

  it("renames an ask without adding a part, and adds only the parts its new words name that it does not hold", () => {
    const filed = saved(mergeTaskAsks(undefined, [{ ask: "Fix tall cards + smooth release", status: "building" }], NOW)).asks;
    const renamed = saved(mergeTaskAsks({ asks: filed }, [{ id: "A1", ask: "Improve card swiping", status: "building" }], NOW)).asks;
    expect(renamed[0]).toMatchObject({ ask: "Improve card swiping", parts: filed[0]!.parts });
    const grown = saved(mergeTaskAsks({ asks: renamed }, [{ id: "A1", ask: "Fix tall cards + smooth release + card shadows", status: "building" }], NOW)).asks;
    expect(grown[0]!.parts?.map((part) => part.ask)).toEqual(["Fix tall cards", "smooth release", "card shadows"]);
    // a captured question the bot words as its own task, or echoes clipped, keeps its two parts with no copies
    const captured = fileLeftovers(undefined, [{ ask: "Can you fix tall cards + smooth release?" }], NOW)!;
    for (const words of ["Fix tall cards + smooth release", "Fix the tall cards + Smooth release!", "Can you fix tall cards + smooth rel…"]) {
      const owned = saved(mergeTaskAsks(captured, [{ id: "A1", ask: words, status: "building", ref: "PR 7" }], NOW)).asks[0]!;
      expect(owned.parts?.map((part) => part.ask), words).toEqual(["Can you fix tall cards", "smooth release?"]);
    }
    // however the person opened or closed the request, the bot's own wording of it holds no copy
    for (const [said, promise] of [["Can you also fix tall cards + smooth release?"], ["Hey, can you fix tall cards + smooth release?"], ["Would you mind fixing tall cards + smooth release?"], ["I'd like you to fix tall cards + smooth release"], ["could you fix the tall cards + the smooth release please?"], ["I'm going to fix tall cards + smooth release", true]] as const) {
      const left = fileLeftovers(undefined, [{ ask: said, ...(promise ? { promise } : {}) }], NOW)!;
      expect(saved(mergeTaskAsks(left, [{ id: "A1", ask: "Fix tall cards + smooth release", status: "building", ref: "PR 7" }], NOW)).asks[0]!.parts, said).toHaveLength(2);
    }
    const single = saved(mergeTaskAsks(undefined, [{ ask: "Fix login", status: "building" }], NOW)).asks;
    expect(saved(mergeTaskAsks({ asks: single }, [{ id: "A1", ask: "Fix login + add tests", status: "building" }], NOW)).asks[0]!.parts?.map((part) => part.ask)).toEqual(["Fix login", "add tests"]);
    // a repeat of the filing after a part's rename names no part again
    const moved = saved(mergeTaskAsks({ asks: filed }, [{ id: "A1.1", ask: "Fix tall card height", status: "building" }], NOW)).asks;
    expect(saved(mergeTaskAsks({ asks: moved }, [{ ask: "Fix tall cards + smooth release", status: "building" }], NOW)).asks).toEqual(moved);
  });

  it("parks each owed part with the ask, a sooner part keeping its date, and brings the ask back with the first", () => {
    const sooner = new Date(2026, 11, 3).getTime();
    const later = new Date(2026, 11, 9).getTime();
    expect(saved(mergeTaskAsks(undefined, [{ ask: "Fix tall cards + smooth release", status: "parked", until: "2026-12-09" }], NOW)).asks[0]).toMatchObject({
      until: later, parts: [{ status: "open", until: later }, { status: "open", until: later }],
    });
    const filed = saved(mergeTaskAsks(undefined, [{ ask: "Fix tall cards + smooth release + card shadows", status: "building" }, { id: "A1.1", status: "parked", until: "2026-12-03" }, { id: "A1.3", status: "done", ref: "PR 7" }], NOW)).asks;
    const parked = saved(mergeTaskAsks({ asks: filed }, [{ id: "A1", status: "parked", until: "2026-12-09" }], NOW));
    expect(parked.asks[0]).toMatchObject({ status: "open", until: sooner, parts: [{ status: "open", until: sooner }, { status: "open", until: later }, { status: "done", ref: "PR 7" }] });
    expect(parked.note).toBe("Asks saved; 0 open, 1 parked. A1 stays parked until its parked parts come back 12-03.");
    expect(listed(asksBlock(parked.asks, sooner))).toEqual(["- A1 open: Fix tall cards + smooth release + card shadows", "- A1.1 open: Fix tall cards", "- A1.2 parked back 12-09: smooth release", "- A1.3 done: card shadows (PR 7)"]);
    const working = saved(mergeTaskAsks({ asks: filed }, [{ id: "A1", status: "parked", until: "2026-12-09" }, { id: "A1.2", status: "building" }], NOW));
    expect(working.asks[0]).toMatchObject({ status: "open", parts: [{ until: sooner }, { status: "building" }, { status: "done" }] });
    expect(working.asks[0]).not.toHaveProperty("until");
    expect(working.note).toBe("Asks saved; 1 open. A1 is back on the list: A1.2 is owed.");
  });

  it("closes a parked ask once each part settles, done unless each was declined, and leaves one on the list for the bot or its PR", () => {
    const filed = saved(mergeTaskAsks(undefined, [{ ask: "Fix tall cards + smooth release", status: "building", ref: "PR 7" }], NOW)).asks;
    const settled = saved(mergeTaskAsks({ asks: filed }, [{ id: "A1.1", status: "done", ref: "PR 7" }, { id: "A1.2", status: "declined" }], NOW));
    expect(settled.asks[0]).toMatchObject({ status: "building", ref: "PR 7" });
    expect(settled.note).toBe("Asks saved; 1 open.");
    expect(saved(mergeTaskAsks({ asks: settled.asks }, [{ id: "A1", status: "done" }], NOW)).asks[0]).toMatchObject({ status: "done" });
    const parked = saved(mergeTaskAsks({ asks: filed }, [{ id: "A1", status: "parked", until: "2026-12-09" }], NOW)).asks;
    const done = saved(mergeTaskAsks({ asks: parked }, [{ id: "A1.1", status: "done", ref: "PR 7" }, { id: "A1.2", status: "declined" }], NOW));
    expect(done.asks[0]).toMatchObject({ status: "done", ref: "PR 7" });
    expect(done.asks[0]).not.toHaveProperty("until");
    expect(done.note).toBe("Asks saved; 0 open. A1 closed done: each part is settled.");
    expect(saved(mergeTaskAsks({ asks: parked }, [{ id: "A1.1", status: "declined" }, { id: "A1.2", status: "declined" }], NOW)).asks[0]!.status).toBe("declined");
    const kept = saved(mergeTaskAsks({ asks: filed }, [{ id: "A1.1", status: "done", ref: "PR 7" }, { id: "A1.2", status: "parked", until: "2026-12-09" }, { id: "A1", status: "building" }], NOW));
    expect(kept.asks[0]).toMatchObject({ status: "building" });
    expect(kept.asks[0]).not.toHaveProperty("until");
    expect(kept.note).toBe("Asks saved; 1 open.");
  });

  it("makes a question card the bot takes on its work, which the card's answer leaves, and settles the rest as before", () => {
    const question = "Should I fix tall cards + smooth release?";
    const card = addQuestionAsk(undefined, question, ["Yes", "No"], NOW)!;
    const work = saved(mergeTaskAsks(card, [{ ask: question, status: "open" }], NOW));
    expect(work.note).toBe("Asks saved: merged into A1; 1 open.");
    expect(work.asks[0]).toEqual({ id: "A1", ask: question, status: "open", at: NOW, changedAt: NOW, parts: [{ ask: "Should I fix tall cards", status: "open", changedAt: NOW }, { ask: "smooth release?", status: "open", changedAt: NOW }] });
    expect(answerQuestionAsk(work.asks, question, NOW, NOW + HOUR)).toBeNull();
    for (const update of [{ id: "A1", status: "building" }, { id: "A1", status: "open", ref: "PR 9" }, { ask: question, status: "building" }] as const) {
      expect(saved(mergeTaskAsks(card, [update], NOW)).asks[0]).not.toHaveProperty("kind");
    }
    // a card the bot only waits on or parks stays a question, settled by its answer
    for (const update of [{ ask: question, status: "waiting-for-user" }, { id: "A1", status: "parked", until: "2026-12-09" }] as const) {
      const waiting = saved(mergeTaskAsks(card, [update], NOW)).asks;
      expect(waiting[0]).toMatchObject({ kind: "question" });
      expect(waiting[0]).not.toHaveProperty("parts");
      expect(answerQuestionAsk(waiting, question, NOW, NOW + HOUR)).toEqual([]);
    }
    // one saved with work on it while still a question stays as that work
    const held: TaskAsk = { id: "A1", ask: "Should I ship it?", status: "building", ref: "PR 9", kind: "question", choices: "Yes / No", at: NOW, changedAt: NOW };
    expect(answerQuestionAsk([held], "Should I ship it?", NOW, NOW + HOUR)).toEqual([{ id: "A1", ask: "Should I ship it?", status: "building", ref: "PR 9", at: NOW, changedAt: NOW + HOUR }]);
    // and holds the parts its words name the same before the answer as after it
    const older: TaskAsk = { ...held, ask: question };
    const refusal = mergeTaskAsks({ asks: [older] }, [{ id: "A1", status: "done", ref: "PR 9" }], NOW);
    expect(refusal).toEqual({ error: expect.stringContaining("A1 has parts not settled: A1.1 Should I fix tall cards; A1.2 smooth release?.") });
    expect(mergeTaskAsks({ asks: answerQuestionAsk([older], question, NOW, NOW + HOUR)! }, [{ id: "A1", status: "done", ref: "PR 9" }], NOW)).toEqual(refusal);
    const bare = addQuestionAsk(undefined, "Should I ship it?", ["Yes", "No"], NOW)!.asks;
    expect(answerQuestionAsk(bare, "Should I ship it?", NOW, NOW + HOUR)).toEqual([]);
    expect(answerQuestionAsk(bare, "Should I ship it?", NOW + HOUR, NOW + HOUR)).toMatchObject([{ status: "done", kind: "question" }]);
  });
});
