import { describe, expect, it } from "vitest";

import { answerRows, isHeldInCall, isShownMessage } from "./shown-message";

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
