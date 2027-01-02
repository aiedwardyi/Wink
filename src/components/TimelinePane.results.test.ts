// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as i18n from "@/lib/i18n";
import { noteMemoryFrame } from "@/lib/memory-clean-events";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import * as time from "../../shared/timeline-time";

import { TimelinePane } from "./TimelinePane";

const local = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute);
const picks = [
  { id: "2026-12-16 14:15", at: local(16, 14, 15).getTime(), key: "Navigation layout", picked: "Top bar", over: ["Side rail"], overPictures: [], files: [], tweaks: [] },
  { id: "2026-12-17 10:15", at: local(17, 10, 15).getTime(), key: "Mobile menu", picked: "Slide drawer", over: ["Full sheet"], overPictures: [], files: [], tweaks: [] },
];
const HERE = "c:\\work\\wink-app";
const results = [
  { ...picks[0], expect: "A faster way home", actual: { text: "I got lost", who: "person", at: local(16, 17, 42).getTime(), asExpected: false }, project: HERE },
  { ...picks[1], expect: "One tap opens the menu", actual: { text: "It opens", who: "check", at: local(17, 11, 25).getTime(), asExpected: true }, project: "other" },
  { ...picks[1], id: "pending", expect: "Fits on a phone", project: HERE },
  { ...picks[1], id: "no-guess", actual: { text: "It's live", who: "bot", at: local(17, 12, 0).getTime() }, project: HERE },
  { ...picks[1], id: "empty" },
];
const urls: string[] = [];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const phone = (on: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: on && query === PHONE_QUERY, media: query, addEventListener() {}, removeEventListener() {} }));
const open = () => act(async () => {
  root.render(createElement(i18n.I18nProvider, null, createElement(TimelinePane, { botId: "bot-1", threadId: "t1", project: HERE, profileName: "Edward Park", maximized: false, closing: false })));
});
const all = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];
const text = (selector: string) => all(selector).map((each) => each.textContent?.replace(/\s+/g, " ").trim());
const card = (id: string) => all("[data-timeline-pick]").find((each) => each.dataset.timelinePick === id)?.querySelector(".timeline-result");
const search = (value: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>(".timeline-search input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const click = (el: HTMLElement) => act(async () => { el.click(); });

beforeEach(() => {
  urls.length = 0;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    urls.push(`${init?.method ?? "GET"} ${String(url)}`);
    if (String(url).includes("/memory/topics/decisions.md")) return Response.json({ entries: results });
    return new Response("{}", { status: 404 });
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  phone(false);
  localStorage.removeItem("omb-locale");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  root.unmount();
  host.remove();
  localStorage.removeItem("omb-locale");
  vi.unstubAllGlobals();
});

describe("Timeline results", () => {
  it("asks only for picks and reopens on what it drew last", async () => {
    const held: ((response: Response) => void)[] = [];
    vi.stubGlobal("fetch", (url: string) => { urls.push(url); return new Promise<Response>((done) => held.push(done)); });
    const at = () => act(async () => root.render(createElement(i18n.I18nProvider, null, createElement(TimelinePane, { botId: "bot-again", threadId: "t1", maximized: false, closing: false }))));
    await at();
    expect(urls).toHaveLength(1);
    await act(async () => { held[0](Response.json({ entries: results })); });
    const cards = all("[data-result]").length;
    expect(cards).toBeGreaterThan(0);
    act(() => root.unmount());
    root = createRoot(host);
    await at();
    expect(all("[data-result]")).toHaveLength(cards);
    expect(urls).toHaveLength(2);
    await act(async () => { held[1](new Response("{}", { status: 404 })); });
    expect(all("[data-result]")).toHaveLength(0);
  });

  it("draws no pick again for the same props or the same answer, and measures none when the pane widens", async () => {
    const at = (maximized: boolean) => act(async () => root.render(createElement(i18n.I18nProvider, null, createElement(TimelinePane, { botId: "bot-still", threadId: "t1", maximized, closing: false }))));
    await at(false);
    expect(host.querySelector("[data-won] .timeline-words")?.textContent).toBe("Top bar");
    const drawn = vi.spyOn(i18n, "useI18n");
    const picksDrawn = vi.spyOn(time, "pickStamp");
    const measured = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get");
    await at(false);
    expect(drawn).not.toHaveBeenCalled();
    await at(true);
    expect(drawn).toHaveBeenCalled();
    expect(measured).not.toHaveBeenCalled();
    expect(picksDrawn).not.toHaveBeenCalled();
    const asked = urls.length;
    await act(async () => noteMemoryFrame({ kind: "memory.changed", botId: "bot-still" }, { hydrated: true, bots: [{ id: "bot-still", threadId: "t1" }] }));
    expect(urls.length).toBe(asked + 1);
    expect(picksDrawn).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("marks the last visit's picks as being read, and says so when that read fails", async () => {
    const at = (project = HERE) => act(async () => root.render(createElement(i18n.I18nProvider, null, createElement(TimelinePane, { botId: "bot-fails", threadId: "t1", project, maximized: false, closing: false }))));
    const leave = () => { act(() => root.unmount()); root = createRoot(host); };
    const busy = () => host.querySelector(".timeline-pane")?.getAttribute("aria-busy");
    await at();
    expect(busy()).toBeNull();
    leave();
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", () => new Promise<Response>((done) => { answer = done; }));
    await at("d:\\other");
    expect(host.textContent).not.toContain("Top bar");
    leave();
    await at();
    expect(host.textContent).toContain("Top bar");
    expect(busy()).toBe("true");
    await act(async () => answer(new Response("{}", { status: 503 })));
    expect(host.textContent).not.toContain("Top bar");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Wink couldn't finish that. Try again.");
    expect(busy()).toBeNull();
  });

  it("drops an open Timeline's picks when they can't be read again", async () => {
    await act(async () => root.render(createElement(i18n.I18nProvider, null, createElement(TimelinePane, { botId: "bot-open", threadId: "t1", maximized: false, closing: false }))));
    expect(host.textContent).toContain("Top bar");
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
    await act(async () => noteMemoryFrame({ kind: "memory.changed", botId: "bot-open" }, { hydrated: true, bots: [{ id: "bot-open", threadId: "t1" }] }));
    expect(host.textContent).not.toContain("Top bar");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Wink couldn't finish that. Try again.");
    expect(host.querySelector(".timeline-pane")?.getAttribute("aria-busy")).toBeNull();
  });

  it("ties each result to its own pick and leaves an empty pick alone", async () => {
    await open();
    expect(urls).toEqual(["GET /api/bots/bot-1/memory/topics/decisions.md?newest"]);
    expect(text(".timeline-lane-head .timeline-lane-title")).toEqual(["Picks 5", "Expected vs actual 4"]);
    expect(all("[data-ink=result]")).toHaveLength(4);
    expect(card(picks[0]!.id)?.querySelector("q")?.textContent).toBe("I got lost");
    expect(card(picks[0]!.id)?.textContent).toContain("Edward · 17:42");
    expect(card(picks[0]!.id)?.textContent).toContain("Not as expected");
    expect(card(picks[1]!.id)?.textContent).toContain("a check · 11:25");
    expect(card(picks[1]!.id)?.textContent).toContain("As expected");
    expect(card("pending")?.textContent).toContain("Not known yet");
    expect(card("no-guess")?.textContent).toContain("No guess written");
    expect(card("no-guess")?.textContent).toContain("the bot · 12:00");
    expect(card("empty")).toBeNull();
    expect(host.textContent).not.toMatch(/Tries|0 issues|Edward Park/);
  });

  it("never says a filed result is not known yet, with a guess or without one", async () => {
    const actual = { text: "40 people stopped to read it", who: "person", at: local(16, 17, 42).getTime() };
    const entries = [{ ...picks[0], expect: "More people stop to read it", actual }, { ...picks[1], actual }];
    vi.stubGlobal("fetch", async () => Response.json({ entries }));
    await open();
    expect(all(".timeline-result q")).toHaveLength(2);
    expect(all("[data-verdict]")).toHaveLength(0);
    expect(text(".timeline-result b")).toEqual(["Expected", "Actual", "Expected", "Actual"]);
    expect(all(".timeline-result svg")).toHaveLength(0);
  });

  it("labels each outcome once, next to its source, with a hint only while waiting", async () => {
    await open();
    expect(text(".timeline-result b")).toEqual([
      "Expected", "Not as expected", "Expected", "As expected", "Expected", "Not known yet", "Expected", "Actual",
    ]);
    expect(all(".timeline-result footer")).toHaveLength(0);
    expect(all(".timeline-result svg[aria-hidden=true]")).toHaveLength(3);
    expect(card(picks[0]!.id)?.querySelector("[data-verdict]")?.parentElement?.textContent).toBe("Not as expectedEdward · 17:42");
    expect(card("pending")?.textContent).toContain("Not known yetIt fills in by itself");
    expect(card("pending")?.querySelector("time")).toBeNull();
    expect(card("no-guess")?.textContent).not.toContain("It fills in by itself");
  });

  it("draws the options as the question card did, without the mark on the bot's own pick", async () => {
    const marked = [
      { ...picks[0], picked: "Yes, put it in (Recommended)", over: ["Not now"] },
      { ...picks[1], picked: "Full sheet", over: ["Slide drawer (my pick)", "Slide drawer"] },
      { ...picks[1], id: "typed", picked: "Slide drawer", over: ["Slide drawer (my pick)", "Full sheet"] },
    ];
    vi.stubGlobal("fetch", async () => Response.json({ entries: marked }));
    await open();
    expect(text(".timeline-options .timeline-words, .timeline-options s")).toEqual(["Not now", "Yes, put it in", "Slide drawer", "Full sheet", "Full sheet", "Slide drawer"]);
  });

  it("scopes the results to this project and searches the words on either side", async () => {
    await open();
    const [every, here] = all(".timeline-scope button");
    expect(every!.getAttribute("aria-pressed")).toBe("true");
    await click(here!);
    expect(card(picks[1]!.id)).toBeNull();
    expect(all("[data-timeline-pick]")).toHaveLength(5);
    await search("one tap");
    expect(all("[data-timeline-pick]")).toHaveLength(0);
    await click(every!);
    expect(card(picks[1]!.id)?.textContent).toContain("It opens");
    await search("got lost");
    expect(all("[data-timeline-pick]")).toHaveLength(1);
    expect(card(picks[0]!.id)).toBeTruthy();
    await search("");
  });

  it("stacks each result with its pick on phones without tabs", async () => {
    phone(true);
    await open();
    expect(host.querySelector("[data-phone]")).toBeTruthy();
    expect(host.querySelector("[role=tablist], .timeline-lane-head")).toBeNull();
    expect(all("[data-timeline-pick] > .timeline-result")).toHaveLength(4);
  });

  it("hides a single matching wish only while its result is shown", async () => {
    const wish = { at: "2026-12-16 17:42", said: "I got lost" };
    const entries = [[wish], [wish, { ...wish, said: "It still jumps" }], [{ ...wish, said: "A different wish" }]].map((tweaks, i) => ({ ...results[0], id: "wish-" + i, tweaks, project: "other" }));
    vi.stubGlobal("fetch", async () => Response.json({ entries }));
    await open();
    expect(all(".timeline-tweaks")).toHaveLength(2);
    expect(all(".timeline-tweaks q")).toHaveLength(3);
    await click(all(".timeline-scope button")[1]!);
    expect(all(".timeline-tweaks")).toHaveLength(3);
    await click(all(".timeline-scope button")[0]!);
  });

  it("hides a single wish when the result is a shorter quote from that wish", async () => {
    const full = "I got lost. Can you add a back button?";
    const tweaks = [{ at: "2026-12-16 17:42", said: full }];
    const entries = [{ ...results[0], tweaks, actual: { text: "I got lost", who: "person", at: local(16, 17, 42).getTime(), full } }];
    vi.stubGlobal("fetch", async () => Response.json({ entries }));
    await open();
    expect(all(".timeline-result q")).toHaveLength(1);
    expect(all(".timeline-tweaks")).toHaveLength(0);
  });

  it("counts an older result while it is open, including through search", async () => {
    const entries = [{ ...results[0], replacedBy: picks[1]!.id }, picks[1]];
    vi.stubGlobal("fetch", async () => Response.json({ entries }));
    await open();
    expect(text(".timeline-lane-count")).toEqual(["1", "0"]);
    await search("got lost");
    expect(all(".timeline-result")).toHaveLength(1);
    expect(text(".timeline-lane-count")).toEqual(["2", "1"]);
    await click(all("[data-timeline-replaced]")[0]!);
    expect(text(".timeline-lane-count")).toEqual(["1", "0"]);
    await search("");
  });

  it("speaks Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    await open();
    expect(text(".timeline-lane-head .timeline-lane-title")).toEqual(["선택 5", "예상과 실제 4"]);
    expect(text(".timeline-scope button")).toEqual(["전체", "이 프로젝트"]);
    expect(new Set(text("[data-verdict]"))).toEqual(new Set(["예상과 같음", "예상과 다름", "아직 모름"]));
    expect(card("pending")?.textContent).toContain("자동으로 채워져요");
  });

  it("keeps the original sheet when no pick has a result or a guess", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ entries: picks }));
    await act(async () => root.render(createElement(i18n.I18nProvider, null, createElement(TimelinePane, { botId: "plain", threadId: "t1", maximized: false, closing: false }))));
    expect(host.querySelector(".timeline-result, .timeline-lane-head, .timeline-scope, [role=tablist]")).toBeNull();
    expect(all(".timeline-sheet > section > [data-timeline-pick]")).toHaveLength(2);
  });
});
