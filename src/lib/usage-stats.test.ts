import { afterEach, describe, expect, it, vi } from "vitest";
import { statsEventSchema } from "../../shared/usage-stats";
import type { Action, AppState } from "../state/store-types";
import { appSettingsNavigation } from "./settings-chrome";

type Batch = { events: Array<Record<string, unknown>>; ui?: Record<string, unknown>; lang?: string; period?: number };
const POISON = ["C:\\Users\\dana\\secret plan.txt", "dana@example.com", "Dana Kim", "118234567890123456789", "10.0.0.7", "what is my salary"];
const settle = () => new Promise((resolve) => setImmediate(resolve));
const H13 = Date.UTC(2026, 10, 12, 13) / 3_600_000;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

async function page({ capture = true, desktop = false, phone = false, status = 200, reachable = true, period = undefined as number | undefined, remembered = undefined as string | undefined } = {}) {
  const posts: Batch[] = [];
  const inits: RequestInit[] = [];
  const heard = new Map<string, (event?: unknown) => void>();
  const stored = new Map<string, string>(remembered === undefined ? [] : [["omb-stats-capture-period", remembered]]);
  const clock = { now: 0 };
  const state = { capture, status, reachable, period, bare: false, hold: undefined as Promise<void> | undefined, tick: () => {}, longTask: (_list: { getEntries: () => Array<{ duration: number }> }) => {} };
  const document = {
    visibilityState: "visible", documentElement: { dataset: { locale: "ko" } },
    addEventListener: (name: string, run: () => void) => void heard.set(`document.${name}`, run),
  };
  const window = {
    ogb: desktop ? {} : undefined, document,
    requestIdleCallback: (run: () => void) => run(),
    setInterval: (run: () => void) => { state.tick = run; return 1; },
    addEventListener: (name: string, run: (event?: unknown) => void) => void heard.set(name, run),
  };
  const fetched = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/analytics") {
      if (!state.reachable) throw new Error("offline");
      const answer = { ...(state.bare ? {} : { enabled: state.capture }), capture: state.capture, period: state.period };
      await state.hold;
      return { ok: true, status: 200, json: async () => answer };
    }
    posts.push(JSON.parse(String(init?.body)) as Batch);
    inits.push(init!);
    return { ok: state.status === 200, status: state.status };
  });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("fetch", fetched);
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => { run(); return 1; });
  vi.stubGlobal("PerformanceObserver", class { constructor(run: typeof state.longTask) { state.longTask = run; } observe() {} });
  vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  const stats = await import("./usage-stats");
  const ui = { skin: "precision", shape: "soft" };
  // SAFETY: the stub has every window member the module touches.
  stats.startUsageStats(() => ui, () => phone, window as unknown as Window);
  await settle();
  const events = () => posts.flatMap((batch) => batch.events);
  return { stats, posts, inits, heard, stored, clock, state, document, fetched, events, tick: async () => { state.tick(); await settle(); } };
}

