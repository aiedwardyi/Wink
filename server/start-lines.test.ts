import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { appMakerId, appMakerLine, fetchFileId, fetchLine, makeLine, startQuestions } from "../shared/app-maker.ts";
import { DATA_DIR } from "./config.ts";
import { isStartLine, startNote, startOrder, startQuestion, startsOnce } from "./start-lines.ts";
import type { Message } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";

const desktop = join(DATA_DIR, "Desktop");
const downloads = join(DATA_DIR, "Downloads");
afterEach(() => {
  removeTestData(desktop);
  removeTestData(downloads);
});

/** Newest first. */
function files(folder: string, ...names: string[]) {
  mkdirSync(folder, { recursive: true });
  names.forEach((name, at) => {
    writeFileSync(join(folder, name), "private contents");
    utimesSync(join(folder, name), 8000 - at, 8000 - at);
  });
}

let count = 0;
const row = (over: Partial<Message>): Message => ({ id: `row-${++count}`, at: count, role: "user", kind: "text", parentId: null, ...over });
const make = (locale: "en" | "ko" = "en") => row({ text: makeLine[locale], sendId: appMakerId() });
const fetches = (locale: "en" | "ko" = "en") => row({ text: fetchLine[locale], sendId: fetchFileId() });
const card = (options: string[]) => row({ role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: "?", options, askUser: true } });
const answer = (to: Message, text: string) => row({ text, answersCard: to.id });
const turn = { threadId: "t", text: "said", resumeCursor: "old", resumeFallback: { text: "all of it" } };
const noted = async (order: Parameters<typeof startNote>[0]) => (await startNote(order, desktop, downloads))(turn);

describe("what Wink asks under a start line", () => {
  it.each(["en", "ko"] as const)("asks nothing before it looks at the file names: the press was the yes (%s)", async (locale) => {
    files(desktop, "menu.pdf");
    expect(await startQuestion(make(locale), desktop)).toBeNull();
  });

  it("asks nothing under the long line of an older window or a line that was only typed", async () => {
    const old = row({ text: appMakerLine.en, sendId: appMakerId() });
    expect(isStartLine(old)).toBe(true);
    expect(await startQuestion(old, desktop)).toBeNull();
    const typed = row({ text: makeLine.en, sendId: "typed" });
    expect(isStartLine(typed)).toBe(false);
    expect(await startQuestion(typed, desktop)).toBeNull();
  });

  it("offers the four newest files a phone can open", async () => {
    files(desktop, "a.jpg", "Wink.lnk", "~$b.docx", "b.docx", ".hidden", "site.url", "c.pdf", "d.txt", "e.txt");
    mkdirSync(join(desktop, "Trips"));
    expect(await startQuestion(fetches(), desktop)).toMatchObject({ options: ["a.jpg", "b.docx", "c.pdf", "d.txt"] });
    expect(await startQuestion(fetches("ko"), desktop)).toMatchObject({ subtitle: expect.stringContaining(startQuestions.ko.file.title) });
  });

  it("lets the bot look around when the desktop has none", async () => {
    expect(await startQuestion(fetches(), desktop)).toBeNull();
    expect(await startQuestion(fetches(), undefined)).toBeNull();
  });
});

