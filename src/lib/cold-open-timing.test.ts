import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { COLD_OPEN_TIMEOUT_MS, createColdOpenTiming, withoutClickTime, type ColdOpenPage } from "./cold-open-timing";

const ORIGIN = 1_800_000_000_000;

const navigation = {
  fetchStart: 3.4,
  connectStart: 10,
  connectEnd: 120,
  secureConnectionStart: 40,
  requestStart: 121,
  responseStart: 300,
  responseEnd: 310,
  domInteractive: 900,
  domContentLoadedEventEnd: 950.6,
};

const paints = [
  { name: "first-paint", startTime: 700.2 },
  { name: "first-contentful-paint", startTime: 1400.7 },
];

const hidden = { connectStart: 0, connectEnd: 0, requestStart: 0, responseStart: 0, decodedBodySize: 0, nextHopProtocol: "" };

const resources = [
  { name: "https://home.example/assets/index-DNyEQLOj.js", startTime: 320, responseEnd: 800, transferSize: 0, encodedBodySize: 376156, ...hidden },
  { name: "https://home.example/assets/index-a1M9JH_P.css", startTime: 320, responseEnd: 500, transferSize: 29059, encodedBodySize: 28759, ...hidden },
  {
    name: "https://home.example/api/bots?messages=200",
    startTime: 1600.4,
    responseEnd: 2400.5,
    transferSize: 285111,
    encodedBodySize: 284811,
    connectStart: 1600.4,
    connectEnd: 1600.4,
    requestStart: 1610.6,
    responseStart: 2300.2,
    decodedBodySize: 900000,
    nextHopProtocol: "h2",
  },
  { name: "https://home.example/api/bots/b1/tasks/t-new", startTime: 1500, responseEnd: 2600, transferSize: 900, encodedBodySize: 600, ...hidden },
  {
    name: "https://home.example/api/bots/b1/terminal?sessionId=s1",
    startTime: 5100.4,
    responseEnd: 12700.9,
    transferSize: 4200,
    encodedBodySize: 3900,
    connectStart: 5100.4,
    connectEnd: 5100.4,
    requestStart: 5120.2,
    responseStart: 12600.5,
    decodedBodySize: 9000,
    nextHopProtocol: "h2",
  },
  { name: "https://home.example/api/bots/b1/terminal?sessionId=s2", startTime: 5100.8, responseEnd: 9000.2, transferSize: 7000, encodedBodySize: 6500, ...hidden },
  { name: "https://home.example/api/bots/b1/terminal", startTime: 5100.6, responseEnd: 8000.4, transferSize: 5000, encodedBodySize: 4500, ...hidden },
];

const checkIn = {
  name: "https://home.example/api/phone-seen",
  startTime: 60_020.4,
  responseEnd: 75_600,
  transferSize: 300,
  encodedBodySize: 11,
  connectStart: 60_021,
  connectEnd: 75_440.2,
  requestStart: 75_453,
  responseStart: 75_590,
  decodedBodySize: 11,
  nextHopProtocol: "h2",
};

const USER_AGENT = "Mozilla/5.0 (Linux; Android 14; SM-S928N) SamsungBrowser/27.0";

function fakePage(href: string, navType: NavigationTimingType = "navigate", extra: { nav?: object; userAgent?: string; checksIn?: boolean } = {}) {
  const sent: any[] = [];
  const paintsQueued: Array<() => void> = [];
  let observed: (entry: (typeof resources)[number]) => void = () => {};
  let now = 0;
  let url = href;
  const page: ColdOpenPage = {
    href,
    timeOrigin: ORIGIN,
    now: () => now,
    clock: () => ORIGIN + now,
    navigation: () => ({ ...navigation, ...extra.nav, type: navType }),
    paints: () => paints,
    resources: () => resources,
    observeResources: (seen) => (observed = seen),
    checksIn: extra.checksIn ?? false,
    replaceUrl: (next) => (url = next),
    standalone: () => true,
    visibility: () => "visible",
    build: () => "index-DNyEQLOj.js",
    userAgent: extra.userAgent ?? USER_AGENT,
    randomId: () => "0123456789abcdef",
    afterPaint: (done) => paintsQueued.push(done),
    send: (body) => sent.push(JSON.parse(body)),
  };
  return {
    page,
    sent,
    url: () => url,
    at: (ms: number) => (now = ms),
    paint: () => paintsQueued.splice(0).forEach((done) => done()),
    land: (entry: (typeof resources)[number]) => observed(entry),
    expire: () => vi.advanceTimersByTime(COLD_OPEN_TIMEOUT_MS),
  };
}