describe("anonymous journey on a fake screen", () => {
  it.each([
    "send", "retry", "stop", "question-answer", "install-tile", "engine-install",
    "start-build", "start-point", "start-friend", "start-duo", "start-phone", "start-model", "start-import", "start-close", "engine-signin",
    "setup-continue", "setup-back", "setup-skip", "model-picker-open", "usage-open", "clean-up",
    "update-install", "update-later", "import-memory-add",
  ] as const)("emits %s without the target", async (name) => {
    const { stats, tick, events } = await page({ period: 0 });
    stats.startStatsJourney();
    stats.trackButton(name, POISON[0])("ok");
    await tick();
    expect(events()).toEqual([
      { e: "session", source: "user", c: "browser", seq: 1, t: 0 },
      { e: "action", c: "browser", name, outcome: "ok", attempt: 1, seq: 2, t: 0 },
    ]);
    for (const row of events()) expect(statsEventSchema.safeParse({ ...row, h: 1 }).success).toBe(true);
  });

  it.each([
    [{ type: "interrupt", botId: "bot" }, "stop"],
    [{ type: "interruptGroup", groupId: "room" }, "stop"],
    [{ type: "decideRequest", behavior: "answer", threadId: "thread", requestId: "request", message: POISON[1] }, "question-answer"],
    [{ type: "answerCard", botId: "bot", messageId: "card", answer: POISON[2]! }, "question-answer"],
    [{ type: "answerGroupCard", groupId: "room", messageId: "card", answer: POISON[2]! }, "question-answer"],
    [{ type: "toggleAppSettings", open: true, section: "usage" }, "usage-open"],
  ] as const)("store dispatch %j emits %s", async (action, name) => {
    const { stats, tick, events } = await page({ phone: true, period: 0 });
    const { trackAction } = await import("./usage-stats-actions");
    stats.startStatsJourney();
    // SAFETY: these actions read only the selection and the settings open flag.
    const state = { selectedId: "bot", appSettingsOpen: false } as AppState;
    trackAction(action, state);
    trackAction({ type: "interrupt", botId: "bot", switchThreadId: "thread" }, state);
    await tick();
    const rows = events().filter((row) => row.e === "action");
    expect(rows).toMatchObject([{ name, c: "phone", attempt: 1, seq: 2 }]);
    expect(JSON.stringify(rows)).not.toContain("card");
    expect(JSON.stringify(rows)).not.toContain(POISON[2]);
  });

  it.each(["phone Back", "desktop Settings"])("does not count %s as a second Usage press", async (control) => {
    const phone = control === "phone Back";
    const { stats, events, tick } = await page({ phone, desktop: !phone, period: 0 });
    const { trackAction } = await import("./usage-stats-actions");
    stats.startStatsJourney();
    // SAFETY: navigation and its tracker read only the settings and selection fields supplied here.
    const state = { selectedId: "bot", appSettingsOpen: false, appSettingsSection: "general", appSettingsPage: false } as AppState;
    const navigate = (action: Extract<Action, { type: "toggleAppSettings" }>) => {
      trackAction(action, state);
      Object.assign(state, appSettingsNavigation(state, action));
    };
    navigate({ type: "toggleAppSettings", open: true, section: "usage" });
    if (!phone) navigate({ type: "toggleAppSettings", open: false });
    // Both phone Back and the sidebar's general Settings button omit the destination.
    navigate({ type: "toggleAppSettings", open: true });
    expect(state.appSettingsSection).toBe("general");
    await tick();
    expect(events().filter((row) => row.e === "action")).toMatchObject([{ name: "usage-open", attempt: 1 }]);
  });

  it("orders presses before their answers, caps time and counts repeated targets independently", async () => {
    const { stats, clock, tick, events } = await page({ period: 0 });
    stats.startStatsJourney();
    clock.now = 2999;
    const finish = stats.trackButton("retry", "a");
    stats.trackButton("retry", "b")("cancelled");
    finish("error");
    clock.now = 700_000_000;
    for (let i = 0; i < 10; i++) stats.trackButton("retry", "a");
    await tick();
    expect(events().slice(1, 4)).toMatchObject([
      { t: 2, seq: 2, attempt: 1, outcome: "error" },
      { t: 2, seq: 3, attempt: 1, outcome: "cancelled" },
      { t: 604800, seq: 4, attempt: 2, outcome: "none" },
    ]);
    expect(events().at(-1)).toMatchObject({ seq: 13, attempt: 9 });
  });

  it("starts hidden in the background and requires input for a user return", async () => {
    const { stats, document, heard, events, tick } = await page({ period: 0 });
    document.visibilityState = "hidden";
    stats.startStatsJourney();
    heard.get("keydown")!();
    document.visibilityState = "visible";
    heard.get("document.visibilitychange")!();
    stats.trackUpdater("available");
    await tick();
    expect(events().filter((row) => row.e === "session")).toMatchObject([{ source: "background" }]);
    heard.get("pointerdown")!();
    heard.get("wheel")!();
    stats.trackButton("usage-open");
    await tick();
    expect(events().slice(-2)).toMatchObject([{ e: "session", source: "user", seq: 1 }, { e: "action", seq: 2 }]);
  });

  it("does not count an automatic build reload on a visible phone as a user return", async () => {
    const { stats, heard, events, tick } = await page({ phone: true, period: 0 });
    const { reloadOnce, watchUiBuild } = await import("./stale-build");
    const values = new Map<string, string>();
    const store = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value) };
    vi.stubGlobal("sessionStorage", store);
    Object.assign(window, { sessionStorage: store });
    // An unattended foreground tab reconnects to a PC that just updated.
    stats.startStatsJourney();
    await tick();
    const before = events().length;
    const reload = vi.fn(() => {
      heard.get("pagehide")!({ persisted: false });
      stats.startStatsJourney();
    });
    const watcher = watchUiBuild({
      ownHtml: () => '<script src="/assets/index-old.js"></script>',
      fetchHtml: async () => '<script src="/assets/index-new.js"></script>',
      typing: () => false, visible: () => true, held: () => false, onSettle: () => () => {},
      reload: () => reloadOnce(store, reload),
    });
    expect(await watcher.check()).toBe("stale");
    expect(reload).toHaveBeenCalledOnce();
    await tick();
    const returns = () => events().slice(before).filter((row) => row.e === "session" && row.source === "user");
    expect(returns()).toHaveLength(0);
    heard.get("pointerdown")!();
    await tick();
    expect(returns()).toHaveLength(1);
  });

  it("ends setup at the last step and ignores bfcache and ordinary hiding as closes", async () => {
    const { stats, document, heard, events, tick } = await page({ period: 0 });
    stats.startStatsJourney();
    stats.trackOnboard("welcome");
    stats.trackOnboard("engine");
    stats.trackButton("setup-back");
    document.visibilityState = "hidden";
    heard.get("document.visibilitychange")!();
    heard.get("pagehide")!({ persisted: true });
    expect(events().filter((row) => row.e === "exit")).toEqual([]);
    heard.get("pagehide")!({ persisted: false });
    await tick();
    expect(events().filter((row) => row.e === "exit")).toMatchObject([
      { what: "onboard-exit", step: "welcome", seq: 3 },
      { what: "window-close", seq: 4 },
    ]);
  });

  it("keeps the launch source and leaves native closes to the shell", async () => {
    const { stats, heard, events, tick } = await page({ desktop: true, period: 0 });
    Object.assign(window.ogb!, { statsSource: "update-restart" });
    stats.startStatsJourney();
    stats.trackOnboard("welcome");
    stats.trackOnboard("finish");
    stats.statsOnUnlessChosen(async () => ({}), true);
    heard.get("pagehide")!();
    await tick();
    expect(events()[0]).toMatchObject({ e: "session", source: "update-restart", c: "desktop" });
    expect(events().filter((row) => row.e === "exit")).toMatchObject([{ what: "onboard-exit", step: "finish" }]);
  });

  it("forgets both the clock and the target across Off", async () => {
    const { stats, events, tick } = await page({ period: 0 });
    stats.startStatsJourney();
    stats.trackButton("retry", "private");
    stats.usageStatsSwitched(false, 1);
    stats.trackButton("retry", "private");
    stats.usageStatsSwitched(true, 2);
    stats.trackButton("retry", "private");
    await tick();
    expect(events()).toMatchObject([{ e: "session", seq: 1 }, { e: "action", seq: 2, attempt: 1 }]);
  });
});

