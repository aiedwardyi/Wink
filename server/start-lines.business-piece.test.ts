import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { appMakerId, isBusinessPiece, makeLine } from "../shared/app-maker.ts";
import { DATA_DIR } from "./config.ts";
import { startNote, startOrder } from "./start-lines.ts";
import type { Message } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";

const desktop = join(DATA_DIR, "Desktop");
const downloads = join(DATA_DIR, "Downloads");
afterEach(() => {
  removeTestData(desktop);
  removeTestData(downloads);
});

let count = 0;
const row = (over: Partial<Message>): Message => ({ id: `row-${++count}`, at: count, role: "user", kind: "text", parentId: null, ...over });
const card = (options: string[], subtitle = "?") => row({ role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle, options, askUser: true } });
const answer = (to: Message, text: string) => row({ text, answersCard: to.id });
const turn = { threadId: "t", text: "said", resumeCursor: "old", resumeFallback: { text: "all of it" } };
const noted = async (order: Parameters<typeof startNote>[0]) => (await startNote(order, desktop, downloads))(turn);

describe("the piece for the business after the scan", () => {
  const line = row({ text: makeLine.en, sendId: appMakerId() });
  const ideas = card(["Pitch page: your coffee", "Timer", "Colors"]);
  const picked = answer(ideas, "Pitch page: your coffee");
  const asks = card([], "What does your business do?");
  const told = answer(asks, "We roast coffee and sell the beans to cafes.");
  const page = row({ role: "bot", text: "Here it is: [pitch.html](pitch.html). Empty places: Your price." });

  it("offers three small apps to a Make me something on the PC, no phone anywhere", async () => {
    const { text } = await noted(startOrder(() => [line].toReversed(), line)!);
    expect(text).not.toContain("the first choice is a piece for it");
  });

  it.each([
    ["typed words to a card without choices", [] as string[], "15,000 won a kilo"],
    ["a tapped choice", ["Korean", "English"], "English"],
  ])("does not tell the bot to make nothing for %s after the page stands", async (_name, options, words) => {
    const later = card(options, "One more thing?");
    const reply = answer(later, words);
    const order = startOrder(() => [line, ideas, picked, asks, told, page, later, reply].toReversed(), reply)!;
    const text = order ? (await noted(order)).text : "";
    expect(text).not.toContain("make nothing");
    expect(text).not.toContain("You have asked already");
  });

  it("knows the company page also when Korean writes it without the space", () => {
    expect(isBusinessPiece("회사소개서: 하버 카페")).toBe(true);
  });
});
