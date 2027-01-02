import { describe, expect, it } from "vitest";

import { answerRows, isHeldInCall, isShownMessage, newReplies } from "./shown-message";

describe("isShownMessage", () => {
  it("hides only a bot's engine-summarized note", () => {
    expect(isShownMessage({ role: "bot", summarized: true })).toBe(false);
    expect(isShownMessage({ role: "bot" })).toBe(true);
    expect(isShownMessage({ role: "bot", summarized: false })).toBe(true);
    expect(isShownMessage({ role: "user", summarized: true })).toBe(true);
  });
});

describe("answerRows", () => {
  const row = (replySource: string | undefined, text = replySource) => ({ role: "bot", kind: "text", text, replySource });
  const [note, short, answer, plain] = [row("commentary"), row("summary"), row("final_answer"), row(undefined, "Old answer.")];

  it("leaves the working notes out of a turn that has an answer", () => {
    expect(answerRows([note, short, answer, note])).toEqual([answer]);
    expect(answerRows([note, plain])).toEqual([plain]);
  });

  it("keeps every row of a turn with only notes", () => {
    expect(answerRows([note, short])).toEqual([note, short]);
    expect(answerRows([note, row("final_answer", " ")])).toHaveLength(2);
  });
});

describe("newReplies", () => {
  it("counts a late note only if a steer separates it from the answer outside the unread rows", () => {
    const note = { role: "bot", kind: "text", text: "Checking.", replySource: "commentary", replyTurnId: "one" };
    const answer = { ...note, replySource: "final_answer" };
    const rows = [answer, note, { role: "user", steered: true }, note, { ...note, replyTurnId: "two" }];
    expect(newReplies(rows, [1])).toBe(0);
    expect(newReplies(rows, [4, 3, 1])).toBe(2);
    expect(newReplies(rows, [1, 3, 4], ["one"])).toBe(1);
  });

  it("reads a backlog a bounded number of times even when every eighth turn has only notes", () => {
    let reads = 0;
    const rows = Array.from({ length: 1024 }, (_, i) => ({
      get role() { reads++; return "bot"; }, kind: "text", text: "Checking.", replyTurnId: String(Math.floor(i / 4)),
      replySource: i % 4 === 3 && i % 32 !== 31 ? "final_answer" : "commentary",
    }));
    const places = [...rows.keys()];
    expect(newReplies(rows, places)).toBe(256);
    expect(newReplies(rows, places.filter(i => i % 2).reverse())).toBe(256);
    expect(reads).toBeLessThan(20 * rows.length);
  });
});

describe("isHeldInCall", () => {
  const note = { role: "bot", kind: "text", text: "Checking the logs.", replySource: "summary", replyTurnId: "t" };
  const answer = { ...note, text: "All clear.", replySource: "answer" };

  it("says a short version only when its turn ended with nothing else", () => {
    expect(isHeldInCall([note], note, true)).toBe(true);
    expect(isHeldInCall([note], note, false)).toBe(false);
    expect(isHeldInCall([note, answer], note, false)).toBe(true);
    expect(isHeldInCall([note, { ...answer, replyTurnId: "u" }], note, false)).toBe(false);
    expect(isHeldInCall([note, answer], answer, true)).toBe(false);
  });
});