it("says a page the offline screen loaded again by itself came from the background, once", async () => {
  const { stats, events, tick } = await page({ period: 0 });
  const saved = new Map([["omb-stats-build-reload", "background"]]);
  vi.stubGlobal("window", Object.assign(window, { sessionStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) } }));
  stats.startStatsJourney();
  await tick();
  expect(events()[0]).toMatchObject({ e: "session", source: "background" });
  expect(saved.get("omb-stats-build-reload")).toBe("");
});

describe("a switch moved on another screen", () => {
  const names = (events: Batch["events"]) => events.filter((row) => row.e === "action").map((row) => row.name);

  it("records nothing from the moment the PC tells of Off, also when it is On again before the next send", async () => {
    const { stats, state, posts, events, tick } = await page({ phone: true, period: 1 });
    stats.startStatsJourney();
    stats.trackStream(true);
    await settle();
    stats.trackButton("retry");
    Object.assign(state, { capture: false, period: 2 });
    stats.statsSwitchMoved(false);
    stats.trackButton("stop");
    Object.assign(state, { capture: true });
    stats.statsSwitchMoved(true);
    stats.trackButton("usage-open");
    await settle();
    stats.trackButton("send");
    await tick();
    expect(names(events())).toEqual(["send"]);
    expect(posts.map((batch) => batch.period)).toEqual([2]);
  });

  it("asks before the first send too while the PC's stream is not open", async () => {
    const { stats, state, posts, tick } = await page({ phone: true, period: 1 });
    stats.trackStream(undefined);
    Object.assign(state, { capture: false, period: 2 });
    stats.trackFeature("export");
    await tick();
    expect(posts).toEqual([]);
  });

  it("sends at once as the page closes on an open stream, and asks first after the stream dropped", async () => {
    const { stats, state, posts, heard } = await page({ period: 1 });
    stats.trackStream(true);
    await settle();
    stats.trackFeature("export");
    heard.get("pagehide")!();
    expect(posts).toHaveLength(1);
    stats.trackStream(false);
    Object.assign(state, { capture: false, period: 2 });
    stats.trackFeature("export");
    heard.get("pagehide")!();
    await settle();
    expect(posts).toHaveLength(1);
  });

  it("drops what waited when the switch went off and on while the stream was down", async () => {
    const { stats, state, posts, tick } = await page({ period: 1 });
    stats.trackStream(true);
    await settle();
    stats.trackStream(false);
    stats.trackFeature("export");
    state.period = 2;
    stats.trackStream(true);
    await settle();
    await tick();
    expect(posts).toEqual([]);
  });

  it("does not send a press made while the PC was answering along with what it asked for", async () => {
    const { stats, state, events, tick } = await page({ period: 1 });
    stats.trackStream(true);
    await settle();
    stats.trackFeature("export");
    let release = () => {};
    state.hold = new Promise<void>((resolve) => { release = resolve; });
    state.tick();
    // The PC has read the switch as On. Off lands there before its answer lands here.
    await settle();
    Object.assign(state, { capture: false, period: 2 });
    stats.trackFeature("find.use");
    release();
    await settle();
    await tick();
    expect(events()).toEqual([{ e: "feature", name: "export", c: "browser" }]);
  });

  it("keeps what waits when the PC cannot be asked", async () => {
    const { stats, state, events, tick } = await page({ period: 1 });
    stats.trackStream(true);
    await settle();
    stats.trackFeature("export");
    state.reachable = false;
    await tick();
    expect(events()).toEqual([]);
    state.reachable = true;
    await tick();
    expect(events()).toHaveLength(1);
  });
});

