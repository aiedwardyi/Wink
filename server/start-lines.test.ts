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
const make = (locale: "en" | "ko" = "en", from?: "phone-" | "scan-") => row({ text: makeLine[locale], sendId: appMakerId(from) });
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
    expect(startOrder(() => [line, ideas, picked].toReversed(), picked)).toEqual({ does: "build", line, told: false });
  });

  it("looks at no name after a no on the phone", () => {
    const quiet = row({ text: makeLine.en, sendId: "app-maker-ideas-1" });
    expect(startOrder(() => [quiet], quiet)).toEqual({ does: "ideas", line: quiet });
  });

  it("follows the question to its own Make even across another start", () => {
    const scan = make("en", "scan-");
    const late = { ...ideas, parentId: line.id };
    const picked = answer(late, "Timer");
    for (const rows of [[line, late, scan, picked], [line, scan, late, picked]]) {
      expect(startOrder(() => rows.toReversed(), picked)?.line).toBe(line);
    }
  });

  it("still hears the answer to the question 1.0.367 asked", () => {
    const given = answer(asked, yes!);
    expect(startOrder(() => [line, asked, given].toReversed(), given)).toEqual({ does: "look", line });
    const refused = answer(asked, no!);
    expect(startOrder(() => [line, asked, refused].toReversed(), refused)).toEqual({ does: "ideas", line });
    const typed = answer(asked, "Something for my cafe");
    expect(startOrder(() => [line, asked, typed].toReversed(), typed)).toEqual({ does: "ideas", line });
    const picked = answer(ideas, "Timer");
    expect(startOrder(() => [line, asked, given, ideas, picked].toReversed(), picked)).toEqual({ does: "build", line, told: false });
  });

  it("keeps the look the long line of an older window asked for", () => {
    const old = row({ text: appMakerLine.ko, sendId: appMakerId() });
    expect(startOrder(() => [old].toReversed(), old)).toEqual({ does: "look", line: old });
  });

  it("builds the idea picked right under the long line of an older window", () => {
    const old = row({ text: appMakerLine.en, sendId: appMakerId() });
    const picked = answer(ideas, "Timer");
    expect(startOrder(() => [old, ideas, picked].toReversed(), picked)).toEqual({ does: "build", line: old, told: false });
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

describe("a piece for their business", () => {
  const line = make("en", "scan-");
  const piece = card(["Pitch page: your coffee", "Timer", "Colors"]);
  const picked = answer(piece, "Pitch page: your coffee");
  const more = card([]);
  const told = answer(more, "We roast coffee and sell the beans to cafes.");

  it.each(["Pitch page: your coffee", "Company page", "제안서: 원두 납품", "회사 소개"])("is built with its own words: %s", async (label) => {
    const given = await noted({ does: "build", line, picked: label });
    expect(given.text).toContain("They asked for a piece for their business");
    expect(given.text).not.toContain("They asked for a small app");
    expect(given.resumeFallback?.text).toContain("They asked for a piece for their business");
  });

  it("stays that piece when the bot has asked what the business does, and is not asked again", async () => {
    const first = startOrder(() => [line, piece, picked].toReversed(), picked)!;
    const second = startOrder(() => [line, piece, picked, more, told].toReversed(), told)!;
    expect([first.picked, second.picked]).toEqual(["Pitch page: your coffee", "Pitch page: your coffee"]);
    const [asks, builds] = [(await noted(first)).text, (await noted(second)).text];
    expect(asks).toContain("What does your business do?");
    expect(builds).toContain("They asked for a piece for their business");
    expect(builds).toContain("ask nothing more");
    expect(asks).not.toContain("ask nothing more");
  });

  it.each(["wait, stop", "what do you mean?"])("is not made from words that do not answer: %s", async (text) => {
    const words = answer(more, text);
    const given = await noted(startOrder(() => [line, piece, picked, more, words].toReversed(), words)!);
    expect(given.text).toContain("If their words do not tell what the business is, make nothing");
    expect(given.text).not.toContain("They have answered");
  });

  it("is no small app, and a small app is none", async () => {
    const timer = answer(piece, "Timer");
    const given = await noted(startOrder(() => [line, piece, timer].toReversed(), timer)!);
    expect(given.text).toContain("They asked for a small app");
    expect(given.text).not.toContain("their business");
  });

  it.each(["Pitch page, no thanks. I want Timer.", "make me a pitch tuner", "Pitch page: your coffee, what is that?", "제안서 말고 타이머요"])("leaves it to the bot what other words mean: %s", async (text) => {
    const said = answer(piece, text);
    const given = await noted(startOrder(() => [line, piece, said].toReversed(), said)!);
    for (const part of ["not what a word in them names", "They asked for a small app", "They asked for a piece for their business"]) expect(given.text).toContain(part);
    expect(given.text).not.toContain("You have asked already");
  });

  it.each(["Pitch page: your coffee", "Checklist"])("leaves own words to the bot in Korean like in English, whatever the first idea is: %s", async (first) => {
    const ideas = card([first, "Timer", "Colors"]);
    for (const text of ["회사 소개 페이지 부탁드립니다", "아니요, 아무것도 만들지 마세요", "이게 뭐예요?", "Pitch, no thanks", "Build a countdown timer"]) {
      const said = answer(ideas, text);
      const given = await noted(startOrder(() => [line, ideas, said].toReversed(), said)!);
      for (const part of ["want nothing made, make nothing", "They asked for a small app", "They asked for a piece for their business"]) expect(given.text).toContain(part);
    }
  });

  it("tells no more than the wish needs, and how the piece is made once it is wanted", async () => {
    const wish = answer(piece, "Make me a practice timer with a bell.");
    const { text } = await noted(startOrder(() => [line, piece, wish].toReversed(), wish)!);
    for (const part of ["They asked for a small app", "What does your business do?", "after a question offer the same ideas again"]) expect(text).toContain(part);
    expect(text).not.toContain("Five or six screens");
    expect(text.length).toBeLessThan(3_500);
    const named = answer(piece, "a pitch for my cafe");
    const business = answer(more, "We roast coffee.");
    for (const rows of [[line, piece, named], [line, piece, picked], [line, piece, wish, more, business]]) {
      expect((await noted(startOrder(() => rows.toReversed(), rows.at(-1)!)!)).text).toContain("Five or six screens");
    }
  });

  it("follows the idea tapped on the card that comes after a question", async () => {
    const asked = answer(piece, "Pitch page, what is that?");
    const again = card(piece.card!.options!);
    for (const [label, says] of [["Timer", "They asked for a small app"], ["Pitch page: your coffee", "They asked for a piece for their business"]] as const) {
      const tapped = answer(again, label);
      const { text } = await noted(startOrder(() => [line, piece, asked, again, tapped].toReversed(), tapped)!);
      expect(text).toContain("said\n\n" + says);
      expect(text).not.toContain("You have asked already");
    }
  });

  it("is offered first when the names show one, with no price, sale, debt or customer in any idea", async () => {
    files(desktop, "wholesale-list.xlsx");
    const { text } = await noted({ does: "look", line });
    expect(text).toContain("When the names show a business of their own, the first choice is a piece for it");
    expect(text).toMatch(/No label or reason .*price.*sale.*debt.*customer/);
    expect((await noted({ does: "ideas", line })).text).not.toContain("a business of their own");
  });

  it.each([undefined, "phone-"] as const)("comes only with the yes after the scan, not with another press (%s)", async (from) => {
    files(desktop, "wholesale-list.xlsx");
    const other = make("en", from);
    expect((await noted(startOrder(() => [other], other)!)).text).not.toMatch(/business of their own|No label or reason/);
    expect((await noted(startOrder(() => [other, piece, picked].toReversed(), picked)!)).text).toContain("They asked for a small app");
  });

  it("is still picked and told after a question typed beside the ideas", async () => {
    const aside = [row({ text: "What does pitch mean?" }), row({ role: "bot", text: "A short introduction." })];
    const rows = [line, piece, ...aside, picked, more, told].toReversed();
    expect(startOrder(() => rows.slice(2), picked)).toMatchObject({ line, picked: "Pitch page: your coffee", told: false });
    expect(startOrder(() => rows, told)).toMatchObject({ line, picked: "Pitch page: your coffee", told: true });
  });

  it("reads a long chat back no further than its start line", () => {
    const read: Message[] = [];
    startOrder(function* () { for (const each of [line, piece, picked, more, told].toReversed()) { read.push(each); yield each; } throw new Error("read on"); }, told);
    expect(read.at(-1)).toBe(line);
  });

  it("is over once a page stands, not when the bot only spoke of one", () => {
    const later = card(["Korean", "English"]);
    const reply = answer(later, "English");
    const order = (text: string, over: Partial<Message> = {}) => startOrder(() => [line, piece, picked, more, told, row({ role: "bot", text, ...over }), later, reply].toReversed(), reply);
    expect(order("Here it is: [pitch.html](pitch.html).")).toBeUndefined();
    expect(order("Like [this one](https://example.com/pitch.html)?")).toMatchObject({ does: "build" });
    expect(order("[pitch.html](pitch.html)", { stopped: true })).toMatchObject({ does: "build" });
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

  it.each([
    { does: "look", line: make() }, { does: "ideas", line: make("ko") }, { does: "build", line: make(), picked: undefined },
    { does: "build", line: make("en", "scan-"), picked: "Pitch page: your coffee" }, { does: "build", line: make(), picked: "a pitch tuner", ownWords: true },
  ] as const)("makes nothing in a project folder, which can be a customer's: $does $picked", async (order) => {
    const own = join(DATA_DIR, "workspaces", "nova");
    const told = async (cwd: string | undefined) => (await startNote(order, desktop, downloads, own, cwd))(turn);
    const given = await told(join(DATA_DIR, "customer-repo"));
    for (const text of [given.text, given.resumeFallback?.text]) expect(text).toContain(`Save the page and everything you make for it in ${own}, never in your project folder.`);
    for (const cwd of [own, undefined]) expect((await told(cwd)).text).not.toContain("project folder");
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
