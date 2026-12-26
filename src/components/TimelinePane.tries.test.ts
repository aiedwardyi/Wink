// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as i18n from "@/lib/i18n";
import { noteMemoryFrame } from "@/lib/memory-clean-events";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import { parseTry, triesByProblem } from "../../server/tries-read";
import * as time from "../../shared/timeline-time";

import { TimelinePane } from "./TimelinePane";

const local = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute);
const picks = [
  { id: "2026-12-16 14:15", at: local(16, 14, 15).getTime(), key: "Navigation layout", picked: "Top bar", over: ["Side rail"], overPictures: [], files: [], tweaks: [] },
  { id: "2026-12-17 10:15", at: local(17, 10, 15).getTime(), key: "Mobile menu", picked: "Slide drawer", over: ["Full sheet"], overPictures: [], files: [], tweaks: [] },
];
const HERE = "c:\\work\\wink-app";
const row = (when: Date, fields: Record<string, unknown>) => ({ ts: when.toISOString(), bot: "bot-1", chat: "t1", status: "completed", model: "m", project: HERE, ...fields });
const rows = [
  row(local(16, 16, 40), { runId: "c1", episode: "boot", try: 1, expected: "pass", got: "pass", fixed: true, files: ["C:\\work\\wink-app\\src\\boot.ts"], kind: "test", check: "pnpm test boot", result: "HIT", evidence: "pnpm test boot -> exit 0" }),
  row(local(17, 11, 10), { runId: "c2", episode: "sync", try: 1, expected: "pass", got: "fail", fixed: false, files: [], kind: "test", check: "pnpm test sync", result: "NO-READING", evidence: "pnpm test sync -> exit 1" }),
  row(local(17, 14, 2), { runId: "v1", episode: "menu", try: 1, expected: 0, got: 2, fixed: false, files: ["site/nav.css"], kind: "live-verify", check: "tap target: 30px", result: "MISS", evidence: "verify v1" }),
  row(local(17, 14, 11), { runId: "v2", episode: "menu", try: 2, expected: 0, got: 1, fixed: false, files: ["site/nav.css"], kind: "live-verify", check: "tap target: 30px", result: "MISS", evidence: "verify v2" }),
  row(local(17, 14, 20), { runId: "v3", episode: "menu", try: 3, expected: 0, got: 0, fixed: true, files: ["site/nav.css", "site/hero.tsx"], kind: "live-verify", check: "tap target: 30px", result: "HIT", evidence: "verify v3" }),
  row(local(18, 10, 15), { runId: "https://github.com/o/r/actions/runs/7", episode: JSON.stringify(["o/r#2198", "build (windows)", "a".repeat(40)]), try: 1, expected: "pass", got: "fail", fixed: false, files: [], sha: "a".repeat(40), project: "d:\\other", kind: "pr", check: "build (windows)", result: "MISS", evidence: "https://github.com/o/r/actions/runs/7" }),
];
const problems = triesByProblem(rows.map((each) => parseTry(JSON.stringify(each))!));