describe("usage stats on a screen", () => {
  it("sends one keepalive batch a minute with the client, the look and the language", async () => {
    const { stats, posts, inits, tick, fetched } = await page({ desktop: true });
    stats.trackFeature("export");
    stats.trackUpdate("offered", "1.2.3");
    expect(posts).toEqual([]);
    await tick();
    expect(posts).toEqual([{
      events: [{ e: "feature", name: "export", c: "desktop" }, { e: "update", phase: "offered", to: "1.2.3" }],
      ui: { skin: "precision", shape: "soft" }, lang: "ko",
    }]);
    expect(inits[0]).toMatchObject({ method: "POST", keepalive: true });
    expect(fetched.mock.calls[1]![0]).toBe("/api/stats");
    await tick();
    expect(posts).toHaveLength(1);
    stats.trackFeature("export");
    await tick();
    expect(posts[1]).toEqual({ events: [{ e: "feature", name: "export", c: "desktop" }], lang: "ko" });
  });

  it.each([[true, "phone"], [false, "browser"]] as const)("names the client when there is no desktop shell (phone %s)", async (phone, c) => {
    const { stats, events, tick } = await page({ phone });
    stats.trackFeature("find.use");
    await tick();
    expect(events()[0]!.c).toBe(c);
  });

  it("keeps and sends nothing when this PC has stats off", async () => {
    const { stats, posts, heard, tick } = await page({ capture: false });
    stats.track({ e: "update", phase: "offered" });
    stats.trackScreen("chat");
    stats.trackFeature("export");
    stats.trackSetting("shape", "soft", "boxy");
    stats.trackSwitch("chat");
    stats.trackSend("t1");
    stats.trackReplyText("t1");
    await tick();
    heard.get("pagehide")!();
    await settle();
    expect(posts).toEqual([]);
    // Turned on later: nothing from the off time comes back.
    stats.usageStatsSwitched(true);
    await tick();
    expect(posts).toEqual([]);
  });

  it("sends nothing until the PC says the switch is on", async () => {
    const { stats, posts, state, heard, document, tick } = await page({ capture: false });
    state.capture = true;
    stats.trackFeature("export");
    await tick();
    expect(posts).toEqual([]);
    document.visibilityState = "visible";
    heard.get("document.visibilitychange")!();
    await settle();
    stats.trackFeature("export");
    await tick();
    expect(posts).toHaveLength(1);
  });

  it("stops and drops what it holds once the PC refuses a batch", async () => {
    const { stats, posts, state, tick } = await page();
    state.status = 409;
    state.capture = false;
    stats.trackFeature("export");
    await tick();
    expect(posts).toHaveLength(1);
    stats.trackFeature("export");
    await tick();
    expect(posts).toHaveLength(1);
  });

  it("drops what it held when stats went off and on again elsewhere, then sends under the PC's new period", async () => {
    const { stats, posts, state, tick } = await page({ period: 1 });
    stats.trackFeature("export");
    stats.trackFeature("export");
    state.period = 2;
    state.status = 409;
    await tick();
    expect(posts[0]).toMatchObject({ period: 1 });
    state.status = 200;
    stats.trackFeature("export");
    await tick();
    expect(posts[1]).toEqual({ events: [{ e: "feature", name: "export", c: "browser" }], lang: "ko", period: 2 });
  });

  it("asks the PC again each minute until it answers, but not as the page hides", async () => {
    const { stats, posts, state, heard, fetched, tick } = await page({ reachable: false, period: 0 });
    stats.trackFeature("export");
    heard.get("pagehide")!();
    await settle();
    expect(fetched).toHaveBeenCalledTimes(1);
    state.reachable = true;
    await tick();
    expect(posts).toEqual([]);
    await tick();
    expect(posts).toHaveLength(1);
  });

  it.each([["an older period", "3"], ["Off", ""]])("drops what waited for the PC when it answers On after this screen heard %s", async (_heard, remembered) => {
    const { stats, events, state, stored, tick } = await page({ reachable: false, period: 7, remembered });
    stats.trackFeature("export");
    state.reachable = true;
    await tick();
    stats.trackOpen({ label: "warm", mount: 12 });
    await tick();
    expect(events()).toEqual([{ e: "open", label: "warm", mountMs: 12, c: "browser" }]);
    expect(stored.get("omb-stats-capture-period")).toBe("7");
  });

  it("drops what waited after hearing Off even when another screen stored the new period first", async () => {
    const { stats, events, state, stored, tick } = await page({ reachable: false, period: 7, remembered: "" });
    stats.trackFeature("export");
    stored.set("omb-stats-capture-period", "7");
    state.reachable = true;
    await tick();
    stats.trackOpen({ label: "warm", mount: 12 });
    await tick();
    expect(events()).toEqual([{ e: "open", label: "warm", mountMs: 12, c: "browser" }]);
  });

  it("goes by capture alone when the PC's answer has no enabled", async () => {
    const { stats, events, state, tick } = await page({ reachable: false, period: 7 });
    state.bare = true;
    state.reachable = true;
    await tick();
    stats.trackFeature("export");
    await tick();
    expect(events()).toEqual([{ e: "feature", name: "export", c: "browser" }]);
  });

  it("keeps what waited on the first launch after an update, with the PC On at period 0", async () => {
    const { stats, events, state, tick } = await page({ reachable: false, period: 0 });
    stats.trackFeature("export");
    state.reachable = true;
    await tick();
    await tick();
    expect(events()).toEqual([{ e: "feature", name: "export", c: "browser" }]);
  });

  it("lets a switch made on this screen beat an answer that was already on its way", async () => {
    const { stats, posts, state, heard, tick } = await page({ capture: false });
    let release = () => {};
    state.hold = new Promise<void>((resolve) => { release = resolve; });
    heard.get("document.visibilitychange")!();
    stats.usageStatsSwitched(true, 7);
    stats.trackFeature("export");
    release();
    await settle();
    await tick();
    expect(posts).toEqual([expect.objectContaining({ events: [{ e: "feature", name: "export", c: "browser" }], period: 7 })]);
  });

  it("holds 500 events and drops the rest", async () => {
    const { stats, events, tick } = await page();
    for (let index = 0; index < 600; index++) stats.trackFeature("export");
    await tick();
    expect(events()).toHaveLength(500);
  });

  it("counts screens and sends them when the hour turns or the page hides", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 13, 10) });
    try {
      const { stats, events, heard, document, tick } = await page();
      stats.trackScreen("chat");
      stats.trackScreen("chat");
      stats.trackScreen("palette");
      await tick();
      expect(events()).toEqual([]);
      vi.setSystemTime(Date.UTC(2026, 10, 12, 14, 0));
      await tick();
      expect(events()).toEqual([{ e: "screen", name: "chat", n: 2, h: H13, c: "browser" }, { e: "screen", name: "palette", n: 1, h: H13, c: "browser" }]);
      stats.trackScreen("find");
      document.visibilityState = "hidden";
      heard.get("document.visibilitychange")!();
      await settle();
      expect(events()[2]).toEqual({ e: "screen", name: "find", n: 1, c: "browser" });
    } finally { vi.useRealTimers(); }
  });

  it("counts each minute with input on a visible page and sends them with the hour's screens", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 13, 10) });
    try {
      const { events, heard, document, tick } = await page();
      heard.get("pointerdown")!();
      heard.get("keydown")!();
      vi.setSystemTime(Date.UTC(2026, 10, 12, 13, 11, 30));
      heard.get("wheel")!();
      document.visibilityState = "hidden";
      vi.setSystemTime(Date.UTC(2026, 10, 12, 13, 12));
      heard.get("keydown")!();
      document.visibilityState = "visible";
      await tick();
      expect(events()).toEqual([]);
      vi.setSystemTime(Date.UTC(2026, 10, 12, 14, 0));
      await tick();
      expect(events()).toEqual([{ e: "active", min: 2, h: H13, c: "browser" }]);
      expect(statsEventSchema.safeParse({ ...events()[0], h: 1 }).success).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("caps minutes at 60 an event and counts none while stats are off", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 13, 0) });
    try {
      const { stats, events, heard, tick } = await page();
      for (let minute = 0; minute < 90; minute++) {
        vi.setSystemTime(Date.UTC(2026, 10, 12, 13, minute));
        heard.get("keydown")!();
      }
      heard.get("pagehide")!();
      await settle();
      expect(events()).toEqual([{ e: "active", min: 60, h: H13, c: "browser" }]);
      stats.usageStatsSwitched(false);
      vi.setSystemTime(Date.UTC(2026, 10, 12, 15, 0));
      heard.get("keydown")!();
      stats.usageStatsSwitched(true);
      heard.get("pagehide")!();
      await tick();
      expect(events()).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("counts a minute again when stats go off and back on within it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 13, 10) });
    try {
      const { stats, events, heard } = await page();
      heard.get("keydown")!();
      stats.usageStatsSwitched(false);
      stats.usageStatsSwitched(true);
      heard.get("keydown")!();
      heard.get("pagehide")!();
      await settle();
      expect(events()).toEqual([{ e: "active", min: 1, c: "browser" }]);
    } finally { vi.useRealTimers(); }
  });

  it("reports a setting's old and new value, and default for a first change", async () => {
    const { stats, stored, events, tick } = await page();
    stats.trackSetting("shape", "soft", "soft", "settings", "omb-shape");
    stats.trackSetting("shape", undefined, "soft", "settings", "omb-shape");
    stats.trackSetting("shape", "soft", "boxy", "settings", "omb-shape");
    stored.set("omb-shape", "boxy");
    stats.trackSetting("shape", "boxy", "soft", "settings", "omb-shape");
    stats.trackSetting("skin", "precision", "atelier", "hotkey");
    await tick();
    expect(events()).toEqual([
      { e: "setting", key: "shape", from: "default", to: "boxy", via: "settings", c: "browser" },
      { e: "setting", key: "shape", from: "boxy", to: "soft", via: "settings", c: "browser" },
      { e: "setting", key: "skin", from: "precision", to: "atelier", via: "hotkey", c: "browser" },
    ]);
  });

  it("times a chat switch to its paint and says where it came from", async () => {
    const { stats, clock, events, tick } = await page({ phone: true });
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => { clock.now += 8; run(); return 1; });
    stats.trackSwitch("chat");
    stats.switchVia("palette");
    stats.trackSwitch("chat");
    stats.trackSwitch("model", "picker", "claude-opus-4-7", "claude-opus-4-7");
    stats.trackSwitch("model", "dial", "claude-opus-4-7", "gpt-5.5");
    await tick();
    expect(events()).toEqual([
      { e: "switch", what: "chat", via: "drawer", ms: 16 },
      { e: "switch", what: "chat", via: "palette", ms: 16 },
      { e: "switch", what: "model", via: "dial", from: "claude-opus-4-7", to: "gpt-5.5" },
    ]);
  });

  it("times a send to its bubble and to the first reply text of that chat", async () => {
    const { stats, clock, events, tick } = await page();
    const frames: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => { frames.push(run); return 1; });
    const paint = () => { for (const run of frames.splice(0)) run(); };
    stats.sendInput("call");
    stats.trackSend("t1");
    clock.now = 20;
    paint();
    paint();
    stats.trackReplyText("other");
    clock.now = 900;
    stats.trackReplyText("t1");
    paint();
    stats.trackReplyText("t1");
    stats.trackSend("t1");
    await tick();
    expect(events()).toEqual([{ e: "send", input: "call", bubbleMs: 20, firstMs: 900, c: "browser" }]);
  });

  it("holds first-run steps until the box is answered, then sends them", async () => {
    const { stats, posts, clock, events, tick } = await page({ capture: false });
    stats.trackOnboard("engine");
    stats.trackOnboard("welcome");
    clock.now = 4000;
    stats.trackOnboard("signin", "claudeAgent");
    await tick();
    expect(posts).toEqual([]);
    stats.trackOnboard("finish");
    stats.usageStatsSwitched(true);
    await settle();
    expect(events()).toEqual([
      { e: "onboard", step: "welcome", ms: 0 },
      { e: "onboard", step: "signin", ms: 4000, engine: "claudeAgent" },
      { e: "onboard", step: "finish", ms: 4000 },
    ]);
    stats.trackOnboard("commands");
    await tick();
    expect(events()).toHaveLength(3);
  });

  it("drops first-run steps when the box is unticked", async () => {
    const { stats, posts, tick } = await page({ capture: false });
    stats.trackOnboard("welcome");
    stats.trackOnboard("finish");
    stats.usageStatsSwitched(false);
    stats.usageStatsSwitched(true);
    await tick();
    expect(posts).toEqual([]);
  });

  it("forgets the first-reply timing once stats go off", async () => {
    const { stats, stored, events, tick } = await page({ capture: false });
    stats.trackOnboard("welcome");
    stats.trackOnboard("finish");
    expect(stored.get(stats.FIRST_REPLY_KEY)).toContain("tries");
    stats.usageStatsSwitched(false);
    expect(stored.get(stats.FIRST_REPLY_KEY)).toBe("done");
    stats.usageStatsSwitched(true);
    stats.trackSend("t1", () => ({ engine: "claudeAgent", model: "claude-opus-4-7" }));
    stats.trackReplyText("t1");
    await tick();
    expect(events().map((event) => event.e)).toEqual(["send"]);
  });

  it("reports an install's first reply once, with the sends it took", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    try {
      const { stats, stored, events, tick } = await page();
      const reply = () => ({ engine: "claudeAgent", model: "claude-opus-4-7" });
      stats.trackOnboard("welcome");
      vi.setSystemTime(1_030_000);
      stats.trackOnboard("finish");
      stats.trackSend("t1", reply);
      vi.setSystemTime(1_040_000);
      stats.trackSend("t1", reply);
      vi.setSystemTime(1_045_000);
      stats.trackReplyText("t1");
      stats.trackSend("t1", reply);
      stats.trackReplyText("t1");
      await tick();
      expect(events().filter((event) => event.e === "first_reply")).toEqual([
        { e: "first_reply", engine: "claudeAgent", model: "claude-opus-4-7", msStart: 45_000, msFinish: 15_000, tries: 2 },
      ]);
      expect(stored.get(stats.FIRST_REPLY_KEY)).toBe("done");
    } finally { vi.useRealTimers(); }
  });

  it("counts a stream that stays down 5 s on a visible page, and a 1 s long task", async () => {
    const { stats, clock, state, document, heard, events, tick } = await page();
    stats.trackStream(false);
    clock.now = 4000;
    stats.trackStream(true);
    stats.trackStream(false);
    clock.now = 10_500;
    stats.trackStream(false);
    stats.trackStream(true);
    document.visibilityState = "hidden";
    stats.trackStream(false);
    clock.now = 99_000;
    stats.trackStream(true);
    document.visibilityState = "visible";
    stats.trackStream(false);
    document.visibilityState = "hidden";
    heard.get("document.visibilitychange")!();
    document.visibilityState = "visible";
    clock.now = 199_000;
    stats.trackStream(true);
    state.longTask({ getEntries: () => [{ duration: 999 }, { duration: 1500.4 }] });
    await tick();
    expect(events()).toEqual([{ e: "stall", where: "stream", ms: 6500, c: "browser" }, { e: "stall", where: "ui", ms: 1500, c: "browser" }]);
  });

  it("sends an error as a site and a stack hash, never its message", async () => {
    const { heard, events, tick } = await page();
    const error = new Error(POISON[0]);
    error.stack = `Error: ${POISON[0]}\n    at render (http://127.0.0.1:5173/assets/index-abc.js:10:20)`;
    heard.get("error")!({ error });
    heard.get("error")!({});
    heard.get("unhandledrejection")!({ reason: POISON[1] });
    await vi.waitFor(async () => { await tick(); expect(events()).toHaveLength(2); });
    expect(events()).toEqual([
      { e: "error", site: "rendererError", code: "UNKNOWN_ERROR", stack: expect.stringMatching(/^[a-f0-9]{12}$/), c: "browser" },
      { e: "error", site: "rendererRejection", code: "UNKNOWN_ERROR", c: "browser" },
    ]);
  });

  it("passes the cold-open record through as an open event", async () => {
    const { stats, events, tick } = await page();
    stats.trackOpen({ label: "notification", firstContentfulPaint: 320.4, mount: 500, hello: 640, chatPaint: 900, cache: { hit: true } });
    stats.trackOpen({ label: "warm", chatPaint: 80 });
    await tick();
    expect(events()).toEqual([
      { e: "open", label: "notification", fcpMs: 320, mountMs: 500, helloMs: 640, chatMs: 900, cached: true, c: "browser" },
      { e: "open", label: "warm", chatMs: 80, c: "browser" },
    ]);
  });

  it("counts an update status once however many components watch it", async () => {
    const { stats, events, tick } = await page();
    for (const status of ["checking", "available", "available", "downloading", "error", "error"]) stats.trackUpdater(status, "1.4.0");
    await tick();
    expect(events()).toEqual([{ e: "update", phase: "offered", to: "1.4.0" }, { e: "update", phase: "failed", to: "1.4.0" }]);
  });

  it("builds only events the shared schema takes", async () => {
    const { stats, events, heard, tick } = await page();
    stats.trackOnboard("welcome");
    stats.usageStatsSwitched(true);
    stats.trackOpen({ label: "open", mount: 12 });
    stats.trackSend("t1", () => ({ engine: "claudeAgent", model: "claude-opus-5-5" }));
    stats.trackReplyText("t1");
    stats.trackSwitch("chat");
    stats.trackSwitch("effort", "picker", "low", "high");
    stats.trackScreen("settings-general");
    stats.trackSetting("language", "en", "ko");
    stats.trackFeature("call.end", { ms: 1200.6 });
    stats.trackFeature("approval.answer", { kind: "always" });
    stats.trackStream(false);
    stats.trackUpdate("clicked", "1.4.0");
    heard.get("pagehide")!();
    await tick();
    expect(events().map((event) => event.e).sort()).toEqual(["feature", "feature", "first_reply", "onboard", "open", "screen", "send", "setting", "switch", "switch", "update"]);
    for (const event of events()) expect(statsEventSchema.safeParse({ ...event, h: 1 }).error?.message, JSON.stringify(event)).toBeUndefined();
  });
});

