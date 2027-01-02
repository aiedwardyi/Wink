// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, localeTag } from "@/lib/i18n";
import * as chat from "@/state/store";
import { hostActivity, joinedActivity } from "@/lib/activity-pages";
import type { GroupJobsInput, JobLine, JobPage } from "@/lib/group-jobs";
import type { GroupPlan } from "../../shared/group-steps";
import { GroupActivity } from "./GroupActivity";

const bot = { id: "nova", kind: "bot", name: "Nova" } as const;
const now = Date.now();
const answer = (id: string, at = now, text = "Ready"): JobLine => ({ id, author: bot, at, text });
const targets = () => [...document.querySelectorAll<HTMLElement>("[data-activity-row]")].map(row => row.dataset.target);
const more = () => document.querySelector<HTMLButtonElement>("[data-activity-list] > button");
let root: Root;

async function show(page: JobPage & Partial<GroupJobsInput>, locale: "en" | "ko" = "en") {
  localStorage.setItem("omb-locale", locale);
  const input: GroupJobsInput = { ...page, bots: [bot], people: [], working: [], me: { id: "host", host: true }, host: "" };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (current: typeof page) => act(async () => root.render(createElement(I18nProvider, null, createElement(GroupActivity, {
    source: { read: () => ({ ...input, ...current }), onJump: vi.fn() }, maximized: false, onClose: vi.fn(),
  }))));
  await render(page);
  return render;
}

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

it.each(["en", "ko"] as const)("uses the chat time in %s", async locale => {
  const at = new Date().setHours(15, 30, 0, 0);
  await show({ lines: [answer("one", at)] }, locale);
  expect(document.querySelector("[data-target=one]")?.textContent).toContain(chat.formatTime(at, localeTag(locale)));
});