describe("which start line a turn works on", () => {
  const [yes, no] = startQuestions.en.names.options;
  const line = make();
  const asked = card([yes!, no!]);
  const ideas = card(["Timer", "Checklist", "Colors"]);

  it("looks at once, and builds what was picked", () => {
    expect(startOrder(() => [line].toReversed(), line)).toEqual({ does: "look", line });
    const picked = answer(ideas, "Timer");
    expect(startOrder(() => [line, ideas, picked].toReversed(), picked)).toEqual({ does: "build", line });
  });

  it("still hears the answer to the question 1.0.367 asked", () => {
    const given = answer(asked, yes!);
    expect(startOrder(() => [line, asked, given].toReversed(), given)).toEqual({ does: "look", line });
    const refused = answer(asked, no!);
    expect(startOrder(() => [line, asked, refused].toReversed(), refused)).toEqual({ does: "ideas", line });
    const typed = answer(asked, "Something for my cafe");
    expect(startOrder(() => [line, asked, typed].toReversed(), typed)).toEqual({ does: "ideas", line });
    const picked = answer(ideas, "Timer");
    expect(startOrder(() => [line, asked, given, ideas, picked].toReversed(), picked)).toEqual({ does: "build", line });
  });

  it("keeps the look the long line of an older window asked for", () => {
    const old = row({ text: appMakerLine.ko, sendId: appMakerId() });
    expect(startOrder(() => [old].toReversed(), old)).toEqual({ does: "look", line: old });
  });

  it("builds the idea picked right under the long line of an older window", () => {
    const old = row({ text: appMakerLine.en, sendId: appMakerId() });
    const picked = answer(ideas, "Timer");
    expect(startOrder(() => [old, ideas, picked].toReversed(), picked)).toEqual({ does: "build", line: old });
  });

  it("sends the picked file, and hears words typed instead", () => {
    const wish = fetches();
    const which = card(["a.jpg", "b.docx"]);
    const picked = answer(which, "b.docx");
    expect(startOrder(() => [wish, which, picked].toReversed(), picked)).toEqual({ does: "fetch", line: wish, picked: "b.docx" });
    const typed = answer(which, "the menu");
    expect(startOrder(() => [wish, which, typed].toReversed(), typed)).toEqual({ does: "fetch", line: wish, picked: undefined });
  });

  it("is over with the next line of their own", () => {
    const next = row({ text: "And now a poem" });
    const poem = card(["Short", "Long"]);
    const chosen = answer(poem, "Short");
    const rows = [line, asked, answer(asked, yes!), next, poem, chosen];
    expect(startOrder(() => rows.toReversed(), next)).toBeUndefined();
    expect(startOrder(() => rows.toReversed(), chosen)).toBeUndefined();
  });
});

describe("what the bot reads with that turn alone", () => {
  it("gets the names, in a session nobody resumes", async () => {
    files(desktop, "winter-menu.pdf");
    files(downloads, "shift-plan.xlsx");
    const order = { does: "look", line: make() } as const;
    const given = await noted(order);
    for (const text of [given.text, given.resumeFallback?.text]) {
      expect(text).toContain('<wink-desktop>["winter-menu.pdf"]');
      expect(text).toContain('<wink-downloads>["shift-plan.xlsx"]');
      expect(text).toContain(`"${makeLine.en}" stands for: ${appMakerLine.en}`);
    }
    expect(given).toMatchObject({ ephemeral: true, resumeCursor: undefined });
    expect(startsOnce(order)).toBe(true);
    expect(turn.text).toBe("said");
  });

  it("gets no name after a no", async () => {
    files(desktop, "winter-menu.pdf");
    const given = await noted({ does: "ideas", line: make("ko") });
    expect(given.text).not.toContain("winter-menu");
    expect(given.text).toContain("without a look at their files");
    expect(given.text).toContain("a focus timer, a daily checklist and a color palette maker");
  });

  it("builds in the chat's own session, and sends one file by its full path", async () => {
    files(desktop, "winter-menu.pdf");
    const built = { does: "build", line: make() } as const;
    const given = await noted(built);
    expect(given.text).not.toContain("winter-menu");
    expect(given).toMatchObject({ resumeCursor: "old" });
    expect(startsOnce(built)).toBe(false);
    const sent = await noted({ does: "fetch", line: fetches(), picked: "winter-menu.pdf" });
    expect(sent.text).toContain(JSON.stringify([join(desktop, "winter-menu.pdf")]));
    expect(sent).toMatchObject({ resumeCursor: "old" });
  });
});
