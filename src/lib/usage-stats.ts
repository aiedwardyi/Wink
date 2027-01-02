import type { FEATURES, SCREENS, SETTINGS, StatsEvent } from "../../shared/usage-stats";
import { buildReload, createJourney } from "./stats-journey";

// Anonymous usage stats, screen side. Events wait here and go to this PC's server, which owns the switch and the upload.
// Keep runtime dependencies independent of settings and the lazy schema.

type Row = Record<string, unknown>;
type Tracked = Row & { e: StatsEvent["e"] };
type Of<E extends StatsEvent["e"]> = Extract<StatsEvent, { e: E }>;
type Screen = (typeof SCREENS)[number];
type Reply = { engine?: string; model?: string };

const PATH = "/api/stats";
const SWITCH_PATH = "/api/analytics";
const MAX = 500;
const FLUSH_MS = 60_000;
const HOUR = 3_600_000;
export const FIRST_REPLY_KEY = "omb-stats-first";
const CAPTURE_PERIOD_KEY = "omb-stats-capture-period";
const WITH_CLIENT = new Set<unknown>(["open", "send", "screen", "active", "setting", "feature", "error", "stall", "session", "action", "exit"]);
const INPUTS = ["pointerdown", "keydown", "wheel"] as const;

// undefined while the switch is unknown or first run has not finished: events wait and none are sent.
let on: boolean | undefined;
let firstRun = false;
// The PC's name for the stretch since stats last went off; it refuses a batch from an older one.
let period: unknown;
// Read at load, not when the PC answers: a period another screen stores meanwhile must not vouch for what waited here.
let heard = savedPeriod();
let switches = 0;
// Whether the PC has a saved choice, as last read; undefined until a read answers.
let chosen: boolean | undefined;
let savedOff = false;
// Set once setup has closed on this screen: asks the PC for On unless a choice is saved.
let turnOn: (() => Promise<{ enabled?: unknown; capture?: unknown; period?: unknown }>) | undefined;
let buffer: Tracked[] = [];
const screens = new Map<Screen, number>();
let screenHour = 0;
let activeMinute = 0;
let activeMinutes = 0;
let readUi: (() => Row) | undefined;
let isPhone = () => false;
let uiChanged = true;
let began = 0;
let nextVia: Of<"switch">["via"] | undefined;
let nextInput: Of<"send">["input"] | undefined;
let sending: { event: Tracked; start: number; threadId: string | undefined; reply: () => Reply } | undefined;
let first: { start?: number; finish?: number; tries: number } | undefined;
let streamDown = 0;
// The live stream tells of a switch at once, so what the PC last answered stands (`sure`) for as long as the stream stays open.
// Undefined on a page with no stream, null until the first one opens: there one answer is good for one send.
let live: boolean | null | undefined;
let sure = false;
let drops = 0;
let begun = false;
let updater: string | undefined;
const once = new Set<string>();

const since = (start: number) => Math.round(performance.now() - start);
const frame = (run: () => void) => { if (typeof requestAnimationFrame === "function") requestAnimationFrame(run); };
const painted = (run: () => void) => frame(() => frame(run));
const whole = (value: number | undefined) => (value === undefined ? undefined : Math.max(0, Math.round(value)));

export function track(event: Tracked): void {
  if (on === false || buffer.length >= MAX) return;
  buffer.push(event);
}

type Journey = ReturnType<typeof createJourney>;
let journey: Journey | undefined;

export function startStatsJourney(target: Window = window): void {
  journey = createJourney(track);
  if (on === false) return;
  const launch = buildReload(target, true) ?? target.ogb?.statsSource;
  journey.begin(launch ?? (target.document.visibilityState === "hidden" ? "background" : "user"));
}

export function trackButton(...args: Parameters<Journey["button"]>) {
  if (!journey || on === false) return () => {};
  return journey.button(...args);
}

export function trackScreen(name: Screen): void {
  if (on !== false) screens.set(name, (screens.get(name) ?? 0) + 1);
}

/** Input on a visible page: each wall-clock minute with any counts once. */
function trackInput(): void {
  if (on === false || globalThis.document?.visibilityState !== "visible") return;
  journey?.input();
  const minute = Math.floor(Date.now() / 60_000);
  if (minute === activeMinute) return;
  activeMinute = minute;
  activeMinutes++;
}

/** `stored` is the setting's localStorage key: nothing saved there yet means the change is away from the default. */
export function trackSetting(key: keyof typeof SETTINGS, from: string | undefined, to: string, via: Of<"setting">["via"] = "settings", stored?: string): void {
  if (on === false || !from || from === to) return;
  let fresh = false;
  try { fresh = stored !== undefined && localStorage.getItem(stored) === null; } catch { /* No storage: report the value. */ }
  uiChanged = true;
  track({ e: "setting", key, from: fresh ? "default" : from, to, via });
}