describe("usage stats from store actions", () => {
  // SAFETY: only the fields trackAction reads; the rest of the app state is not needed here.
  const state = {
    selectedId: "b1", appSettingsOpen: false, appSettingsSection: "general", settingsOpen: false, inspectorOpen: false,
    bots: [{ id: "b1", name: POISON[2], threadId: "t1", autoApprove: false, modelSelection: { instanceId: "i1", model: "claude-opus-4-7", effort: "low" } }],
    groups: [{ id: "g1", name: POISON[0], threadId: "tg" }],
    instances: [{ instanceId: "i1", driverKind: "claudeAgent" }, { instanceId: "i2", driverKind: "codex" }],
  } as unknown as AppState;

  it("turns actions into events with ids and counts, never names or text", async () => {
    const { events, heard, tick } = await page();
    const { trackAction } = await import("./usage-stats-actions");
    const actions: Action[] = [
      { type: "select", id: "b1" },
      { type: "select", id: "g1" },
      { type: "send", botId: "b1", text: POISON[5]! },
      { type: "sendGroup", groupId: "g1", text: POISON[1]! },
      { type: "setModel", botId: "b1", selection: { instanceId: "i2", model: POISON[3]!, effort: "high" } },
      { type: "updateBot", botId: "b1", patch: { autoApprove: true, memoryNotes: false, hidden: true, name: POISON[2] } },
      { type: "toggleAppSettings", open: true, section: "themes" },
      { type: "toggleAppSettings", open: false },
      { type: "toggleSettings", open: true },
      { type: "toggleInspector", open: true },
      { type: "newBot" },
      { type: "createGroup", memberIds: ["b1", "b2"], name: POISON[0] },
      { type: "deleteBot", botId: "b1" },
      { type: "toggleReaction", threadId: "t1", messageId: "m1", emoji: "+1" },
      { type: "decideRequest", threadId: "t1", requestId: "r1", behavior: "allow", alwaysAllow: { botId: "b1", key: POISON[0]! } },
      { type: "decideRequest", threadId: "t1", requestId: "r1", behavior: "answer", message: POISON[5] },
      { type: "answerCard", botId: "b1", messageId: "m1", answer: POISON[5]! },
    ];
    for (const action of actions) trackAction(action, state);
    heard.get("pagehide")!();
    await tick();
    const sent = JSON.stringify(events());
    for (const poison of POISON.filter((text) => text !== POISON[3])) expect(sent).not.toContain(JSON.stringify(poison).slice(1, -1));
    expect(events()).toEqual([
      { e: "switch", what: "chat", via: "sidebar", ms: 0 },
      { e: "send", input: "typed", bubbleMs: 0, c: "browser" },
      { e: "switch", what: "engine", via: "picker", from: "claudeAgent", to: "codex" },
      // A model id the lists don't know becomes "custom" on the PC before anything is queued.
      { e: "switch", what: "model", via: "picker", from: "claude-opus-4-7", to: POISON[3] },
      { e: "switch", what: "effort", via: "picker", from: "low", to: "high" },
      { e: "setting", key: "approvals", from: "ask", to: "auto", via: "settings", c: "browser" },
      { e: "setting", key: "autoNotes", from: "on", to: "off", via: "settings", c: "browser" },
      { e: "feature", name: "bot.archive", c: "browser" },
      { e: "feature", name: "slot.open", kind: "details", c: "browser" },
      { e: "feature", name: "slot.open", kind: "inspector", c: "browser" },
      { e: "feature", name: "room.create", n: 2, c: "browser" },
      { e: "feature", name: "bot.delete", c: "browser" },
      { e: "feature", name: "reaction.add", c: "browser" },
      { e: "feature", name: "approval.answer", kind: "always", c: "browser" },
      { e: "feature", name: "question.answer", c: "browser" },
      { e: "feature", name: "question.answer", c: "browser" },
      { e: "send", input: "typed", bubbleMs: 0, c: "browser" },
      ...["room", "settings-themes", "room-setup", "inspector", "new-bot"].map((name) => ({ e: "screen", name, n: 1, c: "browser" })),
    ]);
  });
});

