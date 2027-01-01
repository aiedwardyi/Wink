import { describe, expect, it, vi } from "vitest";

import { appMakerId, appMakerPick, fetchFileId, fetchLine, isBusinessPiece, makeLine, orderOf, picksPiece, typedPick } from "./app-maker.ts";
import { sortRows } from "./path-rows.ts";

const row = (id: string, over: object = {}) => ({ id, role: "user", kind: "text", text: id, ...over });
const line = row("line", { text: makeLine.en, sendId: appMakerId("scan-") });
const ideas = row("ideas", { role: "bot", kind: "options", card: { options: ["Pitch page: your coffee", "Timer", "제안서: 원두 납품"] } });
const under = (text: string, rows = [line, ideas]) => picksPiece(rows, row("said", { text, answersCard: "ideas" }));

describe("words under the ideas", () => {
  it.each([
    "Pitch page: your coffee", "제안서: 원두 납품", "Pitch page, no thanks. I want Timer.", "make me a pitch tuner", "Pitch page, what is that?", "제안서 말고 다른 거", "Something for my cafe",
    "회사 소개 페이지 부탁드립니다", "아니요, 아무것도 만들지 마세요", "이게 뭐예요?",
  ])("go to the bot with the piece beside them unless they are another label: %s", (text) => expect(under(text)).toBe(true));

  it("are no piece when they are another label, or the card offers none", () => {
    expect(under("Timer")).toBe(false);
    expect(under("Make me a pitch", [line, { ...ideas, card: { options: ["Timer", "Colors"] } }])).toBe(false);
  });

  it("order it only after the scan, and never from a card with files", () => {
    for (const sent of [{ sendId: appMakerId() }, { sendId: appMakerId("phone-") }, { text: fetchLine.en, sendId: fetchFileId() }]) {
      expect(under("Make me a pitch", [{ ...line, ...sent }, ideas])).toBe(false);
    }
  });
});

it("knows the company page also without the space", () => {
  expect(["회사소개", "회사 소개", "회사소개서: 하버 카페"].every((label) => isBusinessPiece(label))).toBe(true);
});

it("keeps the pick after a question typed beside the ideas, and lets go with the next line of their own", () => {
  const pick = row("pick", { answersCard: "ideas" });
  expect(appMakerPick([line, ideas, row("What is a timer?"), pick])?.id).toBe("pick");
  expect(appMakerPick([line, ideas, pick, row("And now a poem")])).toBeUndefined();
  const poem = row("poem", { role: "bot", card: { options: ["Short", "Long"] } });
  expect(appMakerPick([line, ideas, pick, row("And now a poem"), poem, row("short", { answersCard: "poem" })])).toBeUndefined();
});

it("counts the first answer when both screens answered one card", () => {
  const [first, second] = ["Pitch page: your coffee", "Timer"].map((text, at) => row("press-" + at, { text, answersCard: "ideas" }));
  expect(orderOf([line, ideas, first!, second!].toReversed()).answers).toEqual([first]);
  expect(orderOf([line, ideas, first!].toReversed(), second).answers).toEqual([first]);
  expect(picksPiece([line, ideas, first!, second!], { ...first!, text: "Timer" })).toBe(false);
});

it("takes a label only when its ideas are the newest open question", () => {
  const ask = (id: string, options: string[]) => ({ ...row(id), kind: "options", role: "bot", card: { askUser: true, staysOpen: true, subtitle: id, options } } as const);
  const chat = [line, ask("ideas", ["A universe", "Timer"]), row("poem"), ask("title", [])];
  const pick = () => typedPick("A universe", chat, () => chat.toReversed());
  expect(pick()).toBeUndefined();
  chat.push(row("Blue", { answersCard: "title" }));
  expect(pick()).toBe("ideas");
});

it("checks typed words without reading every row of a loaded chat", () => {
  const chat = Array.from({ length: 300 }, (_, at) => row(`r${at}`, { role: "bot" }));
  sortRows(chat, 0);
  let reads = 0;
  for (const [at, message] of chat.entries()) Object.defineProperty(chat, at, { get: () => (reads++, message) });
  for (const text of ["One more", "Another question"]) expect(typedPick(text, chat, () => chat.toReversed())).toBeUndefined();
  expect(reads).toBeLessThan(chat.length);
});

it("walks a very long chat back in one pass, oldest row first", () => {
  const between = Array.from({ length: 20_000 }, (_, at) => row(`r${at}`, { role: "bot" }));
  const chat = [line, ideas, ...between];
  const unshift = vi.spyOn(Array.prototype, "unshift");
  const { line: from, first, since } = orderOf(chat.toReversed(), row("said", { answersCard: "ideas" }));
  const moves = unshift.mock.calls.length;
  unshift.mockRestore();
  expect([from, first, since]).toEqual([line, ideas, chat]);
  expect(moves).toBe(0);
});
