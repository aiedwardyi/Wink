// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { parseTry, triesByProblem } from "../../server/tries-read";

import { TimelinePane } from "./TimelinePane";

const BASE_MS = new Date(2026, 10, 18, 9, 0).getTime();

interface GeneratedPick {
  id: string;
  at: number;
  binding: "verified";
  key: string;
  replacedBy?: string;
  picked: string;
  over: string[];
  overPictures: never[];
  said: string;
  files: never[];
  tweaks: { at: string; said: string }[];
}

function generatedPicks(count = 1032): GeneratedPick[] {
  const entries: GeneratedPick[] = [];
  const days = 31;
  // Distribute picks across 31 days with an 80-pick newest day to match real-file shape.
  for (let i = 0; i < count; i++) {
    const dayIndex = i >= count - 80 ? days - 1 : Math.floor((i * (days - 1)) / (count - 80));
    const minuteInDay = i >= count - 80 ? (i - (count - 80)) * 5 : (i % 40) * 5;
    const at = BASE_MS + dayIndex * 86_400_000 + minuteInDay * 60_000;
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, "0");
    const id = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}${i % 3 ? ` (${i})` : ""}`;
    const overCount = i % 5 === 0 ? 4 : i % 3 === 0 ? 2 : i % 2 === 0 ? 1 : 0;
    const over = Array.from({ length: overCount }, (_, k) => `Option ${k + 1} for item ${i}`);
    const tweaks = i % 27 === 0 ? [{ at: id.slice(0, 16), said: `Tighten spacing on item ${i}` }] : [];
    const korean = i % 19 === 0 ? " 한국어 라벨" : "";
    if (i < 14) {
      const oldAt = at - 60_000;
      const od = new Date(oldAt);
      const oldId = `${od.getFullYear()}-${pad(od.getMonth() + 1)}-${pad(od.getDate())} ${pad(od.getHours())}:${pad(od.getMinutes())} (old-${i})`;
      entries.push({
        id: oldId,
        at: oldAt,
        binding: "verified",
        key: `Decision ${i}${korean}`,
        replacedBy: id,
        picked: `Earlier option ${i}`,
        over: ["First draft"],
        overPictures: [],
        said: i === 0 ? "unique-oldest-replaced-needle" : `Old reason ${i}`,
        files: [],
        tweaks: [],
      });
    }
    entries.push({
      id,
      at,
      binding: "verified",
      key: `Decision ${i}${korean}`,
      picked: `Chosen option ${i}`,
      over,
      overPictures: [],
      said: `User note for pick ${i}`,
      files: [],
      tweaks,
    });
  }
  return entries;
}

function generatedTries(problemCount = 100) {
  const rows = [];
  for (let i = 0; i < problemCount; i++) {
    const dayIndex = Math.floor((i * 31) / problemCount);
    const base = BASE_MS + dayIndex * 86_400_000 + (i % 10) * 600_000;
    for (let step = 1; step <= 2; step++) {
      rows.push({
        ts: new Date(base + step * 60_000).toISOString(),
        bot: "bot-perf",
        chat: "t1",
        status: "completed",
        model: "m",
        project: "c:\\work\\app",
        runId: `r-${i}-${step}`,
        episode: `ep-${i}`,
        try: step,
        expected: 0,
        got: step === 2 ? 0 : 1,
        fixed: step === 2,
        files: [`src/mod-${i}.ts`],
        kind: "live-verify",
        check: `check problem ${i}`,
        result: step === 2 ? "HIT" : "MISS",
        evidence: `verify ${i}-${step}`,
      });
    }
  }
  return triesByProblem(rows.map((each) => parseTry(JSON.stringify(each))!));
}

const PICKS = generatedPicks(1032);
const PROBLEMS = generatedTries(100);
const PICK_HEIGHT = 260;

describe("TimelinePane large-file scaling", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let withTries = false;
  let frames: Map<number, FrameRequestCallback>;
  let nextFrame = 0;

  const drainFrames = async (limit = 80) => {
    for (let i = 0; i < limit && frames.size > 0; i++) {
      const due = [...frames.values()];
      frames.clear();
      await act(async () => {
        for (const cb of due) cb(i * 16);
      });
    }
  };

  const mockLayout = () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline-canvas") ? 468 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline-canvas") ? 847 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("timeline-sheet")) return 690;
      if (this.hasAttribute("data-label")) return 160;
      if (this.classList.contains("timeline-pic")) return 90;
      if (this.classList.contains("timeline-note")) return 210;
      return 100;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("timeline-sheet")) {
        let spacers = 0;
        for (const child of this.children) {
          if (child instanceof HTMLElement && child.classList.contains("timeline-spacer")) spacers += parseFloat(child.style.height) || 0;
        }
        const picks = this.querySelectorAll("[data-timeline-pick]").length;
        const tries = this.querySelectorAll("[data-try-card]").length;
        return Math.round(spacers + Math.max(picks, tries) * PICK_HEIGHT + 60);
      }
      if (this.classList.contains("timeline-spacer")) return parseFloat(this.style.height) || 0;
      if (this.hasAttribute("data-timeline-pick")) return PICK_HEIGHT - 56;
      if (this.classList.contains("timeline-b-day")) {
        let spacers = 0;
        for (const el of this.querySelectorAll<HTMLElement>(".timeline-spacer")) spacers += parseFloat(el.style.height) || 0;
        const picks = this.querySelectorAll("[data-timeline-pick]").length;
        const tries = this.querySelectorAll("[data-try-card]").length;
        return Math.round(spacers + Math.max(picks, tries) * PICK_HEIGHT + 36);
      }
      if (this.hasAttribute("data-label")) return 42;
      if (this.classList.contains("timeline-pic")) return 56;
      return 32;
    });
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("timeline-spacer")) {
        const sheet = this.parentElement;
        if (!sheet || !sheet.classList.contains("timeline-sheet") || this === sheet.querySelector(":scope > .timeline-spacer")) return 20;
        let top = 20;
        for (const child of sheet.children) {
          if (child === this) break;
          if (child instanceof HTMLElement && child.classList.contains("timeline-spacer")) top += parseFloat(child.style.height) || 0;
          else if (child.tagName === "SECTION") top += child.querySelectorAll("[data-timeline-pick]").length * PICK_HEIGHT;
        }
        return top;
      }
      if (this.hasAttribute("data-timeline-pick")) {
        const section = this.parentElement;
        const sheet = section?.parentElement;
        let top = 20;
        if (sheet?.classList.contains("timeline-sheet")) {
          for (const child of sheet.children) {
            if (child === section) break;
            if (child instanceof HTMLElement && child.classList.contains("timeline-spacer")) top += parseFloat(child.style.height) || 0;
            else if (child.tagName === "SECTION") top += child.querySelectorAll("[data-timeline-pick]").length * PICK_HEIGHT;
          }
        }
        if (section) {
          for (let el = section.firstElementChild; el && el !== this; el = el.nextElementSibling) {
            if (el.hasAttribute("data-timeline-pick")) top += PICK_HEIGHT;
          }
        }
        return top;
      }
      if (this.tagName === "SECTION") {
        let top = 20;
        for (let el = this.previousElementSibling; el; el = el.previousElementSibling) {
          if (el instanceof HTMLElement && el.classList.contains("timeline-spacer")) top += parseFloat(el.style.height) || 0;
          else if (el.tagName === "SECTION") top += el.querySelectorAll("[data-timeline-pick]").length * PICK_HEIGHT;
        }
        return top;
      }
      return 0;
    });
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    withTries = false;
    frames = new Map();
    nextFrame = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = ++nextFrame;
      frames.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("/memory/topics/decisions.md")) return new Response(JSON.stringify({ entries: PICKS }));
      if (String(url).includes("/tries")) return new Response(JSON.stringify({ project: "c:\\work\\app", problems: withTries ? PROBLEMS : [] }));
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    mockLayout();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const open = async (botId: string) => {
    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(TimelinePane, { botId, threadId: "t1", maximized: false, closing: false })));
    });
    await drainFrames();
  };

  const mountedPicks = () => [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")];
  const canvas = () => host.querySelector<HTMLElement>(".timeline-canvas")!;
  const sheet = () => host.querySelector<HTMLElement>(".timeline-sheet")!;

  it("keeps mounted picks and ink paths bounded to the viewport window instead of mounting all 1,032 rows", async () => {
    await open("bot-perf-bound");
    const picks = mountedPicks();
    expect(picks.length).toBeGreaterThan(0);
    expect(picks.length).toBeLessThanOrEqual(60);
    expect(picks.at(-1)?.querySelector(".timeline-key")?.textContent).toContain("Decision 1031");
    expect(host.querySelectorAll(".timeline-ink path").length).toBeLessThanOrEqual(500);
  });

  it("does not redraw ink quadratically across open frames", async () => {
    let inkRedraws = 0;
    let cumulativePaths = 0;
    const innerDesc = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")!;
    vi.spyOn(Element.prototype, "innerHTML", "set").mockImplementation(function (this: Element, html: string) {
      if (this.classList.contains("timeline-ink")) {
        inkRedraws += 1;
        cumulativePaths += (html.match(/<path /g) ?? []).length;
      }
      innerDesc.set!.call(this, html);
    });

    await open("bot-perf-ink");
    expect(inkRedraws).toBeGreaterThan(0);
    expect(inkRedraws).toBeLessThanOrEqual(3);
    expect(cumulativePaths).toBeLessThanOrEqual(1000);
  });

  it("skips layout reads and zoom text writes while panning at constant zoom", async () => {
    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(TimelinePane, { botId: "bot-perf-pan", threadId: "t1", maximized: false, closing: false })));
    });
    await drainFrames(3);
    const sheetEl = sheet();
    const zoomEl = host.querySelector<HTMLElement>(".timeline-hint b")!;

    let widthReads = 0;
    let heightReads = 0;
    let zoomWrites = 0;
    Object.defineProperty(sheetEl, "offsetWidth", { configurable: true, get: () => { widthReads += 1; return 690; } });
    Object.defineProperty(sheetEl, "offsetHeight", { configurable: true, get: () => { heightReads += 1; return 270_000; } });
    const desc = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!;
    Object.defineProperty(zoomEl, "textContent", {
      configurable: true,
      get: () => desc.get!.call(zoomEl),
      set: (value: string) => {
        zoomWrites += 1;
        desc.set!.call(zoomEl, value);
      },
    });

    const before = sheetEl.style.transform;
    for (let i = 0; i < 20; i++) {
      await act(async () => {
        canvas().dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -20 }), { ctrlKey: { value: false } }));
      });
    }
    expect(sheetEl.style.transform).not.toBe(before);
    expect(widthReads).toBe(0);
    expect(heightReads).toBe(0);
    expect(zoomWrites).toBe(0);
  });

  it("reaches oldest and newest via buttons while keeping mounted picks bounded", async () => {
    const media = window.matchMedia;
    // SAFETY: reducedMotion() reads only .matches.
    vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : media?.call(window, query));

    await open("bot-perf-ends");
    expect(mountedPicks().at(-1)?.querySelector(".timeline-key")?.textContent).toContain("Decision 1031");

    const oldestBtn = host.querySelector<HTMLButtonElement>('[data-end="oldest"]')!;
    const newestBtn = host.querySelector<HTMLButtonElement>('[data-end="newest"]')!;

    await act(async () => { oldestBtn.click(); });
    await drainFrames();
    expect(mountedPicks().length).toBeLessThanOrEqual(60);
    expect(mountedPicks()[0]?.querySelector(".timeline-key")?.textContent).toContain("Decision 0");
    expect(host.querySelectorAll('.timeline-ink path[data-ink="link"]').length).toBeGreaterThan(0);

    await act(async () => { newestBtn.click(); });
    await drainFrames();
    expect(mountedPicks().length).toBeLessThanOrEqual(60);
    expect(mountedPicks().at(-1)?.querySelector(".timeline-key")?.textContent).toContain("Decision 1031");
  });

  it("searches across all 1,032 picks including unmounted older replaced picks and restores bounded window on clear", async () => {
    await open("bot-perf-search");
    const input = host.querySelector<HTMLInputElement>(".timeline-search input")!;
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await type("unique-oldest-replaced-needle");
    await drainFrames();
    expect(mountedPicks().some((el) => el.hasAttribute("data-old") && el.textContent?.includes("unique-oldest-replaced-needle"))).toBe(true);

    await type("");
    await drainFrames();
    expect(mountedPicks().length).toBeLessThanOrEqual(60);
    expect(mountedPicks().at(-1)?.querySelector(".timeline-key")?.textContent).toContain("Decision 1031");
  });

  it("keeps mounted days, picks and try cards bounded when the Tries lane is active with 1,032 picks and 200 tries", async () => {
    withTries = true;
    await open("bot-perf-tries");
    const titles = [...host.querySelectorAll(".timeline-lane-head .timeline-lane-title")].map((el) => el.textContent?.replace(/\s+/g, " ").trim());
    expect(titles).toEqual(["Picks 1032", "Tries 200"]);
    expect(host.querySelectorAll("[data-day-slot]").length).toBeLessThanOrEqual(5);
    expect(mountedPicks().length).toBeLessThanOrEqual(200);
    expect(host.querySelectorAll("[data-try-card]").length).toBeLessThanOrEqual(60);
  });
});
