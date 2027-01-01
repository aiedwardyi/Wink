import { describe, expect, it, vi } from "vitest";

import { NeedsTurn, type ProviderInstance } from "../contracts.ts";
import { textUsageError } from "../drivers/rate-limits.ts";
import { COUNCIL_SYSTEM, councilPrompt, quickTextFor, readVerdict, shortAnswer, verdictPrompt } from "./council.ts";
import { readVote } from "./verdict.ts";

const engine = (generateText: ProviderInstance["generateText"], driverKind = "claudeAgent") => {
  const keepText = vi.fn();
  return { keepText, instance: { driverKind, instanceId: "one", textModel: "small", generateText, keepText, adapter: { capabilities: { rateLimits: true } } } as unknown as ProviderInstance };
};
const open = new AbortController().signal;

describe("a short answer", () => {
  it.each([
    ["claudeAgent", { model: "big", effort: "low" }], ["codex", { model: "big", effort: "low" }], ["museAgent", { model: "big", effort: "minimal" }], ["antigravityAgent", {}], ["grokAgent", {}],
  ])("asks %s in its quickest smart way and readies the next one with the same shape", async (kind, quick) => {
    const generateText = vi.fn(async () => " **Train**\n\nFaster. ");
    const { instance, keepText } = engine(generateText, kind);
    expect(await shortAnswer(instance, "big", "Train or bus?", open)).toEqual({ text: "**Train**\n\nFaster.", engine: kind, model: "model" in quick ? "big" : "small" });
    expect(generateText).toHaveBeenCalledWith("Train or bus?", expect.objectContaining({ ephemeral: true, lean: true, system: COUNCIL_SYSTEM, quick, signal: open, timeoutMs: 12_000 }));
    expect(keepText).toHaveBeenCalledWith({ system: COUNCIL_SYSTEM, quick });
    expect(quickTextFor(kind, "big")).toEqual(quick);
  });

  it.each([["LOOKUP", "lookup"], ["**LOOKUP**", "lookup"], ["WORK", "work"], ["WORK\n", "work"], ["LOOKUPWORK", "work"], ["LOOKUPLOOKUP", "lookup"], ["lookup", "lookup"], ["Work.", "work"]])("hands %s to the bot's normal turn", async (reply, turn) => {
    expect(await shortAnswer(engine(async () => reply).instance, "big", "?", open)).toEqual({ turn });
  });

  it("goes to the normal turn at a used-up plan, and fails on anything else", async () => {
    const fail = (message: string) => engine(async () => { throw new Error(message); }).instance;
    const limited = engine(async () => { throw textUsageError({ resetsAt: null }); });
    expect(await shortAnswer(limited.instance, "big", "?", open)).toEqual({ turn: "asked", limit: true });
    expect(await shortAnswer(fail("You've hit your usage limit"), "big", "?", open)).toEqual({ end: "failed" });
    expect(await shortAnswer(fail("timed out"), "big", "?", open)).toEqual({ end: "failed" });
    expect(await shortAnswer(engine(async () => "  ").instance, "big", "?", open)).toEqual({ end: "failed" });
  });

  it("goes to the normal turn when the engine cannot answer without tools, and names the model that spoke", async () => {
    expect(await shortAnswer(engine(async () => { throw new NeedsTurn("no"); }).instance, "big", "?", open)).toEqual({ turn: "asked" });
    expect(await shortAnswer(engine(async (_prompt, opts) => { opts?.onModel?.("other"); return "**Bus**\n\nCheap."; }).instance, "big", "?", open)).toMatchObject({ model: "other" });
  });

  it("keeps a key out of the model's name", async () => {
    const key = "sk-ant-api03-" + "abcdefghij0123456789".repeat(4);
    const answer = await shortAnswer(engine(async (_prompt, opts) => { opts?.onModel?.(`small ${key}`); return "**Bus**\n\nCheap."; }).instance, "big", "?", open);
    expect(answer).toMatchObject({ model: expect.stringContaining("small") });
    expect(JSON.stringify(answer)).not.toContain(key);
  });

  it.each([
    ["기차가 나아, 버스가 나아?", "뚜렷한 선택 없음", "둘 다 좋아요."],
    ["Train or bus?", "No clear pick", "Both work."],
  ])("gives a bot with no preference an answer that counts as no vote: %s", (question, label, reason) => {
    expect(councilPrompt("Juno", "", "Sam: @everyone " + question)).toContain(`**${label}**`);
    expect(readVote([`**${label}**\n\n${reason}`], question)).toEqual({});
  });

  it("tells the bot who it is, what was said and how to answer, in that order", () => {
    const prompt = councilPrompt("Juno", "You are Juno.\nRole: Travel.\nYour memory (MEMORY.md):\n- Sam hates flying", "Sam: Train or bus?");
    expect(prompt.indexOf("You are Juno.")).toBe(0);
    expect(prompt.indexOf("Sam hates flying")).toBeLessThan(prompt.indexOf("Sam: Train or bus?"));
    expect(prompt.indexOf("Sam: Train or bus?")).toBeLessThan(prompt.indexOf("exactly LOOKUP"));
  });
});