export function trackFeature(name: keyof typeof FEATURES, more?: { kind?: string; n?: number; ms?: number }): void {
  track({ e: "feature", name, ...more, ms: whole(more?.ms) });
}

/** For a feature used on every keystroke: counted once per page load. */
export function trackFeatureOnce(name: keyof typeof FEATURES): void {
  if (once.has(name)) return;
  once.add(name);
  trackFeature(name);
}

/** The next switch comes from here, not from the sidebar, the drawer or the model list. */
export function switchVia(via: Of<"switch">["via"]): void {
  nextVia = via;
}

export function takeVia(fallback: Of<"switch">["via"]): Of<"switch">["via"] {
  const via = nextVia ?? fallback;
  nextVia = undefined;
  return via;
}

/** The next send was spoken, not typed. */
export function sendInput(input: Of<"send">["input"]): void {
  nextInput = input;
}

/** `from` and `to` are engine, model or effort ids; a chat switch is timed to its next paint instead. */
export function trackSwitch(what: Of<"switch">["what"], via?: Of<"switch">["via"], from?: string, to?: string): void {
  if (on === false || (what !== "chat" && from === to)) return;
  const event: Tracked = { e: "switch", what, via: via ?? takeVia(isPhone() ? "drawer" : "sidebar"), from, to };
  track(event);
  if (what !== "chat") return;
  const start = performance.now();
  painted(() => { event.ms = since(start); });
}

function settleSend(): void {
  if (sending) track(sending.event);
  sending = undefined;
}

/** `reply` is only read for an install's first reply. */
export function trackSend(threadId: string | undefined, reply: () => Reply = () => ({})): void {
  const input = nextInput ?? "typed";
  nextInput = undefined;
  if (on === false) return;
  settleSend();
  const event: Tracked = { e: "send", input };
  const start = performance.now();
  sending = { event, start, threadId, reply };
  painted(() => { event.bubbleMs = since(start); });
  if (first) saveFirst({ ...first, tries: first.tries + 1 });
}

/** Reply text reached the screen. One check per delta unless a send is waiting on it. */
export function trackReplyText(threadId: string): void {
  if (!sending || sending.threadId !== threadId) return;
  const { event, start, reply } = sending;
  frame(() => {
    event.firstMs = since(start);
    if (sending?.event === event) settleSend();
  });
  const who = first && reply();
  if (!first || !who?.engine) return;
  const now = Date.now();
  const elapsed = (at: number | undefined) => (at === undefined ? undefined : Math.max(0, now - at));
  track({ e: "first_reply", ...who, msStart: elapsed(first.start), msFinish: elapsed(first.finish), tries: Math.min(9, Math.max(1, first.tries)) });
  saveFirst(undefined);
}

function saveFirst(next: typeof first): void {
  first = next;
  try { localStorage.setItem(FIRST_REPLY_KEY, next ? JSON.stringify(next) : "done"); } catch { /* Counted for this page only. */ }
}

function loadFirst(): void {
  try {
    const saved = localStorage.getItem(FIRST_REPLY_KEY);
    if (!saved || saved === "done") return;
    const { start, finish, tries } = JSON.parse(saved) as Record<string, unknown>;
    first = { start: Number(start) || undefined, finish: Number(finish) || undefined, tries: Number(tries) || 0 };
  } catch { /* No storage, no first-reply timing. */ }
}

/** First-run steps wait on this screen until first run finishes. */
export function trackOnboard(step: Of<"onboard">["step"], engine?: string): void {
  if (step !== "welcome" && !firstRun) return;
  if (step === "welcome") {
    began = performance.now();
    firstRun = true;
    if (savedOff) return;
    if (on === false) on = undefined;
    if (!first) saveFirst({ start: Date.now(), tries: 0 });
  }
  if (step === "finish" && first) saveFirst({ ...first, finish: Date.now() });
  journey?.onboard(step);
  track({ e: "onboard", step, ms: since(began), engine });
}

export function trackOpen(open: { label: string; firstContentfulPaint?: number; mount?: number; hello?: number; chatPaint?: number; cache?: { hit: boolean } }): void {
  track({ e: "open", label: open.label, fcpMs: whole(open.firstContentfulPaint), mountMs: whole(open.mount), helloMs: whole(open.hello), chatMs: whole(open.chatPaint), cached: open.cache?.hit });
}