describe("usage stats from Group Details and the chief", () => {
  // SAFETY: only the fields trackAction reads.
  const state = { selectedId: "b1", settingsOpen: false, bots: [{ id: "b1", name: POISON[2], threadId: "t1" }], groups: [{ id: "g1", name: POISON[0], threadId: "tg" }] } as unknown as AppState;

  it("names Group Details, the people in it and a new chief", async () => {
    const { events, heard, tick } = await page();
    const { trackAction } = await import("./usage-stats-actions");
    const { openRoomDetails } = await import("./room-details");
    const { joinedSelection } = await import("./team-rooms");
    trackAction({ type: "updateBot", botId: "b1", patch: { chiefOfStaff: true } }, state);
    trackAction({ type: "updateBot", botId: "b1", patch: { chiefOfStaff: false } }, state);
    trackAction({ type: "toggleSettings", open: true }, state);
    trackAction({ type: "toggleSettings", open: true }, { ...state, selectedId: "g1" });
    trackAction({ type: "toggleSettings", open: true }, { ...state, selectedId: joinedSelection("r1") });
    openRoomDetails(() => {});
    openRoomDetails(() => {}, "room");
    heard.get("pagehide")!();
    await tick();
    expect(events()).toEqual([
      { e: "feature", name: "chief.set", c: "browser" },
      ...Array(3).fill({ e: "feature", name: "slot.open", kind: "details", c: "browser" }),
      { e: "screen", name: "details", n: 1, c: "browser" },
      { e: "screen", name: "room-setup", n: 2, c: "browser" },
      { e: "screen", name: "members", n: 1, c: "browser" },
    ]);
  });

  it("names the panel of the chat one click selects and opens", async () => {
    const { events, heard, tick } = await page();
    const { trackAction } = await import("./usage-stats-actions");
    const onGroup = { ...state, selectedId: "g1" };
    trackAction({ type: "select", id: "b1" }, onGroup);
    trackAction({ type: "toggleSettings", open: true }, onGroup);
    trackAction({ type: "select", id: "g1" }, state);
    trackAction({ type: "toggleSettings", open: true }, state);
    trackAction({ type: "toggleSettings", open: true }, onGroup);
    heard.get("pagehide")!();
    await tick();
    expect(events().filter((event) => event.e === "screen")).toEqual([
      { e: "screen", name: "chat", n: 1, c: "browser" },
      { e: "screen", name: "details", n: 1, c: "browser" },
      { e: "screen", name: "room", n: 1, c: "browser" },
      { e: "screen", name: "room-setup", n: 2, c: "browser" },
    ]);
  });
});

describe("the look sent with usage stats", () => {
  it("is made of list values the schema takes", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
    const { statsUi } = await import("./usage-stats-ui");
    const state = {
      e: "state", h: 1, pc: { cores: 8, ramGb: 16, scale: 100, screens: 1 }, engines: [],
      counts: { bots: 0, rooms: 0, joinedRooms: 0, archived: 0, routines: 0, skills: 0, mcp: 0, phones: 0, pcs: 1 },
      on: { tailscale: false, relay: false, push: false, sync: false, syncChats: false, team: false, chief: false }, keys: [],
    };
    expect(statsUi()).toMatchObject({ skin: "astra-dark", shape: "soft", pickerLook: "follow", usageMode: "remaining", skinsTried: 0 });
    expect(statsEventSchema.safeParse({ ...state, ui: statsUi() }).error?.message).toBeUndefined();
  });
});
