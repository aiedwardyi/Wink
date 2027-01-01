// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { noteMemorySnapshot } from "@/lib/memory-clean-events";
import { PHONE_QUERY } from "@/lib/phone-swipe";

import { TimelinePane } from "./TimelinePane";

const BASE_MS = new Date(2026, 10, 1, 9, 0).getTime();

interface MockPick {
  id: string;
  at: number;
  binding: "verified";
  expect?: string;
  project?: string;
  key: string;
  replacedBy?: string;
  picked: string;
  over: string[];
  overPictures: never[];
  said?: string;
  files: never[];
  tweaks: { at: string; said: string }[];
}

function makePick(index: number, dayOffset: number, minuteOffset: number, extra: Partial<MockPick> = {}): MockPick {
  const at = BASE_MS + dayOffset * 86_400_000 + minuteOffset * 60_000;
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  const id = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (${index})`;
  return {
    id,
    at,
    binding: "verified",
    key: `Pick ${index}`,
    picked: `Choice ${index}`,
    over: [`Alt ${index}`],
    overPictures: [],
    said: `Note ${index}`,
    files: [],
    tweaks: [],
    ...extra,
  };
}

function makePicks(count: number, perDay = 10, withOldAt?: number[]): MockPick[] {
  const out: MockPick[] = [];
  for (let i = 0; i < count; i++) {
    const day = Math.floor(i / perDay);
    const min = (i % perDay) * 5;
    const head = makePick(i, day, min);
    if (withOldAt?.includes(i)) {
      out.push(makePick(i, day, Math.max(0, min - 1), {
        id: `${head.id}-old`,
        replacedBy: head.id,
        picked: `Earlier ${i}`,
        said: `Replaced reason ${i}`,
      }));
    }
    out.push(head);
  }
  return out;
}

function parseTransform(transform: string) {
  const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(transform);
  if (!m) throw new Error(`Bad transform: ${transform}`);
  return { x: Number(m[1]), y: Number(m[2]), scale: Number(m[3]) };
}

describe("TimelinePane viewport windowing", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let entriesData: MockPick[];
  let frames: Map<number, FrameRequestCallback>;
  let nextFrame: number;
  let nowMs: number;
  let resizeCallbacks: (() => void)[];
  let isPhone = false;
  let reduceMotion = false;
  let boxW = 468;
  let boxH = 847;
  let pickHeight = 260;

  const drainFrames = async (limit = 80, stepMs = 16) => {
    for (let i = 0; i < limit && frames.size > 0; i++) {
      const due = [...frames.values()];
      frames.clear();
      nowMs += stepMs;
      await act(async () => {
        for (const cb of due) cb(nowMs);
      });
    }
  };

  const stepOneFrame = async (dtMs = 16) => {
    const due = [...frames.values()];
    frames.clear();
    nowMs += dtMs;
    await act(async () => {
      for (const cb of due) cb(nowMs);
    });
  };

  const fireResize = async () => {
    await act(async () => {
      for (const cb of resizeCallbacks) cb();
    });
  };

  const setupLayoutMock = () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline-canvas") ? boxW : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline-canvas") ? boxH : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("timeline-sheet")) return isPhone ? boxW : 690;
      if (this.hasAttribute("data-label")) return 160;
      if (this.classList.contains("timeline-pic")) return 90;
      if (this.classList.contains("timeline-note")) return 210;
      return 100;
    });

    const daySectionHeight = (section: Element) => {
      let h = 0;
      if (section.querySelector(":scope > h3.timeline-day")) h += 38;
      for (const child of section.children) {
        if (child.hasAttribute("data-timeline-pick")) h += pickHeight;
        else if (child.classList.contains("timeline-old")) h += 220;
      }
      return h;
    };

    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("timeline-sheet")) {
        let total = 60;
        for (const child of this.children) {
          if (child instanceof HTMLElement && child.classList.contains("timeline-spacer")) total += parseFloat(child.style.height) || 0;
          else if (child.classList.contains("timeline-lane-head")) total += 32;
          else if (child.tagName === "SECTION") total += daySectionHeight(child);
        }
        return Math.round(total);
      }
      if (this.classList.contains("timeline-spacer")) return parseFloat(this.style.height) || 0;
      if (this.hasAttribute("data-timeline-pick")) return pickHeight - 56;
      if (this.classList.contains("timeline-old")) return 220;
      if (this.hasAttribute("data-label")) return 42;
      if (this.classList.contains("timeline-pic")) return 56;
      if (this.classList.contains("timeline-day")) return 22;
      return 32;
    });

    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      const sheet = this.closest(".timeline-sheet");
      if (!sheet) return 0;
      const padTop = sheet.closest("[data-results]") ? (isPhone ? 10 : 14) : 20;

      const sheetChildTop = (target: Element) => {
        let top = padTop;
        for (const child of sheet.children) {
          if (child === target) break;
          if (child instanceof HTMLElement && child.classList.contains("timeline-spacer")) top += parseFloat(child.style.height) || 0;
          else if (child.classList.contains("timeline-lane-head")) top += 32;
          else if (child.tagName === "SECTION") top += daySectionHeight(child);
        }
        return top;
      };

      if (this.parentElement === sheet) return sheetChildTop(this);

      const section = this.closest("section");
      if (!section) return 0;
      let top = sheetChildTop(section);
      if (this.classList.contains("timeline-day")) return top;
      if (section.querySelector(":scope > h3.timeline-day")) top += 38;

      for (const child of section.children) {
        if (child === this || child.contains(this)) break;
        if (child.hasAttribute("data-timeline-pick")) top += pickHeight;
        else if (child.classList.contains("timeline-old")) top += 220;
      }
      return top;
    });
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    entriesData = [];
    frames = new Map();
    nextFrame = 0;
    nowMs = 1000;
    resizeCallbacks = [];
    isPhone = false;
    reduceMotion = false;
    boxW = 468;
    boxH = 847;
    pickHeight = 260;

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = ++nextFrame;
      frames.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: (query === PHONE_QUERY && isPhone) || (query === "(prefers-reduced-motion: reduce)" && reduceMotion),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("/memory/topics/decisions.md")) return new Response(JSON.stringify({ entries: entriesData }));
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: () => void) { resizeCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    setupLayoutMock();
    localStorage.removeItem("omb-locale");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
    localStorage.removeItem("omb-locale");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const renderPane = async (props: { key?: string; botId?: string; closing?: boolean; kept?: boolean; maximized?: boolean } = {}) => {
    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(TimelinePane, {
        key: props.key,
        botId: props.botId ?? "bot-win",
        threadId: "t1",
        maximized: props.maximized ?? false,
        closing: props.closing ?? false,
        kept: props.kept,
      })));
    });
  };

  const canvas = () => host.querySelector<HTMLElement>(".timeline-canvas")!;
  const sheet = () => host.querySelector<HTMLElement>(".timeline-sheet")!;
  const wheel = async (deltaY: number, opts: { ctrlKey?: boolean; clientX?: number; clientY?: number } = {}) => {
    await act(async () => {
      const ev = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
      Object.defineProperties(ev, {
        ctrlKey: { value: Boolean(opts.ctrlKey) },
        clientX: { value: opts.clientX ?? 100 },
        clientY: { value: opts.clientY ?? 100 },
      });
      canvas().dispatchEvent(ev);
    });
  };
  const pointer = async (type: string, x: number, y: number, init: PointerEventInit = { pointerType: "touch" }) => {
    await act(async () => {
      const event = new PointerEvent(type, { pointerId: 1, bubbles: true, cancelable: true, ...init });
      for (const [key, value] of Object.entries({ clientX: x, clientY: y, buttons: init.buttons ?? 0 })) Object.defineProperty(event, key, { value });
      canvas().dispatchEvent(event);
    });
  };

  it("keeps the newest result inside the canvas when an earlier pick has a wide note", async () => {
    boxW = 870;
    boxH = 1330;
    entriesData = makePicks(320, 16);
    entriesData.at(-1)!.said = "Include the date and title for each photo. ".repeat(8);
    entriesData.forEach((row, i) => { row.expect = `Result ${i}`; });
    const style = document.createElement("style");
    style.textContent = readFileSync("src/components/TimelineResults.css", "utf8");
    host.before(style);
    try {
      await renderPane({ botId: "bot-wide-note" });
      await drainFrames();
      expect(sheet().querySelector("[data-timeline-pick]")).not.toBeNull();
      expect(sheet().querySelector("[data-timeline-pick]:last-child [data-result]")?.textContent).toContain("Result 319");
      expect(getComputedStyle(sheet()).maxWidth).toBe("calc((100% - 4px) / 0.86)");
    } finally {
      style.remove();
    }
  });

  it("keeps Picks at the fitted left edge through zoom until the user pans to results", async () => {
    boxW = 680;
    entriesData = makePicks(8);
    entriesData.forEach((row, i) => { row.expect = `Result ${i}`; });
    await renderPane();
    const left = parseTransform(sheet().style.transform).x;
    await wheel(-500, { ctrlKey: true, clientX: boxW / 2 });
    expect(parseTransform(sheet().style.transform)).toMatchObject({ x: left, scale: 2.5 });
    await pointer("pointerdown", 500, 400);
    await pointer("pointermove", 200, 400);
    await pointer("pointerup", 200, 400);
    expect(parseTransform(sheet().style.transform).x).toBeLessThan(0);
  });

  it("keeps rows on screen when scrolling a wide pick out of a panned window at 62%", async () => {
    boxW = 870;
    boxH = 1330;
    entriesData = makePicks(320, 16);
    entriesData.forEach((row, i) => { row.expect = `Result ${i}`; });
    await renderPane({ botId: "bot-wide" });
    await drainFrames();

    Object.defineProperty(sheet(), "offsetWidth", { get: () => sheet().querySelector('[data-slot="319"]') ? 2400 : 690 });
    await fireResize();
    await wheel(Math.log(0.86 / 0.62) / 0.0025, { ctrlKey: true });
    await pointer("pointerdown", 800, 400);
    await pointer("pointermove", 50, 400);
    await pointer("pointerup", 50, 400);
    await wheel(-15000);
    await drainFrames();

    const { x, y, scale } = parseTransform(sheet().style.transform);
    expect(scale).toBeCloseTo(0.62);
    expect([...sheet().querySelectorAll<HTMLElement>("[data-timeline-pick]")].some((pick) => {
      const top = y + pick.offsetTop * scale;
      return top > 44 && top < boxH && x + sheet().offsetWidth * scale > 0;
    })).toBe(true);
  });

  it("mounts earlier results on the phone under their own picks", async () => {
    isPhone = true;
    boxW = 390;
    boxH = 844;
    entriesData = Array.from({ length: 30 }, (_, i) => makePick(i, 0, i * 5));
    entriesData.forEach((row, i) => { row.expect = `Result ${i}`; });

    await renderPane({ botId: "bot-phone-results" });
    await drainFrames();

    await wheel(-1800);
    await fireResize();
    await drainFrames();

    expect(host.querySelector("[data-timeline-pick] [data-result]")?.textContent).toContain("Result 0");
  });

  it("mounts the newest picks when closing and reopening while scrolled away from newest", async () => {
    reduceMotion = true;
    entriesData = makePicks(200, 10);

    await renderPane({ botId: "bot-reopen", closing: false });
    await drainFrames();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-end="oldest"]')!.click(); });
    await drainFrames();
    expect(host.querySelectorAll("[data-timeline-pick]")[0]?.querySelector(".timeline-key")?.textContent).toBe("Pick 0");

    await renderPane({ botId: "bot-reopen", closing: true });
    await renderPane({ botId: "bot-reopen", closing: false });
    await drainFrames();

    const keys = [...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((el) => el.textContent);
    expect(keys).toContain("Pick 199");
  });

  it("keeps the viewport covered when zooming out near the top of a large day in the results lane", async () => {
    entriesData = Array.from({ length: 60 }, (_, i) => makePick(i, 0, i * 5));
    entriesData.forEach((row, i) => { row.expect = `Result ${i}`; });
    reduceMotion = true;

    await renderPane({ botId: "bot-results-zoom" });
    await drainFrames();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-end="oldest"]')!.click(); });
    await drainFrames();

    for (let i = 0; i < 12; i++) await wheel(-120, { ctrlKey: true, clientX: 50, clientY: 0 });
    await wheel(900);
    await drainFrames();
    const viewAtZoomIn = parseTransform(sheet().style.transform);
    expect(viewAtZoomIn.scale).toBeGreaterThanOrEqual(2.0);

    for (let i = 0; i < 20; i++) await wheel(120, { ctrlKey: true, clientX: 50, clientY: 0 });
    await drainFrames();
    const zoomedOut = parseTransform(sheet().style.transform);
    expect(zoomedOut.scale).toBeLessThanOrEqual(0.35);

    const viewBottom = (boxH - zoomedOut.y) / zoomedOut.scale;
    const mountedEls = [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")];
    const lastMountedBottom = mountedEls.at(-1)!.offsetTop + pickHeight;
    expect(lastMountedBottom).toBeGreaterThanOrEqual(viewBottom);
  });

  it("lands cleanly at the oldest pick when clicking Oldest without reduced motion", async () => {
    pickHeight = 360;
    entriesData = makePicks(1032, 30);

    await renderPane({ botId: "bot-glide-oldest" });
    await drainFrames();

    for (let i = 0; i < 5; i++) await wheel(-120, { ctrlKey: true, clientX: 100, clientY: 400 });
    await drainFrames();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-end="oldest"]')!.click(); });

    await stepOneFrame(16);
    await stepOneFrame(100);
    await stepOneFrame(100);
    await stepOneFrame(85);
    await stepOneFrame(85);
    await drainFrames();

    const finalView = parseTransform(sheet().style.transform);
    expect(finalView.y).toBeCloseTo(44, 0);
  });

  it("draws cross-day ink links when results are days apart", async () => {
    entriesData = [makePick(0, 0, 10), makePick(1, 5, 10)];
    entriesData[1]!.expect = "It fits";
    reduceMotion = true;

    await renderPane({ botId: "bot-cross-day" });
    await drainFrames();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-end="oldest"]')!.click(); });
    await drainFrames();

    expect(host.querySelectorAll("[data-timeline-pick]").length).toBeGreaterThanOrEqual(1);
    expect(host.querySelectorAll('.timeline-ink path[data-ink="link"]').length).toBeGreaterThan(0);
  });

  it("mounts a newly arriving pick in the same commit when pinned at newest", async () => {
    entriesData = makePicks(80, 10);
    await renderPane({ botId: "bot-live-newest" });
    await drainFrames();
    expect([...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((e) => e.textContent)).toContain("Pick 79");

    entriesData = [...entriesData, makePick(80, 8, 5)];
    await act(async () => { noteMemorySnapshot(); });
    await drainFrames();

    const keys = [...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((e) => e.textContent);
    expect(keys).toContain("Pick 80");
  });

  it.each([24, 100])("keeps the same pick in view as the first forecast lands and the window narrows with %i picks", async (count) => {
    let resize!: () => void;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_QUERY && isPhone,
      addEventListener(_: string, change: () => void) { if (query === PHONE_QUERY) resize = change; },
      removeEventListener() {},
    }));
    entriesData = makePicks(count);
    await renderPane({ botId: `forecast-${count}` });
    await drainFrames();
    await wheel(-1800);
    await drainFrames();
    const visible = () => {
      const { y, scale } = parseTransform(sheet().style.transform);
      return [...sheet().querySelectorAll<HTMLElement>("[data-timeline-pick]")].filter((el) => {
        const top = y + el.offsetTop * scale;
        return top >= 44 && top < boxH;
      }).map((el) => el.dataset.timelinePick);
    };
    const pick = visible()[1];
    expect(pick).toBeTruthy();
    entriesData.at(-1)!.expect = "One tap";
    pickHeight = 190;
    await act(async () => { noteMemorySnapshot(); });
    await drainFrames();
    expect(visible()).toContain(pick);
    isPhone = true;
    pickHeight = 300;
    await act(async () => { resize(); });
    await drainFrames();
    expect(sheet().hasAttribute("data-stacked")).toBe(true);
    expect(visible()).toContain(pick);
    const narrow = visible()[1];
    isPhone = false;
    pickHeight = 190;
    await act(async () => { resize(); });
    await drainFrames();
    expect(sheet().hasAttribute("data-stacked")).toBe(false);
    expect(visible()).toContain(narrow);
    expect(visible()).toContain(pick);
  });

  it("keeps the viewed card in place when growing from 48 to 49 picks while scrolled to the middle", async () => {
    pickHeight = 340;
    entriesData = makePicks(48, 10);
    await renderPane({ botId: "bot-48-49" });
    await drainFrames();

    await wheel(-6000);
    await drainFrames();
    const beforeView = parseTransform(sheet().style.transform);
    const pick20Before = [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")].find((el) => el.querySelector(".timeline-key")?.textContent === "Pick 20")!;
    expect(pick20Before).toBeTruthy();
    const screenYBefore = beforeView.y + pick20Before.offsetTop * beforeView.scale;

    entriesData = [...entriesData, makePick(48, 5, 5)];
    await act(async () => { noteMemorySnapshot(); });
    await fireResize();
    await drainFrames();

    const afterView = parseTransform(sheet().style.transform);
    const pick20After = [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")].find((el) => el.querySelector(".timeline-key")?.textContent === "Pick 20");
    expect(pick20After).toBeTruthy();
    const screenYAfter = afterView.y + pick20After!.offsetTop * afterView.scale;
    expect(Math.abs(screenYAfter - screenYBefore)).toBeLessThan(50);
  });

  it("stays near the scrolled position when shrinking from 49 to 48 picks while scrolled to the middle", async () => {
    entriesData = makePicks(49, 10);
    await renderPane({ botId: "bot-49-48" });
    await drainFrames();

    await wheel(-5000);
    await drainFrames();
    const beforeView = parseTransform(sheet().style.transform);

    entriesData = entriesData.slice(1);
    await act(async () => { noteMemorySnapshot(); });
    await fireResize();
    await drainFrames();

    const afterView = parseTransform(sheet().style.transform);
    expect(afterView.y).toBeLessThanOrEqual(44);
    expect(Math.abs(afterView.y - beforeView.y)).toBeLessThan(400);
  });

  it("does not flash or jump on the first commit when shrinking from 49 to 48 picks while scrolled to the middle", async () => {
    pickHeight = 340;
    entriesData = makePicks(49, 10);
    await renderPane({ botId: "bot-49-48-no-flash" });
    await drainFrames();

    await wheel(-6000);
    await drainFrames();
    const beforeView = parseTransform(sheet().style.transform);
    const pick20Before = [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")].find((el) => el.querySelector(".timeline-key")?.textContent === "Pick 20")!;
    expect(pick20Before).toBeTruthy();
    const screenYBefore = beforeView.y + pick20Before.offsetTop * beforeView.scale;

    entriesData = entriesData.slice(0, 48);
    await act(async () => { noteMemorySnapshot(); });

    const commitView = parseTransform(sheet().style.transform);
    const pick20Commit = [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")].find((el) => el.querySelector(".timeline-key")?.textContent === "Pick 20");
    expect(pick20Commit).toBeTruthy();
    expect(commitView.y).toBeLessThanOrEqual(44.5);
    const screenYCommit = commitView.y + pick20Commit!.offsetTop * commitView.scale;
    expect(Math.abs(screenYCommit - screenYBefore)).toBeLessThan(50);

    await fireResize();
    await drainFrames();

    const settledView = parseTransform(sheet().style.transform);
    const pick20Settled = [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")].find((el) => el.querySelector(".timeline-key")?.textContent === "Pick 20");
    expect(pick20Settled).toBeTruthy();
    const screenYSettled = settledView.y + pick20Settled!.offsetTop * settledView.scale;
    expect(Math.abs(screenYSettled - screenYBefore)).toBeLessThan(50);
  });

  it("keeps visible cards anchored when scrolling inside a large day in the results lane", async () => {
    pickHeight = 260;
    entriesData = Array.from({ length: 80 }, (_, i) => makePick(i, 0, i * 5, { said: undefined }));
    entriesData.forEach((row, i) => { row.expect = `Result ${i}`; });

    await renderPane({ botId: "bot-huge-day-jump" });
    await drainFrames();

    const beforeView = parseTransform(sheet().style.transform);
    const targetPick = [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")].find((el) => el.querySelector(".timeline-key")?.textContent === "Pick 75")!;
    expect(targetPick).toBeTruthy();
    const screenYBefore = beforeView.y + targetPick.offsetTop * beforeView.scale;

    await wheel(-600);
    await drainFrames();

    const afterView = parseTransform(sheet().style.transform);
    const targetPickAfter = [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")].find((el) => el.querySelector(".timeline-key")?.textContent === "Pick 75")!;
    expect(targetPickAfter).toBeTruthy();
    const screenYAfter = afterView.y + targetPickAfter.offsetTop * afterView.scale;
    expect(Math.abs((screenYAfter - screenYBefore) - 600)).toBeLessThan(50);
  });

  it("does not overshoot the top padding when scrolling up to slot 0 with overestimated heights", async () => {
    pickHeight = 200;
    entriesData = Array.from({ length: 120 }, (_, i) => makePick(i, Math.floor(i / 10), (i % 10) * 5, { said: "x".repeat(220) }));
    await renderPane({ botId: "bot-overshoot-top" });
    await drainFrames();

    let maxY = -Infinity;
    for (let i = 0; i < 40; i++) {
      await wheel(-600);
      await drainFrames();
      const v = parseTransform(sheet().style.transform);
      if (v.y > maxY) maxY = v.y;
      if (host.querySelector('[data-slot="0"]')) break;
    }
    expect(maxY).toBeLessThanOrEqual(44.5);
  });

  it("lands at the newest card when clicking Newest without reduced motion", async () => {
    pickHeight = 340;
    entriesData = makePicks(200, 10);
    reduceMotion = true;
    await renderPane({ botId: "bot-glide-newest" });
    await drainFrames();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-end="oldest"]')!.click(); });
    await drainFrames();

    reduceMotion = false;
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-end="newest"]')!.click(); });
    await drainFrames(60, 20);
    const keys = [...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((e) => e.textContent);
    expect(keys).toContain("Pick 199");
  });

  it("keeps phone results together with their pick across project changes", async () => {
    isPhone = true;
    boxW = 390;
    boxH = 844;
    entriesData = makePicks(80, 5).map((row, i) => ({ ...row, expect: "It fits", project: i % 2 ? "other" : "" }));
    await renderPane({ botId: "bot-phone-scope" });
    await drainFrames();
    const scope = [...host.querySelectorAll<HTMLButtonElement>(".timeline-scope button")];
    const last = () => [...host.querySelectorAll("[data-timeline-pick]")].at(-1)!;
    expect(last().querySelector("[data-result]")).toBeTruthy();
    await act(async () => { scope[1]!.click(); });
    await drainFrames();
    expect(last().textContent).toContain("Pick 79");
    expect(last().querySelector("[data-result]")).toBeNull();
    await act(async () => { scope[0]!.click(); });
    await drainFrames();
    expect(last().querySelector("[data-result]")).toBeTruthy();
  });

  it("mounts a newly arriving pick at newest once ResizeObserver fires on sheet growth", async () => {
    entriesData = makePicks(80, 10);
    await renderPane({ botId: "bot-live-ro" });
    await drainFrames();
    entriesData = [...entriesData, makePick(80, 8, 5)];
    await act(async () => { noteMemorySnapshot(); });
    await fireResize();
    await drainFrames();
    expect([...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((e) => e.textContent)).toContain("Pick 80");
  });

  it.each([40, 200])("shows the newest picks first and keeps them in place while the rest of %i comes in", async (count) => {
    entriesData = makePicks(count);
    let rest = () => {};
    const read = new Promise<void>((resolve) => { rest = resolve; });
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).endsWith("?newest")) return Response.json({ entries: entriesData.slice(-16), more: true });
      await read;
      return Response.json({ entries: entriesData });
    });
    await renderPane({ botId: `bot-first-${count}` });
    await drainFrames();
    const pane = host.querySelector(".timeline-pane")!;
    const at = (key: string) => {
      const { y, scale } = parseTransform(sheet().style.transform);
      return y + [...host.querySelectorAll<HTMLElement>("[data-timeline-pick]")].find((el) => el.querySelector(".timeline-key")?.textContent === key)!.offsetTop * scale;
    };
    await wheel(-1500);
    await drainFrames();
    const before = at(`Pick ${count - 8}`);
    expect(pane.getAttribute("aria-busy")).toBe("true");

    await act(async () => { rest(); });
    await drainFrames();
    expect(at(`Pick ${count - 8}`)).toBeCloseTo(before, 0);
    expect(pane.getAttribute("aria-busy")).toBeNull();
  });

  it.each([[40, false], [200, false], [200, true]])("ends at the oldest of %i when Oldest was tapped before all came in, unless the person moved since: %s", async (count, moved) => {
    entriesData = makePicks(count);
    let rest = () => {};
    const read = new Promise<void>((resolve) => { rest = resolve; });
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).endsWith("?newest")) return Response.json({ entries: entriesData.slice(-16), more: true });
      await read;
      return Response.json({ entries: entriesData });
    });
    await renderPane({ botId: `bot-oldest-${count}-${moved}` });
    await drainFrames();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-end="oldest"]')!.click(); });
    await drainFrames(60, 20);
    if (moved) await wheel(40);
    await act(async () => { rest(); });
    await drainFrames(60, 20);
    const keys = [...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((e) => e.textContent);
    expect(keys.includes("Pick 0") && parseTransform(sheet().style.transform).y > -100).toBe(!moved);
  });

  it("says it is loading when a search finds nothing in the newest picks yet", async () => {
    entriesData = makePicks(40);
    vi.stubGlobal("fetch", (url: string) => String(url).endsWith("?newest") ? Promise.resolve(Response.json({ entries: entriesData.slice(-16), more: true })) : new Promise(() => {}));
    await renderPane({ botId: "bot-first-search" });
    const input = host.querySelector<HTMLInputElement>(".timeline-search input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Pick 7");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector(".show-media-empty")?.textContent).toBe("Loading…");
  });

  it("keeps the view steady when a new pick arrives while scrolled to the middle", async () => {
    entriesData = makePicks(100, 10);
    await renderPane({ botId: "bot-mid-arrive" });
    await drainFrames();

    await wheel(-8000);
    await drainFrames();
    const viewBefore = parseTransform(sheet().style.transform);

    entriesData = [...entriesData, makePick(100, 10, 5)];
    await act(async () => { noteMemorySnapshot(); });
    await fireResize();
    await drainFrames();

    expect(parseTransform(sheet().style.transform).y).toBeCloseTo(viewBefore.y, 1);
  });

  it("keeps view position and redraws route ink when opening and closing a fold in a windowed day", async () => {
    entriesData = makePicks(100, 10, [50]);
    await renderPane({ botId: "bot-fold" });
    await drainFrames();

    await wheel(-9500);
    await drainFrames();
    const chip = host.querySelector<HTMLButtonElement>("[data-timeline-replaced]")!;
    expect(chip).toBeTruthy();
    const viewBefore = parseTransform(sheet().style.transform);

    await act(async () => { chip.click(); });
    await drainFrames();
    expect(host.querySelectorAll("[data-old]").length).toBe(1);
    expect(host.querySelectorAll('.timeline-ink path[data-ink="route"]').length).toBe(1);
    expect(parseTransform(sheet().style.transform).y).toBeCloseTo(viewBefore.y, 1);

    await act(async () => { chip.click(); });
    await drainFrames();
    expect(host.querySelectorAll("[data-old]").length).toBe(0);
    expect(host.querySelectorAll('.timeline-ink path[data-ink="route"]').length).toBe(0);
    expect(parseTransform(sheet().style.transform).y).toBeCloseTo(viewBefore.y, 1);
  });

  it("keeps viewport covered and ink links joined when zooming with Ctrl+wheel and two-finger pinch", async () => {
    entriesData = makePicks(120, 10);
    await renderPane({ botId: "bot-zoom-picks" });
    await drainFrames();

    await wheel(-10000);
    await drainFrames();
    for (let i = 0; i < 10; i++) await wheel(-120, { ctrlKey: true, clientX: 200, clientY: 200 });
    await wheel(-4000);
    await drainFrames();
    const countIn = host.querySelectorAll("[data-timeline-pick]").length;

    for (let i = 0; i < 20; i++) await wheel(120, { ctrlKey: true, clientX: 200, clientY: 200 });
    await drainFrames();
    const countOut = host.querySelectorAll("[data-timeline-pick]").length;
    expect(countOut).toBeGreaterThan(countIn);
    expect(host.querySelectorAll('.timeline-ink path[data-ink="link"]').length).toBe(countOut - 1);

    await pointer("pointerdown", 100, 200, { pointerType: "touch", pointerId: 1 });
    await pointer("pointerdown", 200, 200, { pointerType: "touch", pointerId: 2 });
    await pointer("pointermove", 350, 200, { pointerType: "touch", pointerId: 2 });
    await pointer("pointerup", 350, 200, { pointerType: "touch", pointerId: 2 });
    await pointer("pointerup", 100, 200, { pointerType: "touch", pointerId: 1 });
    await drainFrames();
    const afterPinch = host.querySelectorAll("[data-timeline-pick]").length;
    expect(host.querySelectorAll('.timeline-ink path[data-ink="link"]').length).toBe(afterPinch - 1);
  });

  it("shows matches outside the mounted window during search and restores a bounded newest window on clear", async () => {
    entriesData = makePicks(150, 10);
    await renderPane({ botId: "bot-search-large" });
    await drainFrames();

    const input = host.querySelector<HTMLInputElement>(".timeline-search input")!;
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await type("Pick 2");
    await drainFrames();
    expect([...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((e) => e.textContent)).toContain("Pick 2");

    await type("Choice 1");
    await drainFrames();
    expect(host.querySelectorAll("[data-timeline-pick]").length).toBeLessThanOrEqual(40);
    expect([...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((e) => e.textContent)).toContain("Pick 149");

    await type("");
    await drainFrames();
    expect(host.querySelectorAll("[data-timeline-pick]").length).toBeLessThanOrEqual(40);
    expect([...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((e) => e.textContent)).toContain("Pick 149");
  });

  it("expands the window on pane resize or maximize and resets on bot switch", async () => {
    entriesData = makePicks(120, 10);
    await renderPane({ key: "bot-a", botId: "bot-a" });
    await drainFrames();

    await wheel(-10000);
    await drainFrames();
    const countBefore = host.querySelectorAll("[data-timeline-pick]").length;

    boxW = 1400;
    boxH = 2200;
    await renderPane({ key: "bot-a", botId: "bot-a", maximized: true });
    await fireResize();
    await drainFrames();
    expect(host.querySelectorAll("[data-timeline-pick]").length).toBeGreaterThan(countBefore);

    boxW = 468;
    boxH = 847;
    entriesData = makePicks(60, 10);
    await renderPane({ key: "bot-b", botId: "bot-b" });
    await drainFrames();
    const keys = [...host.querySelectorAll("[data-timeline-pick] .timeline-key")].map((e) => e.textContent);
    expect(keys).toContain("Pick 59");
    expect(keys).not.toContain("Pick 119");
  });

  it("cleans up observers, listeners, and pending animation frames on unmount", async () => {
    let roDisconnected = 0;
    let moDisconnected = 0;
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() { roDisconnected += 1; }
    });
    const OrigMO = window.MutationObserver;
    vi.stubGlobal("MutationObserver", class extends OrigMO {
      override disconnect() { moDisconnected += 1; super.disconnect(); }
    });

    entriesData = makePicks(100, 10);
    await renderPane({ botId: "bot-cleanup" });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-end="oldest"]')!.click(); });
    expect(frames.size).toBeGreaterThan(0);

    await act(async () => { root.unmount(); });
    expect(roDisconnected).toBeGreaterThan(0);
    expect(moDisconnected).toBeGreaterThan(0);
    expect(frames.size).toBe(0);
    root = createRoot(host);
  });

  it("renders Korean labels and redraws ink on data-skin changes for a windowed timeline", async () => {
    localStorage.setItem("omb-locale", "ko");
    entriesData = makePicks(80, 10);
    await renderPane({ botId: "bot-ko-skin" });
    await drainFrames();

    expect(host.querySelector<HTMLInputElement>(".timeline-search input")!.placeholder).toBe("선택과 내 말 검색");
    expect(host.querySelector('[data-end="oldest"]')!.textContent).toBeTruthy();
    expect(host.querySelector('[data-end="newest"]')!.textContent).toBeTruthy();

    const sheetEl = sheet();
    const spy = vi.spyOn(sheetEl, "querySelectorAll");
    await new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => { observer.disconnect(); resolve(); });
      observer.observe(document.documentElement, { attributeFilter: ["data-skin"] });
      document.documentElement.setAttribute("data-skin", "paper");
    });
    expect(spy).toHaveBeenCalled();
    document.documentElement.removeAttribute("data-skin");
  });

  it("keeps a 48-item timeline non-virtualized and mounts every pick", async () => {
    entriesData = makePicks(48, 10);
    await renderPane({ botId: "bot-small-48" });
    await drainFrames();
    expect(host.querySelectorAll("[data-timeline-pick]").length).toBe(48);
    expect(host.querySelectorAll(".timeline-spacer").length).toBe(0);
  });
});