export function trackUpdate(phase: Of<"update">["phase"], to?: string): void {
  track({ e: "update", phase, to });
}

/** Several components watch the updater; each change of status counts once. */
export function trackUpdater(status: string | undefined, to?: string): void {
  if (status === updater) return;
  updater = status;
  if (status === "available") trackUpdate("offered", to);
  else if (status === "error") trackUpdate("failed", to);
}

/** The live stream to the PC dropped or came back; 5 s or more down on a visible page is a stall. Undefined: not open yet. */
export function trackStream(open: boolean | undefined): void {
  if (open === undefined) {
    live = null;
    return;
  }
  if (!open || !live) {
    // A switch made while it was down was not heard.
    sure = false;
    drops++;
    live = open;
    if (open && begun) void learn();
  }
  if (!open) {
    if (!streamDown && on !== false && globalThis.document?.visibilityState === "visible") streamDown = performance.now();
    return;
  }
  if (streamDown && since(streamDown) >= 5000) track({ e: "stall", where: "stream", ms: since(streamDown) });
  streamDown = 0;
}

function trackError(site: "rendererError" | "rendererRejection", error: unknown): void {
  if (on === false) return;
  const trace = error instanceof Error ? error.stack : undefined;
  // The schema module is loaded on the first error, never at startup.
  void import("../../shared/usage-stats")
    .then(({ stackHash }) => track({ e: "error", site, code: "UNKNOWN_ERROR", stack: trace ? stackHash(trace)?.stack : undefined }))
    .catch(() => {});
}

// The period this screen last heard On, null once it heard Off. Never stored is 0: the PC's period before it saved one.
function savedPeriod(): number | null {
  let saved: string | null = null;
  try { saved = localStorage.getItem(CAPTURE_PERIOD_KEY); } catch { /* No storage: as never stored. */ }
  return saved === null ? 0 : saved ? Number(saved) : null;
}

function drop(): void {
  journey?.reset();
  buffer = [];
  screens.clear();
  activeMinute = 0;
  activeMinutes = 0;
  sending = undefined;
  streamDown = 0;
  nextInput = undefined;
  nextVia = undefined;
}

/** The switch as this PC's server reports it, at load and after a change made on this screen. */
export function usageStatsSwitched(capture: boolean, id?: unknown, answered = true): void {
  // What waited while the switch was unknown may be from an Off stretch: kept only for the period this screen heard On, or first run's own answer.
  // A setup PUT can return someone else's saved On. Only an unchosen read in
  // this same period can vouch for the waiting setup rows.
  const setup = firstRun && answered && id === period && !savedOff;
  const kept = on === true ? id === period : on === undefined && (setup || id === heard);
  if (capture && !kept) {
    drop();
    if (first) saveFirst(undefined);
  }
  const next = capture && typeof id === "number" ? id : null;
  if (heard !== next) {
    heard = next;
    try { localStorage.setItem(CAPTURE_PERIOD_KEY, next === null ? "" : String(next)); } catch { /* No storage: unknown stretches count as period 0. */ }
  }
  if (answered) {
    firstRun = false;
    switches++;
    sure = live !== false;
  }
  period = id;
  if (answered) savedOff = !capture;
  on = capture ? true : firstRun && !savedOff ? undefined : false;
  if (on === false) {
    drop();
    saveFirst(undefined);
  } else if (on && answered) flush();
}

const switchListeners = new Set<() => void>();
export function watchStatsSwitch(changed: () => void) {
  switchListeners.add(changed);
  return () => { switchListeners.delete(changed); };
}

/** The PC's switch was moved on some screen. */
export function statsSwitchMoved(capture: boolean): void {
  if (!capture) usageStatsSwitched(false);
  else if (on === false && !firstRun) void learn();
  for (const changed of switchListeners) changed();
}

/** Asks the PC for its switch. True when its answer was taken. */
async function learn(): Promise<boolean> {
  const started = switches;
  const during = drops;
  try {
    const response = await fetch(SWITCH_PATH);
    if (!response.ok) return false;
    const body = await response.json() as { enabled?: unknown; chosen?: unknown; capture?: unknown; period?: unknown };
    // A switch made here while the PC was answering wins. An answer without enabled goes by capture alone.
    if (started !== switches) return false;
    sure = live !== false && during === drops;
    chosen = body.chosen !== false;
    savedOff = body.chosen === true && body.enabled === false;
    usageStatsSwitched(body.enabled !== false && body.capture === true, body.period, false);
    askOn();
    return true;
  } catch { return false; /* Events wait until the PC answers. */ }
}

