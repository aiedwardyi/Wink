import { describe, expect, it } from "vitest";

import { pickOutcome, savePickResult, saveReport, validExpectation, type PickResult } from "./pick-results.ts";
import { applyPicks, mergeTimelines, parseTimeline, pickKeysList, picksBlock, renderTimeline, timelineHolds } from "./picks.ts";
import { choicePart, hiddenFromRecall } from "./recall-row.ts";
import type { Message } from "./store.ts";

const at = new Date(2026, 11, 27, 10, 0, 1).getTime();
const notes = applyPicks("", [{ kind: "pick", key: "Layout", picked: "Tiles", said: "Tiles", at }])!.text;
const pick = () => parseTimeline(notes).entries[0]!;
const source: Message = { role: "user", kind: "text", id: "later", at: at + 1, text: "The menu still jumps. Can you fix that?" };
const result: PickResult = { text: "The menu still jumps.", who: "person", messageId: source.id, at: source.at, asExpected: false };

describe("a pick's result", () => {
  it.each([
    { text: "The menu jumps." }, { text: "the menu still jumps." }, { text: " " }, { messageId: "other" },
    { at }, { at: at + 2 }, { who: "bot" as const },
  ])("refuses an unsupported claim %o", (change) => {
    const entry = pick();
    expect(savePickResult(entry, { ...result, ...change }, source)).toBe(false);
    expect(entry.extra).toEqual([]);
  });

  it.each([at - 1, at])("refuses a real quote at or before the pick at %i", (when) => {
    expect(savePickResult(pick(), { ...result, at: when }, { ...source, at: when })).toBe(false);
  });

  it.each(["Page checks", "0  issues", "0개 문제", "이슈 0개", "페이지 검사", "Live Verify", "report.pdf", "profile.txt", "main.go", "메뉴가 app.tsx에서 깨져요", "main.go를 고쳤어요", "테스트", "빌드", "검사", "문제 0 개", "eslint", "test", "verify", "lint", "Bash", "grep", "run_tests()", "..."])("leaves check labels and file names out of both rows: %s", (text) => {
    expect([validExpectation(text), savePickResult(pick(), { ...result, text }, { ...source, text })]).toEqual([false, false]);
  });

  const card = (text: string, from?: Message["from"], came?: Partial<NonNullable<Message["card"]>["came"]>): Message => ({
    id: "q", at: at - 1, role: "bot", kind: "options", from,
    card: { title: "", subtitle: "Which?", options: [], askUser: true, came: { answerId: "a", text, messageId: source.id, ...came } },
  });
  const asked = (expect?: string) => ({
    ...pick(), questionId: "q", messageId: "a",
    extra: expect ? [`<!-- Expected ${JSON.stringify({ text: expect, at: at - 1, questionId: "q" })} -->`] : [],
  });

  it.each([true, false])("keeps a reported verdict of %s through a Timeline round trip", (asExpected) => {
    const entry = asked("The menu fits");
    const question = card(result.text, undefined, { at: 1, asExpected });
    expect(saveReport(entry, question, { ...source, role: "bot" })).toBe(true);
    const saved = renderTimeline({ head: "", entries: [entry] });
    expect(pickOutcome(parseTimeline(saved).entries[0]!).actual).toMatchObject({ asExpected, told: 1 });
  });

  it.each([
    ["As expected.", true], ["It was as expected.", true], ["As expected, it fits on my phone.", true],
    ["Not as expected.", false], ["It was not as expected.", false], ["예상과 달라요.", false], ["예상대로 잘 됐어요.", true],
    ["As expected. Thank you.", true], ["Not as expected. Can you fix that?", false],
  ] as const)("takes the person's %s over the bot's verdict", (text, stated) => {
    const entry = asked("The menu fits");
    expect(saveReport(entry, card(text, undefined, { asExpected: !stated }), { ...source, text })).toBe(true);
    expect(pickOutcome(entry).actual?.asExpected).toBe(stated);
  });

  it("uses the bot's verdict for a person's quote that leaves the comparison open", () => {
    const entry = asked("The menu fits");
    expect(saveReport(entry, card(result.text, undefined, { asExpected: false }), source)).toBe(true);
    expect(pickOutcome(entry).actual).toMatchObject({ who: "person", asExpected: false });
  });

  it("keeps the report without a sign when a synced card has a non-boolean verdict", () => {
    const entry = asked("The menu fits");
    const question = card(result.text);
    Object.assign(question.card!.came!, { asExpected: "false" });
    expect(saveReport(entry, question, source)).toBe(true);
    expect(pickOutcome(entry).actual).toMatchObject({ text: result.text });
    expect(pickOutcome(entry).actual).not.toHaveProperty("asExpected");
  });

  it.each(["bot", "user"] as const)("leaves an unjudged %s report gray even when it repeats the guess", (role) => {
    const text = "The menu fits";
    const entry = asked(text);
    expect(saveReport(entry, card(text, undefined, { at: 1 }), { ...source, role, text })).toBe(true);
    expect(pickOutcome(entry).actual).not.toHaveProperty("asExpected");
  });

  it.each([["unresponsive", "responsive"], ["invalid", "valid"], ["not-working", "working"], ["non-functional", "functional"], ["메뉴가 맞아요", "맞아"]])("does not turn %s into %s", (message, text) => {
    for (const role of ["bot", "user"] as const) expect(saveReport(asked(), card(text), { ...source, role, text: message })).toBe(false);
  });

  it.each([
    ["It was not as expected.", "as expected"], ["로그인이 안 돼요", "돼요"], ["아직 못 열어요", "열어요"], ["It didn't work", "work"], ["Not really working", "working"],
    ["The menu fits nowhere.", "The menu fits"], ["The menu fits until I restart, then it disappears.", "The menu fits"], ["The menu fits... not", "The menu fits"],
    ["We lost 1,000 rows.", "We lost 1"], ["It took 1.75 seconds.", "75 seconds"], ["완료 시간은 14:35입니다.", "완료 시간은 14"],
    ["메뉴가 잘 맞는 게 아닙니다.", "메뉴가 잘 맞는"], ["It is not true that the menu fits.", "the menu fits"], ["Jo said “The menu fits”.", "The menu fits"], ["Still open:\n- The menu fits", "The menu fits"],
    ["I was wrong when I said at 9 a.m. the menu fits.", "the menu fits"], ["It is not true, as of Oct. 5, that the menu fits.", "the menu fits"], ["Contrary to what Dr. Lee wrote, the menu fits only sideways.", "the menu fits"],
    ["Nobody at the U.S. office said the menu fits.", "the menu fits"], ["In build no. 12 it never happened that the menu fits.", "the menu fits"], ["It is not so that\nthe menu fits", "the menu fits"], ["The menu fits\n  only when the sidebar is closed", "The menu fits"],
    ["메뉴가 맞는다고\n보기 어려워요", "메뉴가 맞는다고"],
  ])("files the whole sentence and no verdict when a quote alone would say more: %s", (message, text) => {
    for (const role of ["bot", "user"] as const) {
      const entry = asked(text);
      expect(saveReport(entry, card(text), { ...source, role, text: `First things first. ${message} More later.`.replace(/ More later\.$/, message.endsWith(".") ? "$&" : "") })).toBe(true);
      expect(pickOutcome(entry)).toMatchObject({ expect: text, actual: { text: message, who: role === "user" ? "person" : "bot" } });
      expect(pickOutcome(entry).actual).not.toHaveProperty("asExpected");
    }
  });

  it.each([
    ["The menu fits", "The menu fits.", undefined], ["The menu fits", "Yes, the menu fits!", undefined], ["The menu fits", "As expected, the menu fits.", true], ["The menu fits", "Works as expected.", true],
    ["The import failed", "The import failed.", undefined], ["메뉴가 맞아요", "네, 메뉴가 맞아요", undefined], ["메뉴가 맞아요", "예상대로예요.", true], ["메뉴가 맞아요", "예상과 같아요.", true],
    ["The menu fits", "Not as expected, the menu is clipped.", false], ["메뉴가 맞아요", "예상과 달라요.", false],
    ["메뉴가 맞아요", "예상과 같지 않아요.", undefined], ["메뉴가 맞아요", "예상과 다르지 않아요.", undefined], ["메뉴가 맞아요", "예상대로 되지 않았어요.", undefined], ["메뉴가 맞아요", "예상과 달라진 게 없어요.", undefined],
    ["The import will fail", "The import failed.", undefined], ["The export works", "It was broken before. The export works now.", undefined], ["The menu fits", "The menu fits but the export failed.", undefined],
    ["The menu fits", "The menu fits. Just kidding, it covers half the screen.", undefined], ["The menu fits", "The menu still jumps.", undefined], ["The menu is not too wide", "The menu is too wide.", undefined],
    ["The menu fits", "Not as expected at first, now the menu fits.", undefined], ["The menu fits", "Not as expected, then I looked again and the menu fits.", undefined], ["메뉴가 맞아요", "예상과 달랐던 건 없어요.", undefined],
  ])("takes a verdict only from the person's whole message: %s / %s", (guess, text, verdict) => {
    const entry = asked(guess);
    expect(saveReport(entry, card(text), { ...source, text })).toBe(true);
    expect(pickOutcome(entry).actual?.asExpected).toBe(verdict);
  });

  it.each([
    ["The menu fits", "The menu fits. Correction: on the new build it covers half the screen.", "The menu fits."], ["The menu fits", "Not checked yet:\n1. The menu fits\n2. The export works", "The menu fits"],
    ["The menu fits", "**Before**\nThe menu fits\n\n**After**\nThe last row is cut off", "The menu fits"], ["메뉴가 맞아요", "메뉴가 맞아요. 그런데 휴대폰에서는 잘려요.", "메뉴가 맞아요."],
    ["The menu fits", "1. The menu fits. ❌", "The menu fits."], ["The menu fits", "The menu fits. Are you kidding me?", "The menu fits."], ["The menu fits", "the menu fits. are you kidding me?", "the menu fits."], ["메뉴가 맞아요", "메뉴가 맞아요. 장난하세요?", "메뉴가 맞아요."], ["The menu fits", "As expected, please fix the clipping.", "As expected, please fix the clipping."],
  ])("gives no verdict on a part of a message: %s / %s", (guess, text, kept) => {
    for (const role of ["bot", "user"] as const) {
      const entry = asked(guess);
      expect(saveReport(entry, card(text.startsWith("As") ? "As expected" : text.includes("the menu") ? "the menu fits" : guess), { ...source, role, text })).toBe(true);
      expect(pickOutcome(entry).actual).toMatchObject({ text: kept });
      expect(pickOutcome(entry).actual).not.toHaveProperty("asExpected");
    }
  });

  it.each([
    ["The menu fits, right?", "The menu fits"], ["메뉴가 맞아요?ㅋㅋ", "메뉴가 맞아요"], ["메뉴가 맞아요? ㅠㅠ", "메뉴가 맞아요? ㅠㅠ"], ["The menu fits?lol", "The menu fits?lol"], ["메뉴가 맞아요❓", "메뉴가 맞아요"], ["The menu fits⁉️ The logo is new.", "The menu fits"], ["1. The menu fits?", "1. The menu fits?"], ["Is it true that the menu fits on phones?", "the menu fits"], ["> The menu fits\nIs that so", "The menu fits"], ["Example:\n```txt\nThe menu fits\n```", "The menu fits"], ["<pasted-text>The menu fits</pasted-text>", "The menu fits"],
  ])("takes no question, quote or example for a result, whoever wrote it: %s", (text, words) => {
    for (const role of ["bot", "user"] as const) expect(saveReport(asked(), card(words), { ...source, role, text })).toBe(false);
  });

  it.each([undefined, { botId: "bot-a", name: "Wink", color: "teal" }])("files the person's own words when their bot reports them, asked by %o", (from) => {
    const entry = asked();
    expect(saveReport(entry, card(result.text, from), source)).toBe(true);
    expect(pickOutcome(entry).actual).toMatchObject({ who: "person", text: result.text, full: source.text, at: source.at });
  });

  it.each([
    { author: { kind: "person", id: "p", name: "Mina" } }, { takenBack: true }, { queued: true }, { toVisitor: true }, { from: { botId: "bot-b", name: "Other", color: "teal" } }, { at: at - 1 },
  ] as Partial<Message>[])("never files words as the person's that they did not say about it: %o", (row) => {
    const entry = asked();
    expect(saveReport(entry, card(result.text), { ...source, ...row })).toBe(false);
    expect(entry.extra).toEqual([]);
  });

  it.each([
    ["The menu still jumps?", "The menu still jumps"], ["Can we make the menu smaller?", "Can we make the menu smaller?"], ["Thanks. Make the menu smaller", "Make the menu smaller"], ["메뉴를 고쳐 주세요.", "메뉴를 고쳐 주세요."], ["메뉴가 맞을까요", "메뉴가 맞을까요"],
  ])("never files a question or a request as what really happened: %s", (text, words) => {
    const entry = asked();
    expect(saveReport(entry, card(words), { ...source, text })).toBe(false);
    expect(saveReport(entry, card("The menu still jumps. Can you fix that?"), source)).toBe(true);
    expect(pickOutcome(entry).actual?.text).toBe(source.text);
  });

  it.each([
    ["The menu fits on my phone, can you do the next one?", "The menu fits on my phone"], ["it works now, the title too, shall we ship it?", "it works now, the title too"], ["메뉴는 이제 맞아요, 다음 거 할까요?", "메뉴는 이제 맞아요"],
    ["The menu fits now - can we ship it?", "The menu fits now"], ["The menu fits on the phone (shall I do the tablet next?)", "The menu fits on the phone"], ["The menu fits nowhere, why?", "The menu fits nowhere"],
    ["The page check found 0 issues and the menu fits.", "The page check found 0 issues and the menu fits."],
  ])("files what a sentence tells before its request or beside a check: %s", (text, kept) => {
    for (const role of ["bot", "user"] as const) {
      const entry = asked("The menu fits");
      expect(saveReport(entry, card(/the menu fits|it works now|메뉴는 이제 맞아요/i.exec(text)![0]), { ...source, role, text })).toBe(true);
      expect(pickOutcome(entry).actual).toMatchObject({ text: kept });
      expect(pickOutcome(entry).actual).not.toHaveProperty("asExpected");
    }
  });

  it.each([["Is it true that the menu fits, can you check?", "the menu fits"], ["Tell me, can you say the menu fits?", "the menu fits"], ["다음 거요, 메뉴가 맞을까요?", "메뉴가 맞을까요"]])("takes nothing from a sentence that asks about it: %s", (text, words) => {
    for (const role of ["bot", "user"] as const) expect(saveReport(asked(), card(words), { ...source, role, text })).toBe(false);
  });

  it.each([["The menu fits ".repeat(7000) + "?", false], ["The menu fits. " + "?".repeat(100_000) + "x", true], ["The menu fits" + ".".repeat(100_000) + "x", true], ["The menu fits, ".repeat(7000) + "ok?", false]])("reads an odd text of a hundred thousand letters at once", (text, taken) => {
    const started = performance.now();
    expect(saveReport(asked("The menu fits"), card("The menu fits"), { ...source, role: "bot", text })).toBe(taken);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("never files the question a card answer names as the person's words", () => {
    const row = { ...source, answersCard: "q2", text: "Re: “The header still jumps, fix it too”\n" + source.text };
    const entry = asked();
    expect(saveReport(entry, card("The header still jumps, fix it too"), row)).toBe(false);
    expect(saveReport(entry, card(result.text), row)).toBe(true);
    expect(pickOutcome(entry).actual).toMatchObject({ text: result.text, full: source.text });
  });

  it.each([["person", source], ["bot", { ...source, role: "bot" }]] as [string, Message][])("keeps a long result of the %s no longer than the other words of a pick", (_who, row) => {
    const jumps = "The menu still jumps ".repeat(1000).trim();
    const whole = asked();
    expect(saveReport(whole, card(jumps), { ...row, text: jumps })).toBe(true);
    expect(pickOutcome(whole).actual!.text).toMatch(/^The menu still jumps .*(?:The|menu|still|jumps)\.\.\.$/);
    const part = asked();
    expect(saveReport(part, card("It fell apart on my phone"), { ...row, text: `${jumps}. It fell apart on my phone. ${jumps}` })).toBe(true);
    expect(pickOutcome(part).actual!.text).toBe("It fell apart on my phone.");
    if (row === source) expect(pickOutcome(part).actual!.full).toMatch(/^(?:The|menu|still|jumps) .*jumps\. It fell apart on my phone\. The menu .*(?:The|menu|still|jumps)$/);
    for (const entry of [whole, part]) expect(entry.extra.join("\n").length).toBeLessThan(1_100);
  });

  it("keeps the words around a quote when its sentence is long", () => {
    const entry = asked();
    const text = `The menu ${"on every wide screen ".repeat(30)}fell apart ${"in the old build ".repeat(30)}again.`;
    expect(saveReport(entry, card("fell apart"), { ...source, text })).toBe(true);
    expect(pickOutcome(entry).actual!.text).toMatch(/^\.\.\.(?:on|every|wide|screen) .*fell apart in the old .*(?:in|the|old|build)\.\.\.$/);
    expect(entry.extra.join("\n").length).toBeLessThan(1_100);
  });

  it("shows a bot's words as they read in the chat", () => {
    const entry = asked("The menu fits");
    expect(saveReport(entry, card("The menu fits"), { ...source, role: "bot", text: "Two things:\n\n- **Header:** gone.\n- The **menu** jumps. `The menu fits` on phones." })).toBe(true);
    expect(pickOutcome(entry).actual?.text).toBe("The menu fits on phones.");
    const other = asked();
    expect(saveReport(other, card("gone"), { ...source, role: "bot", text: "Two things:\n\n- **Header:** gone.\n- More" })).toBe(true);
    expect(pickOutcome(other).actual?.text).toBe("Header: gone.");
  });

  it.each([
    "The calculator shows 9 for 3**2 now.", "Typing 2**10 gives 1024 now.", "It says 2 ** 3 is 8.", "The __init__ hook runs once now.",
  ])("leaves signs that belong to a bot's words: %s", (text) => {
    const entry = asked();
    expect(saveReport(entry, card(text), { ...source, role: "bot", text })).toBe(true);
    expect(pickOutcome(entry).actual?.text).toBe(text);
  });

  it.each([
    ["**메뉴**가 맞아요.", "메뉴가 맞아요."], ["The menu __now fits__ here.", "The menu now fits here."], ["`2 ** 3` is 8 and **done**.", "2 ** 3 is 8 and done."],
  ])("still takes bold and code marks off: %s", (text, shown) => {
    const entry = asked();
    expect(saveReport(entry, card(text), { ...source, role: "bot", text })).toBe(true);
    expect(pickOutcome(entry).actual?.text).toBe(shown);
  });

  it.each([
    ["Yes button shows first", "Button shows first."], ["예 버튼이 보여요", "버튼이 보여요."],
    ["Yes button shows first", "Yes button shows first."], ["The button shows first", "Yes, the button shows first."], ["버튼이 보여요", "네, 버튼이 보여요."],
  ])("does not infer a verdict from the forecast %s with or without its first word: %s", (forecast, text) => {
    const entry = asked(forecast);
    expect(saveReport(entry, card(text), { ...source, text })).toBe(true);
    expect(pickOutcome(entry).actual).not.toHaveProperty("asExpected");
  });

  describe("two PCs merged", () => {
    type Came = Partial<NonNullable<Message["card"]>["came"]>;
    const report = (entry: ReturnType<typeof asked>, id: string, text: string, came: Came, change: Partial<Message> = {}) =>
      saveReport(entry, card(text, undefined, { messageId: id, ...came }), { ...source, id, text, ...change });
    const save = (id: string, text: string, came: Came, change?: Partial<Message>) => {
      const entry = asked();
      expect(report(entry, id, text, came, change)).toBe(true);
      return entry;
    };
    const shown = (...entries: { extra: string[] }[]) => [entries, entries.toReversed()].map((order) => pickOutcome({ ...asked(), extra: order.flatMap(({ extra }) => extra) }).actual?.text);
    const bot = { role: "bot" as const, at: at + 500 };

    it("shows the latest report of the same words in either merge order", () => {
      const earlier = save("first", "The menu fits", { at: 1, asExpected: false }, bot);
      const later = save("first", "The menu fits", { at: 2, asExpected: true }, bot);
      for (const order of [[earlier, later], [later, earlier]]) {
        const merged = { ...asked(), extra: order.flatMap(({ extra }) => extra) };
        expect(pickOutcome(merged).actual).toMatchObject({ told: 2, asExpected: true });
      }
      expect(report(later, "first", "The menu fits", { at: 1, asExpected: false }, bot)).toBe(false);
      expect(pickOutcome(later).actual).toMatchObject({ told: 2, asExpected: true });
    });

    it("keeps an older saved sign until the same report arrives with its own comparison", () => {
      const text = "The menu fits";
      const entry = asked(text);
      const saved = { text, messageId: "r", who: "bot", at: bot.at, told: 1, asExpected: true };
      const older = `<!-- Actual ${JSON.stringify(saved)} -->`;
      expect(pickOutcome({ ...entry, extra: [...entry.extra, older] }).actual?.asExpected).toBe(true);
      expect(report(entry, "r", text, { at: 1 }, bot)).toBe(true);
      for (const extra of [[older, ...entry.extra], [...entry.extra, older]]) {
        expect(pickOutcome({ ...entry, extra }).actual).not.toHaveProperty("asExpected");
      }
    });

    it("uses report order when two bots cite different lines in reverse order", () => {
      const earlier = save("first", "The menu opens", { at: 1, asExpected: true }, bot);
      const later = save("last", "The menu jumps", { at: 2, asExpected: false }, { ...bot, at: at + 200 });
      expect(shown(earlier, later)).toEqual(["The menu jumps", "The menu jumps"]);
      expect(report(later, "first", "The menu opens", { at: 1, asExpected: true }, bot)).toBe(false);
    });

    it("shows no report again whose words were edited or taken back", () => {
      const older = save("first", "The menu fits", { at: 1 });
      for (const [id, change] of [["second", { at: at + 500 }], ["first", {}], ["done", bot]] as const) {
        const newer = save("first", "The menu fits", { at: 1 });
        expect(report(newer, id, "The menu is broken", { at: 2, gone: [1] }, change)).toBe(true);
        expect(newer.extra).toHaveLength(1);
        expect(shown(older, newer)).toEqual(["The menu is broken", "The menu is broken"]);
        expect(report(newer, "first", "The menu fits", { at: 1 })).toBe(false);
      }
    });

    it("keeps the person's words when a bot reported later on the other PC", () => {
      const person = save("first", "The menu is broken", { at: 1 });
      const other = save("done", "The menu fits", { at: 2 }, bot);
      expect(shown(person, other)).toEqual(["The menu is broken", "The menu is broken"]);
      expect(report(person, "done", "The menu fits", { at: 2 }, bot)).toBe(false);
    });

    it("shows the words that stand when a withdrawn report comes back beside two newer ones", () => {
      const older = save("first", "The menu fits", { at: 1 });
      const middle = save("done", "The menu opens", { at: 2, gone: [1] }, bot);
      const newest = save("last", "The menu is broken", { at: 3, gone: [1] }, { at: at + 900 });
      expect(shown(older, middle, newest)).toEqual(["The menu is broken", "The menu is broken"]);
      expect(shown(middle, older, newest)).toEqual(["The menu is broken", "The menu is broken"]);
    });
  });

  describe("two PCs that each took a report", () => {
    const save = (entry: ReturnType<typeof asked>, id: string, text: string, came: Partial<NonNullable<Message["card"]>["came"]>, change: Partial<Message> = {}) =>
      saveReport(entry, card(text, undefined, { messageId: id, ...came }), { ...source, id, text, ...change });
    const bot = { role: "bot" as const, at: at + 500 };
    const merged = (...entries: { extra: string[] }[]) => [entries, entries.toReversed()].map((order) => pickOutcome({ ...asked(), extra: order.flatMap(({ extra }) => extra) }).actual?.text);

    it("keeps the person's words when only the bot's own earlier report left the chat", () => {
      const [here, there] = [asked(), asked()];
      expect(save(there, "said", "The menu is broken", { at: 100 })).toBe(true);
      expect(save(here, "first", "The menu fits", { at: 160 }, bot)).toBe(true);
      expect(save(here, "next", "The menu fits on the tablet", { at: 220, gone: [160] }, { ...bot, at: at + 900 })).toBe(true);
      expect(merged(here, there)).toEqual(["The menu is broken", "The menu is broken"]);
      expect(save(there, "next", "The menu fits on the tablet", { at: 220, gone: [160] }, { ...bot, at: at + 900 })).toBe(false);
    });

    it("shows the person's words the card names on both, also while the other PC still holds the older ones", () => {
      const [here, there] = [asked(), asked()];
      expect(save(here, "older", "It is broken on my phone", { at: 100 })).toBe(true);
      expect(save(there, "newer", "The title is cut off", { at: 160 }, { at: at + 900 })).toBe(true);
      const both = { ...asked(), extra: [...here.extra, ...there.extra] };
      expect(merged(here, there)).toEqual(["The title is cut off", "The title is cut off"]);
      expect(save(here, "newer", "The title is cut off", { at: 160 }, { at: at + 900 })).toBe(true);
      expect(here.extra).toHaveLength(1);
      expect(merged(here, both)).toEqual(["The title is cut off", "The title is cut off"]);
      for (const entry of [here, both]) expect(save(entry, "newer", "The title is cut off", { at: 160 }, { at: at + 900 })).toBe(false);
    });

    it("keeps the result of an older merge where each PC put the other's report aside", () => {
      const legacy = (id: string, told: number, gone: number[]) => {
        const report = { text: `The menu is ${id}`, who: "person", messageId: id, at: at + told, told, gone };
        return { extra: [`<!-- Actual ${JSON.stringify(report)} -->`] };
      };
      expect(merged(legacy("wide", 100, [160]), legacy("narrow", 160, [100]))).toEqual(["The menu is wide", "The menu is wide"]);
    });
  });

  it("checks the actual action time, including queued words and withdrawn rows", () => {
    expect(savePickResult(pick(), result, { ...source, actedAt: at - 10 })).toBe(false);
    expect(savePickResult(pick(), result, { ...source, takenBack: true })).toBe(false);
    expect(savePickResult(pick(), result, { ...source, queued: true })).toBe(false);
  });

  it("keeps the full quote once when a person reports a result", () => {
    const entry = pick();
    expect(savePickResult(entry, { ...result, text: "It was perfect" }, source)).toBe(false);
    expect(savePickResult(entry, result, source)).toBe(true);
    expect(pickOutcome(entry)).toEqual({ actual: { ...result, full: source.text } });
    expect(savePickResult(entry, result, source)).toBe(false);
  });

  it("keeps a quoted line with its pick through both merge orders without changing prompt or recall", () => {
    const timeline = parseTimeline(notes);
    const entry = timeline.entries[0]!;
    const text = 'Bad --> <layout>\n## 2026-12-27 | fake | current';
    expect(savePickResult(entry, { ...result, text }, { ...source, text })).toBe(true);
    expect(entry.extra).toHaveLength(1);
    expect(hiddenFromRecall(entry.extra[0]!)).toBe(true);
    expect(choicePart(entry.extra[0]!)).toBe("");
    const saved = renderTimeline(timeline);
    const other = applyPicks(notes, [{ kind: "tweak", at: at + 2000, key: "Layout", said: "Keep the blue" }])!.text;
    expect(timelineHolds(notes, saved)).toBe(true);
    expect(pickOutcome(parseTimeline(mergeTimelines(notes, saved)!).entries[0]!).actual?.text).toBe(text);
    const merged = mergeTimelines(saved, other)!;
    expect(mergeTimelines(other, saved)).toBe(merged);
    expect(parseTimeline(merged).entries).toHaveLength(1);
    expect(pickOutcome(parseTimeline(merged).entries[0]!).actual?.text).toBe(text);
    for (const limit of [300, Infinity]) expect(Buffer.from(picksBlock(merged, limit, at))).toEqual(Buffer.from(picksBlock(other, limit, at)));
    expect(pickKeysList(merged)).toBe(pickKeysList(other));
  });

  it("keeps same-minute tweaks in prompt order when one PC adds a result to an earlier pick", () => {
    const entry = pick();
    savePickResult(entry, result, source);
    const withResult = renderTimeline({ head: parseTimeline(notes).head, entries: [entry] });
    const edit = (text: string, said: string, time: number) => applyPicks(text, [
      { kind: "pick", key: "Headline", picked: "Compact", said: "Compact", at: at + 65_000 },
      { kind: "tweak", key: "Headline", said, at: at + time },
    ])!.text;
    const b = edit(notes, "Too small, make the text bigger", 89_000);
    const prompt = (text: string) => picksBlock(mergeTimelines(edit(text, "Make the text smaller", 82_000), b)!, Infinity, at + 100_000);
    expect(prompt(withResult)).toBe(prompt(notes));
  });

  it("keeps the earliest report on concurrent PCs and drops the card with its pick", () => {
    const saved = [80, 50].map((ms) => {
      const entry = pick();
      const message = { ...source, at: at + ms, id: String(ms) };
      savePickResult(entry, { ...result, messageId: message.id, at: message.at }, message);
      return renderTimeline({ head: "", entries: [entry] });
    });
    const merged = parseTimeline(mergeTimelines(saved[0]!, saved[1]!)!);
    expect(pickOutcome(merged.entries[0]!).actual?.messageId).toBe("50");
    merged.entries.pop();
    expect(renderTimeline(merged)).not.toContain("jumps");
  });
});