let tries: () => Response = () => new Response(JSON.stringify({ project: HERE, problems }));
const urls: string[] = [];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const phone = (on: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: on && query === PHONE_QUERY, media: query, addEventListener() {}, removeEventListener() {} }));
const open = () => act(async () => {
  root.render(createElement(i18n.I18nProvider, null, createElement(TimelinePane, { botId: "bot-1", threadId: "t1", maximized: false, closing: false })));
});
const all = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];
const text = (selector: string) => all(selector).map((each) => each.textContent?.replace(/\s+/g, " ").trim());
const card = (title: string) => all("[data-try-card]").filter((each) => each.querySelector(".try-card-title")?.textContent?.includes(title));
const search = (value: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>(".timeline-search input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const click = (el: HTMLElement) => act(async () => { el.click(); });

beforeEach(() => {
  urls.length = 0;
  tries = () => new Response(JSON.stringify({ project: HERE, problems }));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    urls.push(`${init?.method ?? "GET"} ${String(url)}`);
    if (String(url).includes("/memory/topics/decisions.md")) return new Response(JSON.stringify({ entries: picks }));
    if (String(url).includes("/tries")) return tries();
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

describe("Timeline tries, look B", () => {
  it("asks for picks and tries side by side and reopens on what it drew last", async () => {
    const held: ((response: Response) => void)[] = [];
    vi.stubGlobal("fetch", (url: string) => { urls.push(url); return new Promise<Response>((done) => held.push(done)); });
    const at = () => act(async () => root.render(createElement(i18n.I18nProvider, null, createElement(TimelinePane, { botId: "bot-again", threadId: "t1", maximized: false, closing: false }))));
    await at();
    expect(urls).toHaveLength(2);
    await act(async () => { held[0](Response.json({ entries: picks })); held[1](Response.json({ project: HERE, problems })); });
    const cards = all("[data-try-card]").length;
    expect(cards).toBeGreaterThan(0);
    act(() => root.unmount());
    root = createRoot(host);
    await at();
    expect(all("[data-try-card]")).toHaveLength(cards);
    expect(urls).toHaveLength(4);
    await act(async () => { held[2](new Response("{}", { status: 404 })); held[3](Response.json({ project: HERE, problems })); });
    expect(all("[data-try-card]")).toHaveLength(0);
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
    expect(urls.length).toBe(asked + 2);
    // one per problem read, none per pick drawn
    expect(picksDrawn).toHaveBeenCalledTimes(problems.length);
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
    vi.stubGlobal("fetch", (url: string) => url.includes("/tries") ? Promise.resolve(tries()) : new Promise<Response>((done) => { answer = done; }));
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

  it("reads the tries route once on open and draws a Tries lane beside Picks with HIT, MISS and NO READING chips", async () => {
    await open();
    expect(urls).toEqual(["GET /api/bots/bot-1/memory/topics/decisions.md", "GET /api/bots/bot-1/tries?chat=t1"]);

    expect(text(".timeline-lane-head .timeline-lane-title")).toEqual(["Picks 2", "Tries 6"]);
    for (const section of all(".timeline-b-day")) expect(section.querySelector(".timeline-lanes > .timeline-lane-picks + .timeline-lane-rule + .timeline-lane-tries")).toBeTruthy();
    expect(all(".timeline-lane-picks [data-timeline-pick]")).toHaveLength(2);
    expect(all(".timeline-lane-tries [data-try-card]")).toHaveLength(4);
    expect(host.querySelector<HTMLInputElement>(".timeline-search input")!.placeholder).toBe("Search picks and tries");

    const boot = card("pnpm test boot")[0]!;
    expect(boot.querySelector(".try-card-head .try-chip")!.getAttribute("data-verdict")).toBe("HIT");
    expect(boot.querySelector(".try-card-head .try-chip")!.textContent).toBe("HIT");
    expect(boot.querySelector(".try-card-exp-got")!.textContent).toBe("pass→pass");
    expect(boot.querySelector(".try-card-foot code")!.textContent).toBe("boot.ts");

    const sync = card("pnpm test sync")[0]!;
    expect(sync.querySelector(".try-chip")!.getAttribute("data-verdict")).toBe("NO-READING");
    expect(sync.querySelector(".try-chip")!.textContent).toBe("NO READING");
    expect(sync.querySelector(".try-card-exp-got")!.textContent).toBe("pass→flipped");
    expect(sync.querySelector(".try-card-foot")!.textContent).toContain("No edit between runs");

    const pr = card("build (windows)")[0]!;
    expect(pr.querySelector(".try-chip")!.textContent).toBe("MISS");
    expect(pr.querySelector(".try-card-exp-got")!.textContent).toBe("pass→didn't finish");
    const link = pr.querySelector<HTMLAnchorElement>("a.try-card-link")!;
    expect(link.textContent).toBe("PR #2198");
    expect(link.href).toBe("https://github.com/o/r/actions/runs/7");
    expect(link.target).toBe("_blank");
    // only pass/fail here, so no bars
    expect(all("[data-try-card] .try-bar-track, [data-try-card] .try-step-bar").filter((bar) => !bar.closest("[data-try-card]")!.textContent!.includes("tap target"))).toHaveLength(0);
  });

  it("folds every try of one problem into one card with a #1 #2 #3 trail, with bars for its counted issues", async () => {
    await open();
    const [menu, ...more] = card("tap target: 30px");
    expect(more).toHaveLength(0);
    expect(text(".try-step-num")).toEqual(["#1", "#2", "#3"]);
    expect(menu!.querySelectorAll(".try-step")).toHaveLength(3);
    expect([...menu!.querySelectorAll(".try-step-got")].map((each) => each.textContent)).toEqual(["2 issues", "1 issue", "0 issues"]);
    expect([...menu!.querySelectorAll(".try-step .try-chip")].map((each) => each.getAttribute("data-verdict"))).toEqual(["MISS", "MISS", "HIT"]);
    expect(menu!.querySelector(".try-step[data-latest]")!.textContent).toContain("#3");
    expect(menu!.querySelectorAll(".try-step-bar")).toHaveLength(3);
    expect(menu!.querySelector(".try-step-file")!.textContent).toBe("nav.css");
    expect(menu!.querySelector(".try-card-head")!.textContent).toContain("Live Verify");
  });

  it("All | This project starts on All and narrows the lane to the chat's own project", async () => {
    await open();
    const [every, here] = all(".timeline-search .timeline-scope button");
    expect([every!.textContent, here!.textContent]).toEqual(["All", "This project"]);
    expect(every!.getAttribute("aria-pressed")).toBe("true");
    expect(card("build (windows)")).toHaveLength(1);
    await click(here!);
    expect(here!.getAttribute("aria-pressed")).toBe("true");
    expect(card("build (windows)")).toHaveLength(0);
    expect(text(".timeline-lane-head .timeline-lane-title")).toEqual(["Picks 2", "Tries 5"]);
    expect(all("[data-timeline-pick]")).toHaveLength(2);
    // the choice holds for the session, like the search; back to All for the next test
    await click(every!);
    expect(card("build (windows)")).toHaveLength(1);
  });

  it("on a phone, stacks the lanes under a Both | Picks | Tries switcher", async () => {
    phone(true);
    await open();
    expect(host.querySelector(".timeline-lane-head")).toBeNull();
    const tabs = all(".timeline-pane [role=tablist] [role=tab]");
    expect(tabs.map((each) => each.textContent)).toEqual(["Both", "Picks · 2", "Tries · 6"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(text(".timeline-sublane-tag")).toContain("Tries");
    expect(all("[data-timeline-pick]")).toHaveLength(2);
    expect(all("[data-try-card]")).toHaveLength(4);

    await click(tabs[2]!);
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(all("[data-timeline-pick]")).toHaveLength(0);
    expect(all("[data-try-card]")).toHaveLength(4);

    await click(tabs[1]!);
    expect(all("[data-timeline-pick]")).toHaveLength(2);
    expect(all("[data-try-card]")).toHaveLength(0);
    await click(tabs[0]!);
    expect(all("[data-try-card]")).toHaveLength(4);
  });

  it("speaks Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    await open();
    expect(text(".timeline-lane-head .timeline-lane-title")).toEqual(["선택 2", "시도 6"]);
    expect(text(".timeline-search .timeline-scope button")).toEqual(["전체", "이 프로젝트"]);
    expect(new Set(text("[data-try-card] .try-chip"))).toEqual(new Set(["적중", "빗나감", "판정 없음"]));
    expect(text(".try-step-got")).toEqual(["문제 2개", "문제 1개", "문제 0개"]);
    expect(host.querySelector<HTMLInputElement>(".timeline-search input")!.placeholder).toBe("선택과 시도 검색");
  });

  it("a bot with no tries yet looks exactly as it does today", async () => {
    tries = () => new Response(JSON.stringify({ project: HERE, problems: [] }));
    await open();
    expect(urls).toContain("GET /api/bots/bot-1/tries?chat=t1");
    const empty = host.innerHTML;
    expect(host.querySelector(".timeline-lanes, .timeline-lane-head, .timeline-scope, [role=tablist], [data-try-card]")).toBeNull();
    expect(host.querySelector<HTMLInputElement>(".timeline-search input")!.placeholder).toBe("Search picks and your words");
    expect(all(".timeline-sheet > section > [data-timeline-pick]")).toHaveLength(2);

    root.unmount();
    root = createRoot(host);
    tries = () => new Response(JSON.stringify({ error: "internal error" }), { status: 500 });
    await open();
    expect(host.innerHTML).toBe(empty);
  });
});

it("names no project for a bot without a folder: its own workspace is not a project", async () => {
  const own = "c:\\data\\workspaces\\bot-1";
  tries = () => new Response(JSON.stringify({ project: own, problems: problems.map((each) => ({ ...each, project: own })) }));
  await open();
  expect(all("[data-try-card]").length).toBeGreaterThan(0);
  expect(text("[data-try-card]").filter((each) => each?.includes("bot-1"))).toEqual([]);
});

it("draws a finished group plan step beside the other tries: its words, what the turn showed, and plainly when nothing did", async () => {
  const step = (minute: number, check: string, got: string | null, result: string, more: { files?: string[]; evidence?: string; try?: number } = {}) => row(local(18, 9, minute), { runId: `s${minute}`, episode: check, try: 1, expected: check, got, fixed: false, files: [], kind: "step", check, result, evidence: got ?? "", ...more });
  const made = [
    step(1, "Cut the teaser", "teaser.mp4", "HIT", { files: ["out/teaser.mp4"] }),
    step(2, "Pick the music", null, "NO-READING"),
    step(3, "Open the PR", "PR #12", "HIT", { evidence: "https://github.com/o/r/pull/12" }),
    step(4, "Fix the test", "pnpm test -> exit 1", "MISS"), step(5, "Fix the test", "pnpm test -> exit 0", "HIT", { try: 2 }),
  ];
  tries = () => new Response(JSON.stringify({ project: HERE, problems: triesByProblem([...rows, ...made].map((each) => parseTry(JSON.stringify(each))!)) }));
  await open();
  const line = (title: string, part: string) => card(title)[0]!.querySelector(part)?.textContent;
  expect(line("Cut the teaser", ".try-chip")).toBe("HIT");
  expect(line("Cut the teaser", ".try-card-exp-got")).toBe("→teaser.mp4");
  expect(line("Cut the teaser", ".try-card-link")).toBe("Plan");
  expect(line("Pick the music", ".try-chip")).toBe("NO READING");
  expect(line("Pick the music", ".try-card-exp-got")).toBe("→no proof");
  expect(card("Open the PR")[0]!.querySelector<HTMLAnchorElement>("a.try-card-link")).toMatchObject({ textContent: "PR #12", href: "https://github.com/o/r/pull/12" });
  expect([...card("Fix the test")[0]!.querySelectorAll(".try-step-file")].map((each) => each.textContent)).toEqual(["pnpm test -> exit 1", "pnpm test -> exit 0"]);
  expect(card("pnpm test boot")[0]!.querySelector(".try-card-exp-got")!.textContent).toBe("pass→pass");
});

it("draws two pages one turn checked as two cards that come and go with the list, never a copy left behind", async () => {
  const page = (file: string, got: number, minute: number) => row(local(18, 9, minute), { runId: `v-${file}`, episode: "turn-9", try: 1, expected: 0, got, fixed: false, files: [`site/${file}`], kind: "live-verify", check: got ? "tap target: 30px" : "", result: got ? "MISS" : "HIT", evidence: `verify ${file}` });
  const older = row(local(18, 8, 0), { runId: "c9", episode: "lint", try: 1, expected: "pass", got: "pass", fixed: true, files: ["src/a.ts"], kind: "test", check: "npm test", result: "HIT", evidence: "npm test -> exit 0" });
  const turn = triesByProblem([page("index.html", 2, 1), page("about.html", 0, 2), older].map((each) => parseTry(JSON.stringify(each))!));
  tries = () => new Response(JSON.stringify({ project: HERE, problems: turn }));
  await open();
  const cards = () => all("[data-try-card]").map((each) => each.querySelector(".try-step-file, .try-card-foot code")?.textContent ?? each.querySelector(".try-card-title")!.textContent);
  await search("html");
  expect(cards().toSorted()).toEqual(["about.html", "index.html"]);
  await search("");
  expect(cards().toSorted()).toEqual(["a.ts", "about.html", "index.html"]);
  await search("npm");
  expect(cards()).toEqual(["a.ts"]);
  await search("no such card");
  expect(cards()).toEqual([]);
  await search("");
});