it("keeps inline words and skips whole code blocks", async () => {
  await show({ lines: [answer("one", now, "```txt\nprivate\n```\n@Mina `backup-1214` isn't here.")] });
  const row = document.querySelector("[data-target=one]")!;
  expect(row.textContent).toContain("backup-1214 isn't here.");
  expect(row.textContent).not.toMatch(/private|`|@/);
});

it("sorts all pages by post time with each day together", async () => {
  const today = new Date().setHours(12, 0, 0, 0);
  const yesterday = today - 86_400_000;
  await show({
    lines: [answer("early", today - 1), answer("old", yesterday), answer("late", today)],
    older: async () => ({ lines: [answer("newest", today + 1), answer("yesterday", yesterday - 1)] }),
  });
  await act(async () => more()!.click());
  expect(targets()).toEqual(["newest", "late", "early", "old", "yesterday"]);
  expect([...document.querySelectorAll("h3")].map(h => h.textContent)).toEqual(["Today", "Yesterday"]);
});

function viewport() {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-activity-list") ? 180 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-activity-list") ? 40 + targets().length * 60 : 0;
  });
}

it("fills a short list through empty pages one at a time, stopping when it can scroll", async () => {
  viewport();
  const end = vi.fn(async () => ({ lines: [answer("last")] }));
  const third = vi.fn(async () => ({ lines: [answer("third", now - 2)], older: end }));
  const second = vi.fn(async () => ({ lines: [answer("second", now - 1)], older: third }));
  const gap = vi.fn(async () => ({ lines: [], older: second }));
  await show({ lines: [answer("first")], older: gap });
  expect(targets()).toEqual(["first", "second", "third"]);
  for (const load of [gap, second, third]) expect(load).toHaveBeenCalledOnce();
  expect(end).not.toHaveBeenCalled();
});

it("stops filling at a failed page until the reader asks again", async () => {
  viewport();
  const older = vi.fn(async () => ({ lines: [answer("first")] })).mockRejectedValueOnce(new Error("offline"));
  await show({ lines: [], older });
  expect(more()?.textContent).toContain("Try again");
  expect(older).toHaveBeenCalledOnce();
  await act(async () => more()!.click());
  expect(targets()).toEqual(["first"]);
  expect(more()).toBeNull();
});

it("keeps filling a fresh page even if a load from before the gap fails late", async () => {
  viewport();
  let fail!: () => void;
  const render = await show({ ids: ["old"], lines: [answer("old")], older: () => new Promise((_, reject) => { fail = reject; }) });
  await render({ ids: ["new"], lines: [answer("new")], older: async () => ({ lines: [answer("middle", now - 1)] }) });
  await act(async () => fail());
  expect(targets()).toEqual(["new", "middle"]);
  expect(more()).toBeNull();
});

it("leaves unchanged replies alone when the room reads its next chat page", async () => {
  const times = vi.spyOn(chat, "formatTime");
  const page = () => ({ ids: ["a", "b"], lines: [answer("a", now - 1), answer("b")] });
  const render = await show(page());
  expect(times).toHaveBeenCalledTimes(2);
  times.mockClear();
  await render(page());
  expect(times).not.toHaveBeenCalled();
  await render({ ids: ["a", "b"], lines: [answer("a", now - 1), answer("b", now, "Updated")] });
  expect(document.querySelector("[data-target=b]")?.textContent).toContain("Updated");
});

it("leaves previews outside the displayed answers unread", async () => {
  const read = vi.fn(() => "An older reply");
  const first = { ...answer("first", now - 61), get text() { return read(); } };
  await show({ lines: [first, ...Array.from({ length: 60 }, (_, i) => answer(String(i), now - 60 + i))] });
  expect(targets()).toHaveLength(60);
  expect(read).not.toHaveBeenCalled();
  await act(async () => more()!.click());
  expect(document.querySelector("[data-target=first]")?.textContent).toContain("An older reply");
});

const asked = (id: string, ago: number): chat.Message => ({ id, role: "user", kind: "text", at: now - ago, text: "@Nova go on" });
const from = { botId: bot.id, name: bot.name, color: "purple" } as const;
const posted = (id: string, ago: number, image: string, extra: Partial<chat.Message> = {}): chat.Message =>
  ({ id, role: "bot", kind: "screen", at: now - ago, from, image, shown: true, ...extra });
const said = (id: string, ago: number, ask: string, text: string, extra: Partial<chat.Message> = {}): chat.Message =>
  ({ id, role: "bot", kind: "text", at: now - ago, from, text, turnLineId: ask, turnEnd: true, ...extra });
const history = (messages: chat.Message[]) => hostActivity("thread", messages, "");
const row = (target: string) => document.querySelector<HTMLElement>(`[data-target=${target}]`)!;
const pictures = (target: string) => [...row(target).querySelectorAll(".activity-shot img")].map(img => img.getAttribute("src"));

/** happy-dom lays nothing out: a test says which rows the reader sees. A page that still moves reports a row twice at once. */
function screen() {
  const watched = new Map<Element, () => void>();
  vi.stubGlobal("IntersectionObserver", class {
    see: (entries: Array<{ isIntersecting: boolean }>) => void;
    constructor(see: (entries: Array<{ isIntersecting: boolean }>) => void) { this.see = see; }
    observe(node: Element) { watched.set(node, () => this.see([{ isIntersecting: false }, { isIntersecting: true }])); }
    disconnect() {}
  });
  return (...ids: string[]) => act(async () => { for (const [node, see] of watched) if (!ids.length || ids.some(id => row(id).contains(node))) see(); });
}

it.each([
  ["on this PC", history([asked("ask", 3), posted("picture", 2, "cut.png"), said("answer", 1, "ask", "The cut is ready.")]), "/api/attachments/cut.png"],
  ["on another PC", joinedActivity("/api/joined/rooms/r", [
    { seq: 1, id: "ask", at: now - 3, author: { kind: "host", id: "host", name: "" }, text: "@Nova go on" },
    { seq: 2, id: "picture", at: now - 2, author: bot, text: "", turnRootId: "ask", files: [{ id: "f", name: "cut.png", type: "image/png", bytes: 1 }] },
    { seq: 3, id: "answer", at: now - 1, author: bot, text: "The cut is ready.", turnRootId: "ask" },
  ]), "/api/joined/rooms/r/files/f/preview"],
])("shows an answer and the picture posted on the way to it as one row in a group %s", async (_where, page, src) => {
  const look = screen();
  await show(page);
  await look();
  expect(targets()).toEqual(["answer"]);
  expect(pictures("answer")).toEqual([src]);
  expect(row("answer").querySelector(".activity-who")?.textContent).toBe("The cut is ready.");
});

it.each([
  ["on this PC", (ended: boolean) => history([
    asked("ask", 4), posted("a", 3, "a.png", { text: "Version A", turnLineId: "ask" }), posted("b", 2, "b.png", { text: "Version B", turnLineId: "ask" }),
    ...(ended ? [said("answer", 1, "ask", "Both are here.")] : []),
  ]), ["/api/attachments/a.png", "/api/attachments/b.png"]],
  ["on another PC", (ended: boolean) => joinedActivity("/api/joined/rooms/r", [
    { seq: 1, id: "ask", at: now - 4, author: { kind: "host", id: "host", name: "" }, text: "@Nova two versions" },
    ...["a", "b"].map((id, i) => ({ seq: 2 + i, id, at: now - 3 + i, author: bot, text: `Version ${id.toUpperCase()}`, turnRootId: "ask", files: [{ id, name: `${id}.png`, type: "image/png", bytes: 1 }] })),
    ...(ended ? [{ seq: 4, id: "answer", at: now - 1, author: bot, text: "Both are here.", turnRootId: "ask" }] : []),
  ]), ["/api/joined/rooms/r/files/a/preview", "/api/joined/rooms/r/files/b/preview"]],
])("keeps each picture with its own caption until a text answer brings them together in a group %s", async (_where, page, [a, b]) => {
  const look = screen();
  const render = await show(page(false));
  await look();
  expect(targets()).toEqual(["b", "a"]);
  expect(["a", "b"].map(id => [row(id).querySelector(".activity-who")?.textContent, ...pictures(id)])).toEqual([["Version A", a], ["Version B", b]]);
  await render(page(true));
  await look();
  expect(targets()).toEqual(["answer"]);
  expect(pictures("answer")).toEqual([a, b]);
});

it("leaves a picture from another turn or another bot in its own row", async () => {
  const pixel = { from: { ...from, botId: "pixel", name: "Pixel" } };
  await show({ ...history([posted("early", 5, "a.png"), asked("ask", 4), posted("other", 3, "b.png", pixel), said("answer", 2, "ask", "Ready."), posted("late", 1, "c.png")]), bots: crew });
  expect(targets()).toEqual(["late", "answer", "other", "early"]);
  expect(document.body.textContent).not.toContain("Picture");
});

it("shows the first three of several pictures and how many more", async () => {
  const look = screen();
  await show(history([asked("ask", 9), ...["a", "b", "c", "d", "e"].map((name, i) => posted(name, 8 - i, `${name}.png`)), said("answer", 1, "ask", "All five are here.")]));
  await look();
  expect(pictures("answer")).toEqual(["a", "b", "c"].map(name => `/api/attachments/${name}.png`));
  expect(row("answer").querySelector(".activity-shots")?.textContent).toBe("+2");
});

it("loads the pictures of a row only once it is on screen", async () => {
  const look = screen();
  await show(history([posted("old", 2, "old.png"), posted("new", 1, "new.png")]));
  expect(document.querySelectorAll(".activity-shot").length).toBe(2);
  expect(document.querySelectorAll(".activity-shot img").length).toBe(0);
  await look("new");
  expect([pictures("new"), pictures("old")]).toEqual([["/api/attachments/new.png"], []]);
});

it("shows a picture's icon in place of one that does not load", async () => {
  const look = screen();
  await show(history([posted("lost", 1, "lost.png")]));
  await look();
  expect(row("lost").querySelector(".activity-shot svg")).toBeNull();
  await act(async () => { row("lost").querySelector(".activity-shot img")!.dispatchEvent(new Event("error")); });
  expect(row("lost").querySelector(".activity-shot svg")).toBeTruthy();
  expect(row("lost").textContent).not.toContain("Picture");
});

it("shows a clip with a play mark, a file by its name and a caption as words", async () => {
  await show(history([
    asked("ask", 6), said("clip", 5, "ask", "The opening runs nine seconds: [opening.mp4](C:/w/opening.mp4)"),
    said("file", 4, "ask", "[script.docx](C:/w/script.docx)\n\nForty-five seconds long."), said("files", 4, "ask", ["a", "b", "c", "d"].map(name => `[${name}.csv](C:/w/${name}.csv)`).join("\n")), posted("captioned", 3, "card.png", { text: "A warmer title card" }),
  ]));
  expect(row("clip").querySelector(".activity-shot .lucide-play")).toBeTruthy();
  expect(row("clip").textContent).not.toContain("opening.mp4");
  expect(row("file").querySelector(".activity-who")?.textContent).toBe("Forty-five seconds long.");
  expect(row("file").querySelector(".activity-shots")?.textContent).toBe("script.docx");
  expect(row("files").querySelector(".activity-shots")?.textContent).toBe("a.csvb.csvc.csv+1");
  expect(row("captioned").querySelector(".activity-who")?.textContent).toBe("A warmer title card");
});

it.each([
  ["## Script\n\nIt is ready:\n\n[script.docx](C:/w/script.docx)\n\n- **45 seconds**\n- one voice", "Script. It is ready. 45 seconds, one voice"],
  ["[cut.png](C:/w/cut.png)\n\nFour frames, the oven *second*.", "Four frames, the oven second."],
  ["![cut](/api/attachments/cut.png)\nThe cut", "The cut"],
  ["The cut is in [cut.mp4](C:/w/cut.mp4), ready to watch.", "The cut is in cut.mp4, ready to watch."],
  ["Three prices changed:\n\n| Old | New |\n|---|---|\n| 4.20 | 4.50 |\n\nThe list is in `prices.csv`.", "Three prices changed. The list is in prices.csv."],
  ["> - [x] Check the sound\n> - [ ] Check the light\n\n---\n\nBoth by noon", "Check the sound. Check the light. Both by noon"],
  ["Keep my_file_name and 2 * 3 * 4, but __this__ and _that_ go plain.", "Keep my_file_name and 2 * 3 * 4, but this and that go plain."],
  ["## 결과\n\n영상이 **완성**됐어요:\n[영상.mp4](C:/w/영상.mp4)", "결과. 영상이 완성됐어요."],
])("reads %j as a sentence", async (text, words) => {
  await show(history([said("answer", 1, "ask", text)]));
  expect(row("answer").querySelector(".activity-who")?.textContent).toBe(words);
});

it("keeps the name of a file that only the other PC has", async () => {
  await show(joinedActivity("/api/joined/rooms/r", [{ seq: 1, id: "answer", at: now, author: bot, text: "Here it is:\n[report.pdf](C:/w/report.pdf)" }]));
  expect(row("answer").querySelector(".activity-who")?.textContent).toBe("Here it is: report.pdf");
});

it("says with the Plan's colors and circles what kind of row it is", async () => {
  await show({
    ...history([asked("ask", 9), said("done", 8, "ask", "Ready."), posted("post", 7, "a.png"), said("failed", 6, "ask", "No.", { askEnd: "failed" }), said("stopped", 5, "ask", "No.", { askEnd: "cancelled" }), asked("next", 4), said("ask-back", 3, "next", "Piano or guitar?")]),
    needs: new Set([bot.id]), working: [],
  });
  const kinds = [...document.querySelectorAll<HTMLElement>("[data-activity-row]")].map(item => [item.dataset.activityRow, item.querySelector<HTMLElement>(".activity-did")?.dataset.state, item.querySelector<HTMLElement>(".plan-dot")?.dataset.state]);
  expect(kinds).toEqual([["ask-back", "ask", "ask"], ["stopped", "cancelled", undefined], ["failed", "failed", undefined], ["post", "post", undefined], ["done", "done", "done"]]);
  expect(document.querySelectorAll(".activity-row .activity-title, .activity-row .activity-time").length).toBe(10);
});

it("shows the rows of a day without the Plan's line", async () => {
  const noon = new Date().setHours(12, 0, 0, 0);
  await show({ lines: [answer("a", noon - 86_400_000), answer("b", noon - 2), answer("c", noon - 1), answer("d", noon)] });
  expect(document.querySelectorAll(".activity-log li").length).toBe(4);
  expect(document.querySelector(".plan-line")).toBeNull();
});

it("leaves a row with pictures alone when its page is read again", async () => {
  const times = vi.spyOn(chat, "formatTime");
  const page = (image: string) => history([asked("ask", 3), posted("picture", 2, image), said("answer", 1, "ask", "Ready.")]);
  const render = await show(page("a.png"));
  times.mockClear();
  await render(page("a.png"));
  expect(times).not.toHaveBeenCalled();
  await render(page("b.png"));
  expect(times).toHaveBeenCalled();
});

it("keeps the reader's place when a new answer arrives above", async () => {
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "LI" ? [...document.querySelectorAll<HTMLElement>("li")].indexOf(this) * 60 : 0;
  });
  const lines = [answer("a", now - 3), answer("b", now - 2), answer("c", now - 1)];
  const render = await show({ ids: ["a", "b", "c"], lines });
  const list = document.querySelector<HTMLElement>("[data-activity-list]")!;
  list.scrollTop = 50;
  await act(async () => { list.dispatchEvent(new Event("scroll")); });
  await render({ ids: ["a", "b", "c", "d"], lines: [...lines, answer("d", now)] });
  expect(list.scrollTop).toBe(110);
});

it("keeps Now and daily replies when no bot saved steps", async () => {
  const page = { working: [{ id: bot.id, askId: "ask" }], lines: [answer("reply")], plans: [] };
  await show(page);
  expect([...document.querySelectorAll("h3")].map(h => h.textContent)).toEqual(["Now", "Today"]);
  expect(targets()).toEqual(["ask", "reply"]);
  expect(document.querySelector(".mm-steps")).toBeNull();
});

it.each([
  ["en", true], ["en", false], ["ko", true], ["ko", false],
] as const)("switches between Plan and History in %s with shared steps: %s", async (locale, shared) => {
  const step = "Review the cut";
  const plans = shared ? [{ botId: bot.id, updatedAt: now, plan: [{ step, status: "pending" as const }] }] : undefined;
  const page = { lines: [answer("reply")], plans };
  await show(page, locale);
  const choices = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  expect(choices.map(button => button.textContent)).toEqual(locale === "en" ? ["Plan", "History"] : ["계획", "기록"]);

  const empty = locale === "en" ? "No shared plan yet." : "아직 공유된 계획이 없어요.";
  for (const [index, plan] of [shared, !shared, shared].entries()) {
    const button = choices[plan ? 0 : 1];
    if (index) await act(async () => button.click());
    expect(button.getAttribute("aria-checked")).toBe("true");
    if (plan) expect(document.body.textContent).toContain(shared ? step : empty);
    else expect(targets()).toEqual(["reply"]);
  }
});

it.each([
  ["en", "Reading a file", "No shared plan yet.", "Needs you"], ["ko", "파일을 읽는 중", "아직 공유된 계획이 없어요.", "확인 필요"],
] as const)("shows work with no saved steps as a card and counts nothing in %s", async (locale, label, empty, needsYou) => {
  const page = { name: "Film", lines: [{ id: "ask", at: 1, author: { kind: "host", id: "host", name: "" }, text: "@Nova Cut the film. Keep the voice." } as const], working: [{ id: bot.id, askId: "ask", since: now, label }] };
  const render = await show(page, locale);
  expect(targets()).toEqual(["ask"]);
  expect(document.querySelector(".activity-log")).toBeTruthy();
  await act(async () => document.querySelector<HTMLButtonElement>('[role="radio"]')!.click());
  expect(circles()).toEqual(["live:nova run"]);
  const card = document.querySelector<HTMLElement>("button.activity-card")!;
  expect(card.dataset.target).toBe("ask");
  expect(card.querySelector("strong")?.textContent).toContain("Cut the film.");
  expect(card.querySelector(".activity-words")?.textContent).toBe(label);
  expect(document.querySelector("h2")?.textContent).toBe("Film");
  expect(count()).toBeUndefined();
  await render({ ...page, working: [], queued: [bot.id] });
  expect(circles()).toEqual(["live:nova queued"]);
  expect(count()).toBeUndefined();
  await render({ ...page, needs: new Set([bot.id]), questions: [{ id: "q", botId: bot.id, at: now, card: { title: "Piano or guitar?" } }] });
  expect(circles()).toEqual(["live:nova ask"]);
  expect(count()).toBe(needsYou);
  await render({ ...page, working: [], lines: [...page.lines, answer("reply")] });
  expect(document.querySelector(".activity-empty")?.textContent).toBe(empty);
  expect(circles()).toEqual([]);
});

it.each(["en", "ko"] as const)("renders a single-line task with full hover text and no guessed button in %s", async locale => {
  const step = "Make the cut. Review the sound.";
  const page = { name: "Room", lines: [], plans: [{ botId: bot.id, updatedAt: 1, plan: [{ step, status: "pending" as const }] }] };
  await show(page, locale);
  const row = document.querySelector<HTMLElement>("[data-activity-row]")!;
  expect(row.title).toBe(step);
  expect(row.querySelector("strong")?.textContent).toBe("Make the cut.");
  // a phone has no hover, so a long task takes a second line before it is cut
  expect(row.querySelector("strong")?.className).toContain("line-clamp-2");
  expect(row.tagName).toBe("DIV");
  expect(row.textContent).toContain(locale === "en" ? "Next" : "다음 작업");
  expect(document.querySelectorAll(".plan-dot").length).toBe(1);
});

const crew = [bot, { id: "pixel", name: "Pixel" }, { id: "scout", name: "Scout" }];

/** A plan of `total` steps: the first `done` ended, then each bot in `busy` works on one. */
function steps(total: number, done: number, busy: string[] = [], extra: Partial<GroupJobsInput> = {}) {
  const plans = crew.map(({ id }, i): GroupPlan => ({ botId: id, goal: i ? undefined : "Film", goalAt: i ? undefined : 1, updatedAt: now + i, plan: [] }));
  for (let i = 0; i < total; i++) {
    const owner = Math.max(0, crew.findIndex(({ id }) => id === busy[i - done]));
    const status = i < done ? "done" : i < done + busy.length ? "active" : "pending";
    plans[owner]!.plan.push({ step: `Step ${i + 1}`, status, doneAt: i < done ? now - (done - i) * 60_000 : undefined });
  }
  return { lines: [], bots: crew, plans, working: busy.map(id => ({ id, since: now, label: "Reading a file" })), ...extra };
}
const circles = () => [...document.querySelectorAll<HTMLElement>("[data-plan-row]")]
  .map(row => `${row.dataset.planRow || "pile"} ${row.querySelector<HTMLElement>(".plan-dot")!.dataset.state}`);
const checks = () => document.querySelectorAll(".plan-dot[data-fresh]").length;
const pile = () => document.querySelector<HTMLButtonElement>("[data-plan-row=''] button");
const count = () => document.querySelector(".activity-pill")?.textContent;

// happy-dom starts a move but never ends it: end each at once, so what it leaves behind shows
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => {
    const move = new Animation();
    queueMicrotask(() => move.dispatchEvent(new Event("finish")));
    return move;
  });
});

/** happy-dom runs no transitions: a check keeps drawing until the test ends it. */
function drawing() {
  const ends: Array<() => void> = [];
  vi.spyOn(Element.prototype, "getAnimations").mockImplementation(() => [Object.assign(new Animation(), { transitionProperty: "opacity", finished: new Promise<void>(end => ends.push(end)) })]);
  return () => act(async () => ends.splice(0).forEach(end => end()));
}
afterEach(() => { vi.unstubAllGlobals(); });

it.each([[1, 0], [3, 1], [5, 2], [17, 10], [20, 10]])("gives each of %i steps its own circle and folds the %i finished ones", async (total, done) => {
  await show(steps(total, done, ["nova"]));
  const rest = Array.from({ length: total - done }, (_, i) => `step ${done + i + 1} ${i ? "todo" : "run"}`);
  expect(circles()).toEqual([...done ? ["pile done"] : [], ...rest]);
  expect(count()).toBe(`Step ${done + 1}/${total}`);
  expect(pile()?.textContent).toBe(done ? `${done} done` : undefined);
  await act(async () => pile()?.click());
  expect(document.querySelectorAll("[data-plan-row]:not([data-plan-row=''])").length).toBe(total);
});

it("opens the finished steps from the keyboard, oldest first", async () => {
  await show(steps(5, 3, [], { lines: [{ id: "ask", at: 1, author: { kind: "host", id: "host", name: "" } }], plans: [{ botId: "nova", updatedAt: now, plan: [
    { step: "One", status: "done", doneAt: 1, lineId: "ask" }, { step: "Two", status: "done", doneAt: 2 }, { step: "Three", status: "pending" },
  ] }] }));
  expect(pile()!.getAttribute("aria-expanded")).toBe("false");
  await act(async () => pile()!.click());
  expect(pile()!.getAttribute("aria-expanded")).toBe("true");
  expect(circles()).toEqual(["pile done", "one done", "two done", "three todo"]);
  const [pileCircle, stepCircle] = [...document.querySelectorAll(".plan-dot")].map(circle => circle.innerHTML);
  expect(pileCircle).toBe(stepCircle);
  pile()!.focus();
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
  expect(document.activeElement!.getAttribute("data-target")).toBe("ask");
  await act(async () => pile()!.click());
  expect(circles()).toEqual(["pile done", "three todo"]);
});

it.each([
  ["two bots at once", steps(5, 1, ["nova", "pixel"]), ["pile done", "step 2 run", "step 3 run", "step 4 todo", "step 5 todo"], "Steps 2–3/5"],
  ["three bots at once", steps(4, 1, ["nova", "pixel", "scout"]), ["pile done", "step 2 run", "step 3 run", "step 4 run"], "Steps 2–4/4"],
  ["nobody at work", steps(3, 1), ["pile done", "step 2 todo", "step 3 todo"], "1 of 3 done"],
  ["a stopped step", steps(3, 1, ["nova"], { working: [] }), ["pile done", "step 2 begun", "step 3 todo"], "1 of 3 done"],
  ["an unreachable bot", steps(3, 1, ["nova"], { bots: [{ ...bot, owner: "p" }], people: [{ id: "p", name: "Kim" }], online: [] }), ["pile done", "step 2 queued", "step 3 todo"], "1 of 3 done"],
  ["all done", steps(5, 5), ["pile done", "step 5 done"], "All done"],
  ["the only step done", steps(1, 1), ["step 1 done"], "All done"],
] as const)("shows %s", async (_name, page, rows, pill) => {
  await show(page);
  expect(circles()).toEqual(rows);
  expect(count()).toBe(pill);
  expect(checks()).toBe(0);
});

it("glows on the step that waits for the reader and turns nothing", async () => {
  await show(steps(3, 1, ["nova"], { working: [], needs: new Set(["nova"]), questions: [{ id: "q", botId: "nova", at: now, card: { title: "Piano or guitar?" } }] }));
  expect(circles()).toEqual(["pile done", "step 2 ask", "step 3 todo"]);
  expect(count()).toBe("Needs you");
  expect(document.querySelector("[data-target=q]")?.className).toContain("needs-you-glow");
  expect(document.querySelector("[data-target=q]")?.textContent).toContain("Piano or guitar?");
  expect(document.querySelector(".plan-dot[data-state=run]")).toBeNull();
});

it("draws a check once, for a step that ends in view, before it joins the pile", async () => {
  const finish = drawing();
  const render = await show(steps(5, 1, ["nova"]));
  expect(checks()).toBe(0);
  await render(steps(5, 2, ["nova"]));
  expect(circles()).toEqual(["pile done", "step 2 done", "step 3 todo", "step 4 todo", "step 5 todo"]);
  expect([checks(), pile()!.textContent, count()]).toEqual([1, "1 done", "Step 2/5"]);
  await render(steps(5, 2, ["nova"], { working: [] }));
  expect(circles()[2]).toBe("step 3 todo");
  await render(steps(5, 2, ["nova"]));
  expect([checks(), pile()!.textContent]).toEqual([1, "1 done"]);
  await finish();
  expect(circles()).toEqual(["pile done", "step 3 run", "step 4 todo", "step 5 todo"]);
  expect([checks(), pile()!.textContent, count()]).toEqual([0, "2 done", "Step 3/5"]);
  await render(steps(5, 2, ["nova"]));
  expect(checks()).toBe(0);
  const [plan, history] = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  await act(async () => history!.click());
  await act(async () => plan!.click());
  expect([checks(), pile()!.textContent]).toEqual([0, "2 done"]);
});

it("keeps every row in place through many updates and rolls up once", async () => {
  const finish = drawing();
  const render = await show(steps(5, 0, ["nova"]));
  for (const done of [1, 2, 2, 3]) {
    await render(steps(5, done, ["nova"]));
    expect(circles().map(row => row.replace(/ \w+$/, ""))).toEqual(["step 1", "step 2", "step 3", "step 4", "step 5"]);
    expect(checks()).toBe(done);
  }
  await finish();
  expect(circles()).toEqual(["pile done", "step 4 run", "step 5 todo"]);
  expect(checks()).toBe(0);
});

it("leaves the last step out of the pile once its check is drawn", async () => {
  const finish = drawing();
  const render = await show(steps(3, 2, ["nova"]));
  await render(steps(3, 3));
  expect([checks(), count()]).toEqual([1, "Step 3/3"]);
  await finish();
  expect(circles()).toEqual(["pile done", "step 3 done"]);
  expect([checks(), pile()!.textContent, count()]).toEqual([0, "2 done", "All done"]);
});

it("rolls up at once for people who ask for less motion", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
  drawing();
  const render = await show(steps(3, 1, ["nova"]));
  await render(steps(3, 2, ["nova"]));
  expect(circles()).toEqual(["pile done", "step 3 run"]);
  expect(checks()).toBe(0);
});

it.each([
  ["en", "Join the four scenes of the bakery film into one cut of forty-five seconds. Keep the voice.", "Next", "Step 1/1", "All done"],
  ["ko", "빵집 영상 네 장면을 이어서 사십오 초짜리 한 편으로 만들어요. 목소리는 그대로 둬요.", "다음 작업", "1/1단계", "모두 완료"],
] as const)("says a step's name and state once in %s", async (locale, step, state, running, done) => {
  const ask = { id: "ask", at: 1, author: { kind: "host", id: "host", name: "" } } as const;
  const page = (status: GroupPlan["plan"][number]["status"], working: GroupJobsInput["working"] = []) => ({ lines: [ask], working, plans: [{ botId: bot.id, updatedAt: 1, plan: [{ step, status, lineId: "ask", doneAt: 5 }] }] });
  const render = await show(page("pending"), locale);
  const row = document.querySelector<HTMLElement>("button[data-activity-row]")!;
  expect(row.title).toBe(step);
  expect(row.getAttribute("aria-label")).toBe(`${step}, ${state}`);
  expect(row.getAttribute("aria-description")).toBe("Nova");
  expect(document.querySelector(".plan-dot")!.getAttribute("aria-hidden")).toBe("true");
  await render(page("active", [{ id: "nova", askId: "ask" }]));
  expect(count()).toBe(running);
  await render(page("done"));
  expect(count()).toBe(done);
});

const sheet = (file: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

it("writes Plan and History as small as the Members list beside them, only the goal one size up", () => {
  const sizes = (css: string) => [...css.matchAll(/([^{}]+)\{[^{}]*font-size:\s*([\d.]+)px/g)].map(([, name, px]) => ({ name: name!.trim(), px: Number(px) }));
  const members = Number(/\.show-people-scroll > ul \{[^}]*font-size: ([\d.]+)px/.exec(sheet("MemberCard.css"))![1]);
  const tabs = [...sizes(sheet("GroupActivity.css")), ...sizes(sheet("PaneTray.css")).filter(({ name }) => /activity/.test(name)), ...sizes(sheet("../guest/plan-view.css"))];
  expect(tabs.length).toBeGreaterThan(20);
  expect(tabs.filter(({ name, px }) => px > members + (/^\.(activity-head > h2|plan-head h3)$/.test(name) ? 1 : 0))).toEqual([]);
});

it("moves only transform, opacity and stroke offset", () => {
  const css = sheet("GroupActivity.css");
  const moved = [...css.matchAll(/transition:([^;}]+)/g)].flatMap(([, list]) => list!.split(/,(?![^(]*\))/).map(part => part.trim().split(/\s/)[0]));
  const frames = [...css.matchAll(/@keyframes [\w-]+ \{([\s\S]*?\})\s*\}/g)].flatMap(([, body]) => [...body!.matchAll(/([a-z-]+):/g)].map(([, name]) => name));
  expect(moved.length).toBeGreaterThan(5);
  expect(frames.length).toBeGreaterThan(2);
  for (const name of [...moved, ...frames]) expect(["transform", "opacity", "stroke-dashoffset", "none"]).toContain(name);
});