describe("an open question's verdict", () => {
  const answers = [["a", "Pasta"], ["b", "Make noodles"], ["c", "Order pizza"]].map(([botId, choice]) => ({ botId: botId!, text: `**${choice}**\n\nGood.` }));

  it("reads what more than half say", () => {
    expect(readVerdict("VERDICT: **Cook pasta.**\nAGREE: 1, 2", "What do we eat?", answers)).toEqual({ decision: "Pasta", reason: "Good.", agree: ["a", "b"] });
    expect(verdictPrompt("What do we eat?", answers.map(({ text }) => text))).toContain("[3]\n**Order pizza**");
  });

  it.each([
    ["none", "NONE"], ["only half or fewer", "VERDICT: Pizza\nREASON: Fast.\nAGREE: 3"], ["an answer that is not there", "VERDICT: Pizza\nREASON: Fast.\nAGREE: 3, 4, 9"], ["no numbers", "VERDICT: Pizza\nREASON: Fast."],
    ["an answer that is not there beside two that are", "VERDICT: Pasta\nAGREE: 1, 2, 9"], ["numbers in words of its own", "VERDICT: Pasta\nAGREE: 1 and 2, not 3"],
  ])("has none with %s", (_case, reply) => {
    expect(readVerdict(reply, "What do we eat?", answers)).toBeUndefined();
  });

  it.each([
    ["What do we do?", ["Maybe", "No", "Yes"]],
    ["Is it safe?", ["Yes, only if it is wet", "Yes, only if it is dry", "Yes"]],
    ["When do we ship?", ["Ship on 12 May", "Ship on 14 May", "Ship on 12 May at noon"]],
    ["When do we ship?", ["Ship on Friday", "Ship on Monday", "On Friday"]],
    ["기차 탈까요?", ["기차가 좋아요", "기차는 안 돼요", "기차"]],
    ["What next?", ["Buy the boat", "Don't buy the boat", "The boat"]],
    ["When do we eat?", ["At 5 PM", "5 AM", "5 PM"]],
    ["How much may it cost?", ["5 million", "5 billion", "5 million"]],
    ["How do prices move?", ["5%", "-5%", "5%"]],
    ["How many guests?", ["At most 10", "At least 10", "10"]],
    ["Which language?", ["C", "C++", "C"]],
    ["Train or bus?", ["The train", "Take the bus", "Train"]],
    ["Tea or coffee?", ["Tea", "Both", "Tea"]],
    ["Take the job?", ["Accept", "Accept after they raise the pay", "Accept"]],
  ])("to %s never calls %j one answer, whatever the reader says", (question, picks) => {
    const said = picks.map((pick, i) => ({ botId: String(i), text: `**${pick}**\n\nIt fits.` }));
    expect(readVerdict(`VERDICT: ${picks[0]}\nAGREE: 1, 2, 3`, question, said)).toBeUndefined();
  });

  it.each([
    ["When do we eat?", ["At 5 PM", "5 PM sharp"]], ["Train or bus?", ["The train", "Go by train"]],
    ["What do we eat?", ["Pasta", "Cook pasta at home"]], ["Which vitamin?", ["Vitamin D", "D from the shop"]], ["How much?", ["$500", "About 500"]],
  ])("to %s lets a reader call %j one answer", (question, picks) => {
    const said = picks.map((pick, i) => ({ botId: String(i), text: `**${pick}**\n\nIt fits.` }));
    expect(readVerdict(`VERDICT: ${picks[0]}\nAGREE: 1, 2`, question, said)?.agree).toHaveLength(2);
  });

  it("shows an answer's own words, never the reader's", () => {
    expect(readVerdict("VERDICT: Sell the house\nREASON: Everyone hates it.\nAGREE: 1, 2", "What do we eat?", answers)).toEqual({ decision: "Pasta", reason: "Good.", agree: ["a", "b"] });
    const plain = ["I would go for soup tonight.", "Soup, I think. It is cold.", "**Pizza**\n\nFast."].map((text, i) => ({ botId: String(i), text }));
    expect(readVerdict("VERDICT: Soup\nAGREE: 1, 2", "What do we eat?", plain)).toEqual({ decision: "Soup", reason: "", agree: ["0", "1"] });
    expect(readVerdict("VERDICT: Rice\nAGREE: 1, 2", "What do we eat?", plain)).toBeUndefined();
  });

  it("counts no bot that said it has no pick", () => {
    const said = ["**Pasta**\n\nGood.", "**No clear pick**\n\nPasta or rice."].map((text, i) => ({ botId: String(i), text }));
    expect(readVerdict("VERDICT: Pasta\nAGREE: 1, 2", "What do we eat?", said)).toBeUndefined();
  });

  it("never drops a bot the picks already count", () => {
    const same = ["a", "b", "c", "d"].map((botId) => ({ botId, text: `**${botId === "d" ? "Noodles" : "Pasta"}**\n\nGood.` }));
    expect(readVerdict("VERDICT: Pasta\nREASON: Good.\nAGREE: 1, 2, 4", "What do we eat?", same)).toBeUndefined();
    expect(readVerdict("VERDICT: Pasta\nREASON: Good.\nAGREE: 1, 2, 3, 4", "What do we eat?", same)?.agree).toHaveLength(4);
  });
});
