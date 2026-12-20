// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider, localeTag } from "@/lib/i18n";
import * as chat from "@/state/store";
import type { GroupJobsInput, JobLine, JobPage } from "@/lib/group-jobs";
import { GroupActivity } from "./GroupActivity";

const bot = { id: "nova", kind: "bot", name: "Nova" } as const;
const now = Date.now();
const answer = (id: string, at = now, text = "Ready"): JobLine => ({ id, author: bot, at, text });
const targets = () => [...document.querySelectorAll<HTMLElement>("[data-activity-row]")].map(row => row.dataset.target);
const more = () => document.querySelector<HTMLButtonElement>("[data-activity-list] > button");
let root: Root;

async function show(page: JobPage, locale: "en" | "ko" = "en") {
  localStorage.setItem("omb-locale", locale);
  const input: GroupJobsInput = { ...page, bots: [bot], people: [], working: [], me: { id: "host", host: true }, host: "" };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (current: JobPage) => act(async () => root.render(createElement(I18nProvider, null, createElement(GroupActivity, {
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
  expect(document.querySelector("h3")?.textContent).toBe(locale === "en" ? "Next" : "다음 작업");
  expect(document.querySelector(".mm-steps")?.children.length).toBe(1);
});
