import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { appMakerId, appMakerPick, madePages, makeLine } from "../shared/app-maker.ts";
import { DATA_DIR } from "./config.ts";
import { startNote, startOrder } from "./start-lines.ts";
import type { Message } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";

const [folder, desktop] = [join(DATA_DIR, "workspaces", "nova"), join(DATA_DIR, "Desktop")];
beforeEach(() => void [folder, desktop].forEach((path) => mkdirSync(path, { recursive: true })));
afterEach(() => [folder, desktop].forEach((path) => removeTestData(path)));

let count = 0;
const row = (over: Partial<Message>): Message => ({ id: `row-${++count}`, at: count, role: "user", kind: "text", parentId: null, ...over });
const card = (options: string[]) => row({ role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: "?", options, askUser: true } });
const answer = (to: Message, text: string) => row({ text, answersCard: to.id });
const heard = async (rows: Message[]) => {
  const order = startOrder(() => rows.toReversed(), rows.at(-1)!);
  return order && (await startNote(order, desktop, desktop, folder))({ threadId: "t", text: "said" }).text;
};
const UNIVERSE = /universe|galaxy|a star in/i;
const PIECE = /piece for (?:it|their business)|pitch|company page|what does your business do/i;

it.each([["A universe", "Pitch: your roastery"], ["나만의 우주", "회사소개: 하버 카페"]])("keeps %s from the PC and %s from the phone apart, each to its end", async (universe, piece) => {
  const line = row({ text: makeLine.en, sendId: appMakerId() });
  const ideas = card([universe, "Checklist", "Colors"]);
  const pick = answer(ideas, universe);
  const looked = row({ role: "bot", kind: "activity", tool: { name: "Read", ok: true } });
  const link = row({ role: "bot", text: `[Universe](<${join(folder, "universe.html")}>)` });
  const who = card([]);
  const names = [line, ideas, pick, looked, link, who, answer(who, "me and my dog Max")];
  expect(await heard([line])).not.toMatch(PIECE);
  for (const [rows, says] of [[names.slice(0, 3), "Who should be a star in it?"], [names, "put those names in"]] as const) {
    const text = await heard([...rows]);
    expect(text).toContain(says);
    expect(text).not.toMatch(PIECE);
  }
  expect(appMakerPick(names)?.id).toBe(pick.id);
  expect(madePages(names, "/")).toHaveLength(1);

  const scan = row({ text: makeLine.en, sendId: appMakerId("scan-") });
  const offers = card([piece, "Checklist", "Colors"]);
  const what = card([]);
  const business = [scan, offers, answer(offers, piece), what, answer(what, "Harbor, we roast coffee for cafes")];
  expect(await heard([scan])).toMatch(PIECE);
  for (const [rows, says] of [[business.slice(0, 3), "What does your business do?"], [business, "You have asked already"]] as const) {
    const text = await heard([...rows]);
    expect(text).toContain(says);
    expect(text).not.toMatch(UNIVERSE);
  }
  const page = row({ role: "bot", text: `[Page](<${join(folder, "harbor.html")}>)` });
  const more = card(["Warmer", "Cooler"]);
  expect(await heard([...business, page, more, answer(more, "Warmer")])).toBeUndefined();
});