/** Setup has closed on this screen (`closed`), or was done before it. `put` asks the PC for On unless a choice is saved; at start it is sent only when the last read found none. */
export function statsOnUnlessChosen(put: NonNullable<typeof turnOn>, closed = false): void {
  if (closed && on !== false) journey?.leaveSetup();
  turnOn = put;
  askOn(closed);
}

function askOn(closed = false): void {
  const put = turnOn;
  // Setup closed here asks without waiting for a read, as before: the PC keeps a saved Off.
  if (!put || chosen === undefined && !closed) return;
  turnOn = undefined;
  // The saved choice, as last read, answers first run.
  if (chosen) {
    if (firstRun) usageStatsSwitched(on === true, period);
    return;
  }
  const started = switches;
  // A saved Off can come back with capture still true; a switch made here meanwhile wins.
  void put().then((body) => { if (started === switches) usageStatsSwitched(body.enabled === true && body.capture === true, body.period); }).catch(() => {});
}

function flush(last = false): void {
  if (on === undefined && !last) void learn();
  if (on !== true) return;
  if (sending && (last || since(sending.start) > 2 * FLUSH_MS)) settleSend();
  const hour = Math.floor(Date.now() / HOUR);
  if (last || hour !== screenHour) {
    // Counted in screenHour: once it has turned, the PC would date them to the hour they arrive in.
    const h = hour === screenHour ? undefined : screenHour;
    for (const [name, n] of screens) track({ e: "screen", name, n, h });
    screens.clear();
    if (activeMinutes) track({ e: "active", min: Math.min(60, activeMinutes), h });
    activeMinutes = 0;
  }
  screenHour = hour;
  const newest = buffer.at(-1);
  if (!newest) return;
  // Local only. The desktop host can then continue this clock even if the window is gone.
  const desktopSeconds = window.ogb ? journey?.seconds() : undefined;
  // Only what was here when the PC was asked: its answer says nothing of a later press.
  const send = () => post(buffer.indexOf(newest) + 1, desktopSeconds);
  // A closing page is gone before an answer, but its open stream would have told of an Off.
  if (sure && (last || live === undefined)) {
    sure = live === true;
    return send();
  }
  // Off, or off and on again, elsewhere: the answer drops what waited here, so it is never sent.
  void learn().then((answered) => { if (answered && on) send(); });
}

function post(count: number, desktopSeconds: number | undefined): void {
  if (!count) return;
  const c = window.ogb ? "desktop" : isPhone() ? "phone" : "browser";
  const events = buffer.slice(0, count).map((event) => (WITH_CLIENT.has(event.e) ? { ...event, c } : event));
  buffer = buffer.slice(count);
  const ui = uiChanged ? readUi?.() : undefined;
  uiChanged = false;
  // Not api(): its reload hold would make an update wait on a stats post.
  fetch(PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ events, desktopSeconds, ui, lang: document.documentElement.dataset.locale === "ko" ? "ko" : "en", period }),
    keepalive: true,
  }).then((response) => {
    if (response.status !== 409) return;
    // Off, or on again since this screen last asked: what it held is dropped either way.
    usageStatsSwitched(false);
    void learn();
  }).catch(() => {});
}

/** Costs one idle callback at startup; everything else waits for it. */
export function startUsageStats(ui: () => Row, phone: () => boolean, target: Window = window): void {
  readUi = ui;
  isPhone = phone;
  const idle = target.requestIdleCallback?.bind(target) ?? ((run: () => void) => target.setTimeout(run, 2000));
  idle(() => {
    screenHour = Math.floor(Date.now() / HOUR);
    loadFirst();
    begun = true;
    void learn();
    target.setInterval(flush, FLUSH_MS);
    target.addEventListener("pagehide", (event) => {
      if (!event?.persisted && on !== false && !buildReload(target)) journey?.close(Boolean(target.ogb));
      flush(true);
    });
    for (const input of INPUTS) target.addEventListener(input, trackInput, { capture: true, passive: true });
    target.document.addEventListener("visibilitychange", () => {
      if (target.document.visibilityState === "hidden") {
        journey?.hidden();
        streamDown = 0;
        flush(true);
      } else if (on !== true) void learn();
    });
    target.addEventListener("error", (event) => { if (event.error) trackError("rendererError", event.error); });
    target.addEventListener("unhandledrejection", (event) => trackError("rendererRejection", event.reason));
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) if (entry.duration >= 1000) track({ e: "stall", where: "ui", ms: Math.round(entry.duration) });
      }).observe({ type: "longtask" });
    } catch { /* Safari has no long task entries. */ }
  });
}