const createFake = (href = "https://home.example/remote") => fakePage(href, "reload");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cold-open timing", () => {
  it("starts desktop paint reporting through the browser entry point", async () => {
    vi.resetModules();
    const timing = await import("./cold-open-timing");
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => ({}));
    class Navigation { type = "navigate"; }
    vi.stubGlobal("window", { ogb: {}, location: { href: "http://localhost/" }, matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("document", { visibilityState: "visible", querySelector: () => null, addEventListener: () => {} });
    vi.stubGlobal("navigator", { userAgent: "desktop fixture" });
    vi.stubGlobal("PerformanceNavigationTiming", Navigation);
    vi.stubGlobal("performance", { timeOrigin: ORIGIN, now: () => 100, getEntriesByType: (type: string) => type === "navigation" ? [new Navigation()] : [] });
    vi.stubGlobal("requestAnimationFrame", (done: () => void) => done());
    vi.stubGlobal("fetch", fetch);
    try {
      timing.startColdOpenTiming();
      timing.noteChatShown("t1");
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledOnce();
      expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toMatchObject({ desktop: true, chatPaint: 100 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("records a resumed phone page from its return to the first paint after hello", () => {
    const fake = fakePage("https://home.example/remote", "reload");
    const timing = createColdOpenTiming(fake.page);
    timing.visibility(true);
    fake.at(60_000);
    timing.visibility(false);
    expect(timing.streamId()).toBe("0123456789abcdef");
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent).toEqual([]);
    fake.at(60_010);
    timing.sse("created");
    fake.at(63_000);
    timing.sse("open");
    timing.mark("sseOpen");
    fake.at(63_010);
    timing.mark("hello");
    fake.paint();
    expect(fake.sent).toEqual([]);
    timing.resumeCurrent();
    fake.at(63_030);
    fake.paint();
    expect(fake.sent).toEqual([
      expect.objectContaining({ label: "resume", hiddenMs: 60_000, sseOpen: 3_000, hello: 3_010, chatPaint: 3_030, sse: { created: 10, open: 3_000, errors: 0 } }),
    ]);
    expect(fake.sent[0].nav).toBeUndefined();
  });

  it("times a plain return by its check-in, with no alert showing", () => {
    const fake = fakePage("https://home.example/remote", "reload", { checksIn: true });
    const timing = createColdOpenTiming(fake.page);
    timing.visibility(true);
    fake.at(60_000);
    timing.visibility(false);
    fake.land({ ...checkIn, startTime: 59_000, responseEnd: 60_100 });
    fake.land(checkIn);
    timing.resumeCurrent();
    fake.at(75_700);
    fake.paint();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].bots).toBeUndefined();
    expect(fake.sent[0].ping).toEqual({
      start: 20,
      end: 15_600,
      transferSize: 300,
      encodedBodySize: 11,
      connectStart: 21,
      connectEnd: 15_440,
      requestStart: 15_453,
      responseStart: 15_590,
      decodedBodySize: 11,
      nextHopProtocol: "h2",
    });
  });

  it("waits for a check-in that answers after the paint", () => {
    const fake = fakePage("https://home.example/remote", "reload", { checksIn: true });
    const timing = createColdOpenTiming(fake.page);
    timing.visibility(true);
    fake.at(60_000);
    timing.visibility(false);
    fake.at(60_200);
    timing.mark("hello");
    timing.resumeCurrent();
    fake.at(60_210);
    fake.paint();
    expect(fake.sent).toEqual([]);
    fake.at(60_240);
    fake.land({ ...checkIn, responseEnd: 60_240 });
    expect(fake.sent).toEqual([expect.objectContaining({ label: "resume", hello: 200, chatPaint: 210, ping: expect.objectContaining({ end: 240 }) })]);
    expect(fake.sent[0].pingMissing).toBeUndefined();
  });

  it("keeps timing returns once the browser's resource list is full", () => {
    const full = Array.from({ length: 250 }, (_, i) => ({ ...resources[0], startTime: i }));
    const fake = fakePage("https://home.example/remote", "reload", { checksIn: true });
    const timing = createColdOpenTiming({ ...fake.page, resources: () => full });
    let at = 0;
    for (let i = 0; i < 30; i++) {
      timing.visibility(true);
      at += 60_000;
      fake.at(at);
      timing.visibility(false);
      fake.land({ ...checkIn, startTime: at + 20, responseEnd: at + 90 });
      timing.resumeCurrent();
      fake.at(at + 100);
      fake.paint();
    }
    expect(fake.sent).toHaveLength(30);
    expect(fake.sent.every((record) => record.ping?.end === 90)).toBe(true);
  });

  it("names why a return has no check-in timing", () => {
    const cut = fakePage("https://home.example/remote", "reload", { checksIn: true });
    const waiting = createColdOpenTiming(cut.page);
    waiting.visibility(true);
    cut.at(5_000);
    waiting.visibility(false);
    waiting.resumeCurrent();
    cut.at(5_050);
    cut.paint();
    expect(cut.sent).toEqual([]);
    cut.expire();
    expect(cut.sent).toEqual([expect.objectContaining({ label: "resume", chatPaint: 50, pingMissing: "cut" })]);
    const quiet = fakePage("http://127.0.0.1:8799/", "reload");
    const local = createColdOpenTiming(quiet.page);
    local.visibility(true);
    quiet.at(5_000);
    local.visibility(false);
    local.resumeCurrent();
    quiet.paint();
    expect(quiet.sent).toEqual([expect.objectContaining({ label: "resume", pingMissing: "none" })]);
  });

  it("sends a resume whose link never came back, without its hello", () => {
    const fake = fakePage("https://home.example/remote", "reload");
    const timing = createColdOpenTiming(fake.page);
    timing.visibility(true);
    fake.at(5_000);
    timing.visibility(false);
    fake.expire();
    expect(fake.sent[0]).toMatchObject({ label: "resume", hiddenMs: 5_000 });
    expect(fake.sent[0].hello).toBeUndefined();
  });

  it("leaves a first open still measuring alone when the page comes back", () => {
    const fake = fakePage("https://home.example/remote");
    const timing = createColdOpenTiming(fake.page);
    timing.visibility(true);
    fake.at(900);
    timing.visibility(false);
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent).toEqual([expect.objectContaining({ label: "open", chatPaint: 900 })]);
  });

  it("records no resume on the desktop app", () => {
    const fake = fakePage("http://127.0.0.1:8799/", "reload");
    const timing = createColdOpenTiming({ ...fake.page, desktop: true });
    timing.visibility(true);
    timing.visibility(false);
    fake.expire();
    expect(fake.sent).toEqual([]);
  });

  it("identifies a desktop's first hydrated chat", () => {
    const fake = fakePage("http://127.0.0.1:8799/");
    const timing = createColdOpenTiming({ ...fake.page, desktop: true });
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent[0]).toMatchObject({ desktop: true, label: "open", chatPaint: 0 });
  });

  it("records a notification open from the tap to the target chat's paint", () => {
    const fake = fakePage("https://home.example/?bot=b1&thread=t-new&t0=1799999998000");
    const timing = createColdOpenTiming(fake.page);
    expect(fake.url()).toBe("/?bot=b1&thread=t-new");
    fake.at(1200.4);
    timing.mark("mount");
    fake.at(1500);
    timing.mark("sseOpen");
    fake.at(1590);
    timing.mark("hello");
    fake.at(1700);
    timing.mark("hello");
    timing.chatShown("t-old");
    fake.paint();
    expect(fake.sent).toEqual([]);
    timing.chatShown("t-new");
    timing.chatShown("t-new");
    fake.at(2700.6);
    fake.paint();
    fake.expire();
    expect(fake.sent).toEqual([
      {
        openId: "0123456789abcdef",
        label: "notification",
        t0: -2000,
        nav: {
          fetchStart: 3,
          connectStart: 10,
          connectEnd: 120,
          secureConnectionStart: 40,
          requestStart: 121,
          responseStart: 300,
          responseEnd: 310,
          domInteractive: 900,
          domContentLoadedEventEnd: 951,
        },
        firstPaint: 700,
        firstContentfulPaint: 1401,
        mount: 1200,
        sseOpen: 1500,
        hello: 1590,
        bots: {
          start: 1600,
          end: 2401,
          transferSize: 285111,
          encodedBodySize: 284811,
          connectStart: 1600,
          connectEnd: 1600,
          requestStart: 1611,
          responseStart: 2300,
          decodedBodySize: 900000,
          nextHopProtocol: "h2",
        },
        taskSwitch: { start: 1500, end: 2600, transferSize: 900, encodedBodySize: 600 },
        chatPaint: 2701,
        jsCached: true,
        cssCached: false,
        navigationType: "navigate",
        displayMode: "standalone",
        visibility: "visible",
        build: "index-DNyEQLOj.js",
        userAgent: "Mozilla/5.0 (Linux; Android 14; SM-S928N) SamsungBrowser/27.0",
      },
    ]);
  });

  it("keeps a bots field the browser hides at 0", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming({ ...fake.page, resources: () => [{ ...resources[2], ...hidden }] });
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent[0].bots).toMatchObject({ requestStart: 0, responseStart: 0, decodedBodySize: 0, nextHopProtocol: "" });
  });

  it("records the first stream's creation, errors before its first open, and that open", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming(fake.page);
    expect(timing.streamId()).toBe("0123456789abcdef");
    fake.at(300.4);
    timing.sse("created");
    expect(timing.streamId()).toBeUndefined();
    fake.at(900);
    timing.sse("error");
    fake.at(1400.2);
    timing.sse("error");
    timing.sse("created");
    fake.at(2000);
    timing.sse("open");
    fake.at(2500);
    timing.sse("error");
    timing.sse("open");
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent[0].sse).toEqual({ created: 300, open: 2000, errors: 2, lastError: 1400 });
  });

  it("records a stream that never opened without an open time", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming(fake.page);
    fake.at(300);
    timing.sse("created");
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent[0].sse).toEqual({ created: 300, errors: 0 });
  });

  it("omits the stream when none was created", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming(fake.page);
    timing.sse("error");
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent[0]).not.toHaveProperty("sse");
  });

  it("hands the first bots request its id once", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming(fake.page);
    expect(timing.botsHeader()).toEqual({ "x-cold-open": "0123456789abcdef" });
    expect(timing.botsHeader()).toEqual({});
    const warm = fakePage("https://home.example/", "reload");
    const warmTiming = createColdOpenTiming(warm.page);
    warmTiming.warm(ORIGIN + 1, "t1");
    expect(warmTiming.botsHeader()).toEqual({});
    expect(warmTiming.streamId()).toBeUndefined();
  });

  it("records whether a saved chat loaded and when it first painted", () => {
    const fake = fakePage("https://home.example/?bot=b1&thread=t-new");
    const timing = createColdOpenTiming(fake.page);
    timing.cacheLoaded(true);
    timing.cacheLoaded(false);
    timing.cacheShown(undefined);
    timing.cacheShown("t-old");
    fake.at(500);
    timing.cacheShown("t-new");
    timing.cacheShown("t-new");
    fake.at(520.4);
    fake.paint();
    fake.at(900);
    timing.cacheShown("t-new");
    fake.paint();
    timing.chatShown("t-new");
    fake.paint();
    expect(fake.sent[0].cache).toEqual({ hit: true, paint: 520 });
  });

  it("records a missed cache without a paint and omits an unasked one", () => {
    const missed = fakePage("https://home.example/");
    const timing = createColdOpenTiming(missed.page);
    timing.cacheLoaded(false);
    timing.cacheShown("t1");
    missed.paint();
    timing.chatShown("t1");
    missed.paint();
    expect(missed.sent[0].cache).toEqual({ hit: false });
    const asked = fakePage("https://home.example/");
    const bare = createColdOpenTiming(asked.page);
    bare.cacheShown("t1");
    bare.chatShown("t1");
    asked.paint();
    expect(asked.sent[0]).not.toHaveProperty("cache");
  });

  it("labels a plain launch as open and takes whichever chat paints", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming(fake.page);
    expect(fake.url()).toBe("https://home.example/");
    timing.chatShown(undefined);
    timing.chatShown("t-any");
    fake.paint();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ label: "open", navigationType: "navigate" });
    expect(fake.sent[0]).not.toHaveProperty("t0");
  });

  it("skips a reload with no tap", () => {
    const fake = fakePage("https://home.example/", "reload");
    const timing = createColdOpenTiming(fake.page);
    timing.chatShown("t-any");
    fake.paint();
    fake.expire();
    expect(fake.sent).toEqual([]);
  });

  it("sends what it reached after 30 s, once", () => {
    const fake = fakePage("https://home.example/?t0=1800000000500");
    const timing = createColdOpenTiming(fake.page);
    fake.at(900);
    timing.mark("mount");
    fake.expire();
    fake.expire();
    timing.chatShown("t-late");
    fake.paint();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ label: "notification", t0: 500, mount: 900 });
    expect(fake.sent[0]).not.toHaveProperty("chatPaint");
    expect(fake.sent[0]).not.toHaveProperty("hello");
  });

  it("records a warm tap with its tap time and the target chat's paint only", () => {
    const fake = fakePage("https://home.example/", "reload");
    const timing = createColdOpenTiming(fake.page);
    timing.warm(Number(undefined), "t-new");
    timing.chatShown("t-new");
    fake.paint();
    expect(fake.sent).toEqual([]);
    fake.at(60_000);
    timing.warm(ORIGIN + 59_950, "t-new");
    timing.mark("hello");
    timing.chatShown("t-other");
    fake.paint();
    expect(fake.sent).toEqual([]);
    timing.chatShown("t-new");
    fake.at(60_210);
    fake.paint();
    expect(fake.sent).toEqual([
      {
        label: "warm",
        t0: 59_950,
        chatPaint: 60_210,
        displayMode: "standalone",
        visibility: "visible",
        build: "index-DNyEQLOj.js",
        userAgent: USER_AGENT,
      },
    ]);
  });

  it.each([
    { worker: "old", query: "?bot=b1&thread=t-new", label: "open" },
    { worker: "new", query: `?bot=b1&thread=t-new&t0=${ORIGIN - 100}`, label: "notification" },
  ])("waits for the target chat's delayed switch when an $worker worker opened it", ({ query, label }) => {
    const fake = fakePage(`https://home.example/${query}`);
    const timing = createColdOpenTiming(fake.page);
    fake.at(2100);
    timing.chatShown("t-other");
    fake.paint();
    expect(fake.sent).toEqual([]);
    fake.at(6000);
    timing.chatShown("t-new");
    fake.paint();
    fake.expire();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ label, navigationType: "navigate", chatPaint: 6000 });
  });

  it("still takes any chat on a plain navigation whose address names no thread", () => {
    const fake = fakePage("https://home.example/?bot=b1");
    const timing = createColdOpenTiming(fake.page);
    timing.chatShown("t-other");
    fake.paint();
    expect(fake.sent).toHaveLength(1);
  });

  it("drops a pending open when a warm tap arrives and sends only the warm record", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming(fake.page);
    fake.at(59_000);
    timing.warm(ORIGIN + 58_900, "t-new");
    timing.chatShown("t-old");
    fake.paint();
    expect(fake.sent).toEqual([]);
    fake.at(59_400);
    timing.chatShown("t-new");
    fake.paint();
    fake.expire();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ label: "warm", t0: 58_900, chatPaint: 59_400 });
  });

  it("lets a newer warm tap replace an older one", () => {
    const fake = fakePage("https://home.example/", "reload");
    const timing = createColdOpenTiming(fake.page);
    fake.at(60_000);
    timing.warm(ORIGIN + 59_900, "t-a");
    timing.warm(ORIGIN + 59_950, "t-b");
    timing.chatShown("t-a");
    fake.paint();
    expect(fake.sent).toEqual([]);
    timing.chatShown("t-b");
    fake.paint();
    fake.expire();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ label: "warm", t0: 59_950 });
  });

  it("drops a measurement already waiting on its frame when a warm tap supersedes it", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming(fake.page);
    timing.chatShown("t-old");
    timing.warm(ORIGIN + 1, "t-new");
    fake.paint();
    expect(fake.sent).toEqual([]);
  });

  it("leaves a pending record alone for a tap with no usable time", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming(fake.page);
    timing.warm(Number(undefined), "t-new");
    timing.chatShown("t-old");
    fake.paint();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ label: "open" });
  });

  it("omits a navigation field the browser left undefined", () => {
    const fake = fakePage("https://home.example/", "navigate", { nav: { secureConnectionStart: undefined, domInteractive: Number.NaN } });
    const timing = createColdOpenTiming(fake.page);
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent[0].nav).not.toHaveProperty("secureConnectionStart");
    expect(fake.sent[0].nav).not.toHaveProperty("domInteractive");
    expect(fake.sent[0].nav).toMatchObject({ fetchStart: 3, responseEnd: 310 });
    expect(Object.values(fake.sent[0].nav)).not.toContain(null);
  });

  it("cuts the user agent to the server's limit", () => {
    const fake = fakePage("https://home.example/", "navigate", { userAgent: `Mozilla/5.0 ${"x".repeat(600)}` });
    const timing = createColdOpenTiming(fake.page);
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent[0].userAgent).toHaveLength(512);
    expect(fake.sent[0].userAgent.startsWith("Mozilla/5.0 xxx")).toBe(true);
  });

  it("keeps the rest of the address when it strips the tap time", () => {
    expect(withoutClickTime("https://home.example/?bot=b1&t0=5&thread=t1#x")).toBe("/?bot=b1&thread=t1#x");
    expect(withoutClickTime("https://home.example/?t0=5")).toBe("/");
    expect(withoutClickTime("https://home.example/?bot=b1&thread=t1")).toBeNull();
  });

  it("records a terminal open from the tap to the first read's paint, and how soon after a resume", () => {
    const fake = createFake();
    const timing = createColdOpenTiming(fake.page);
    fake.at(1_000);
    timing.visibility(true);
    fake.at(4_000);
    timing.visibility(false);
    fake.at(5_000);
    timing.terminalOpened();
    fake.at(5_100);
    timing.terminalFetching();
    fake.at(9_000);
    timing.terminalFetching();
    fake.at(12_800);
    timing.terminalShown();
    fake.at(12_850);
    fake.paint();
    timing.terminalShown();
    fake.paint();
    expect(fake.sent).toEqual([
      {
        label: "terminal",
        hiddenMs: 3_000,
        terminal: {
          tap: 5_000,
          fetchStart: 5_100,
          read: { start: 5_100, end: 12_701, transferSize: 4_200, encodedBodySize: 3_900, connectStart: 5_100, connectEnd: 5_100, requestStart: 5_120, responseStart: 12_601, decodedBodySize: 9_000, nextHopProtocol: "h2" },
          paint: 12_850,
          sinceResume: 1_000,
        },
        displayMode: "standalone",
        visibility: "visible",
        build: "index-DNyEQLOj.js",
        userAgent: USER_AGENT,
      },
    ]);
  });

  it("sends a terminal open whose read never came back after 30 s, without a paint, and never its address", () => {
    const fake = createFake();
    const timing = createColdOpenTiming(fake.page);
    fake.at(5_900);
    timing.terminalOpened();
    fake.at(6_000);
    timing.terminalFetching();
    fake.expire();
    fake.expire();
    expect(fake.sent).toEqual([
      { label: "terminal", terminal: { tap: 5_900, fetchStart: 6_000 }, displayMode: "standalone", visibility: "visible", build: "index-DNyEQLOj.js", userAgent: USER_AGENT },
    ]);
    expect(JSON.stringify(fake.sent)).not.toMatch(/b1|s1|terminal\?/);
  });

  it("sends a terminal open still waiting on its read when the terminal opens again", () => {
    const fake = createFake();
    const timing = createColdOpenTiming(fake.page);
    fake.at(5_000);
    timing.terminalOpened();
    fake.at(5_100);
    timing.terminalFetching();
    fake.at(8_000);
    timing.terminalOpened();
    timing.terminalFetching();
    fake.at(8_200);
    timing.terminalShown();
    fake.paint();
    expect(fake.sent.map((sent) => [sent.terminal?.tap, sent.terminal?.paint])).toEqual([[5_000, undefined], [8_000, 8_200]]);
  });

  it("finishes a worker open on that worker's read and times that read, not an earlier pane's", () => {
    const fake = createFake();
    const timing = createColdOpenTiming(fake.page);
    fake.at(5_000);
    timing.terminalOpened("s2");
    fake.at(5_100);
    timing.terminalFetching(undefined);
    timing.terminalFetching("s1");
    timing.terminalShown(undefined);
    timing.terminalShown("s1");
    fake.paint();
    expect(fake.sent).toEqual([]);
    fake.at(5_101);
    timing.terminalFetching("s2");
    fake.at(9_000);
    timing.terminalShown("s2");
    fake.at(9_050);
    fake.paint();
    expect(fake.sent.map((sent) => [sent.terminal?.fetchStart, sent.terminal?.read?.transferSize, sent.terminal?.paint])).toEqual([[5_101, 7_000, 9_050]]);
  });

  it("finishes a Main open on the default pane's read, or on Main's own session id once the roster names it", () => {
    const fake = createFake();
    const timing = createColdOpenTiming(fake.page);
    timing.terminalOpened(null);
    fake.at(5_100);
    timing.terminalFetching("s1");
    timing.terminalShown("s1");
    fake.paint();
    expect(fake.sent).toEqual([]);
    timing.terminalFetching(undefined);
    timing.terminalShown(undefined);
    fake.at(8_000);
    fake.paint();
    expect(fake.sent.map((sent) => [sent.terminal?.read?.transferSize, sent.terminal?.paint])).toEqual([[5_000, 8_000]]);
    timing.terminalOpened("main-id");
    fake.at(8_100);
    timing.terminalFetching(undefined);
    timing.terminalShown(undefined);
    fake.paint();
    expect(fake.sent).toHaveLength(1);
    timing.terminalFetching(undefined, "main-id");
    timing.terminalShown(undefined, "main-id");
    fake.paint();
    expect(fake.sent).toHaveLength(2);
  });

  it("records a desktop terminal open with how it got its shell and no HTTP read", () => {
    const fake = createFake();
    const timing = createColdOpenTiming({ ...fake.page, desktop: true });
    fake.at(5_000);
    timing.terminalOpened(null);
    fake.at(5_010);
    timing.terminalFetching(undefined);
    fake.at(7_400);
    timing.terminalShown(undefined, undefined, "cold");
    fake.at(7_420);
    fake.paint();
    expect(fake.sent).toEqual([
      { desktop: true, label: "terminal", terminal: { tap: 5_000, fetchStart: 5_010, paint: 7_420, start: "cold" }, displayMode: "standalone", visibility: "visible", build: "index-DNyEQLOj.js", userAgent: USER_AGENT },
    ]);
  });

  it("leaves a pending cold open alone while a terminal opens", () => {
    const fake = createFake("https://home.example/?t0=1800000000500");
    const timing = createColdOpenTiming(fake.page);
    timing.terminalOpened();
    timing.terminalFetching();
    timing.terminalShown();
    timing.chatShown("t1");
    fake.paint();
    expect(fake.sent.map((sent) => sent.label)).toEqual(["terminal", "notification"]);
  });

  it("swallows a send that throws", () => {
    const fake = fakePage("https://home.example/");
    const timing = createColdOpenTiming({ ...fake.page, send: () => { throw new Error("offline"); } });
    timing.chatShown("t1");
    expect(() => fake.paint()).not.toThrow();
  });
});
