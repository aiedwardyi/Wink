// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// fresh modules per test: a press lives in module state and would leak between tests
let applyLocale: typeof import("@/lib/i18n").applyLocale;
let I18nProvider: typeof import("@/lib/i18n").I18nProvider;
let UpdatesRow: typeof import("../components/SettingsModal").UpdatesRow;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static all: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  readyState = 0;
  close = vi.fn(() => { this.readyState = 2; });
  constructor() { FakeEventSource.all.push(this); }
  emit(frame: Record<string, unknown>, id = "") { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const OLD = "1.0.372";
const NEW = "1.0.373";
const FAIL = /Can't reach|Couldn't|went wrong|error/i;

type Line = "ok" | "silent";
type World = {
  line: Line;
  pcUp: boolean;
  skew: number;
  state: Record<string, unknown>;
  posts: { before: number; at: number; acted: boolean; told?: "ok" | "lost" }[];
  onPost: (w: World, before: number) => "answer" | "drop" | "hang";
  queued: (() => void)[];
};

let host: HTMLDivElement;
let root: Root;
let w: World;

const pcNow = () => Date.now() + w.skew;

function hang(signal?: AbortSignal | null) {
  return new Promise<Response>((_, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
}

function answer(url: string, init?: RequestInit): Promise<Response> {
  const signal = init?.signal;
  if (w.line === "silent") {
    if (init?.method === "POST") {
      // the bytes reach the PC once the line comes back, even if this side gave up
      const body = JSON.parse(String(init.body ?? "{}"));
      w.queued.push(() => { void pcPost(body.before); });
    }
    return hang(signal);
  }
  if (!w.pcUp) return Promise.reject(new TypeError("Failed to fetch"));
  if (url === "/api/devices") return Promise.resolve(Response.json({ devices: [] }));
  if (url === "/api/health") return Promise.resolve(Response.json({ ok: true }));
  if (url === "/api/update/now") return Promise.resolve(Response.json({ now: pcNow() }));
  if (url === "/api/update/state") return Promise.resolve(Response.json(w.state));
  if (url === "/api/update/install" && init?.method === "POST") {
    const before = Number(JSON.parse(String(init.body ?? "{}")).before);
    const mode = w.onPost(w, before);
    const reply = pcPost(before);
    reply.catch(() => {});
    if (mode === "drop") return Promise.reject(new TypeError("Failed to fetch"));
    if (mode === "hang") { w.line = "silent"; return hang(signal); }
    return reply;
  }
  return Promise.resolve(Response.json({}));
}

/** What the PC does with a press: the bridge acts only before its deadline, and only from downloaded. */
function pcPost(before: number): Promise<Response> {
  if (!w.pcUp) return Promise.reject(new TypeError("Failed to fetch"));
  const cap = Math.min(before || Infinity, pcNow() + 6_000);
  const acted = pcNow() <= cap && w.state.status === "downloaded";
  w.posts.push({ before, at: pcNow(), acted });
  if (pcNow() > cap) return Promise.resolve(Response.json({ error: "update bridge: HTTP 409" }, { status: 502 }));
  const reply = { ...w.state };
  if (acted) restartPc();
  return Promise.resolve(Response.json(reply));
}

let restartTimer: ReturnType<typeof setTimeout> | undefined;
function restartPc() {
  w.state = { ...w.state, status: "installing" };
  w.pcUp = false;
  FakeEventSource.all.at(-1)?.onerror?.();
  restartTimer = setTimeout(() => {
    w.pcUp = true;
    w.state = { status: "idle", appVersion: NEW, checked: true };
  }, 20_000);
}

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** The phone's stream comes back: a new hello on the newest EventSource, as after a PC restart. */
async function streamBack() {
  await act(async () => {
    const es = FakeEventSource.all.at(-1)!;
    es.readyState = 1;
    es.onopen?.();
    es.emit({ kind: "hello", resumed: false, cursor: "c:9" }, "c:9");
  });
  await tick(100);
}

async function mount(locale: "en" | "ko" = "en") {
  applyLocale(locale);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdatesRow))));
  await act(async () => {
    const es = FakeEventSource.all.at(-1)!;
    es.readyState = 1;
    es.onopen?.();
    es.emit({ kind: "hello", resumed: false, cursor: "c:1" }, "c:1");
  });
  await tick(50);
  expect(host.querySelector("button")).not.toBeNull();
}

const text = () => host.textContent ?? "";
const button = () => host.querySelector<HTMLButtonElement>("button")!;
const press = () => act(async () => button().click());

/** Steps time and records what the person reads each second. */
async function watch(seconds: number) {
  const seen: string[] = [];
  for (let i = 0; i < seconds; i++) {
    await tick(1_000);
    seen.push(text());
  }
  return seen;
}

beforeEach(async () => {
  vi.resetModules();
  ({ applyLocale, I18nProvider } = await import("@/lib/i18n"));
  ({ UpdatesRow } = await import("../components/SettingsModal"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"], now: 1_800_000_000_000 });
  FakeEventSource.all = [];
  Reflect.deleteProperty(window, "ogb");
  vi.stubGlobal("EventSource", FakeEventSource);
  w = { line: "ok", pcUp: true, skew: 0, state: { status: "downloaded", version: NEW, appVersion: OLD, checked: true }, posts: [], onPost: () => "answer", queued: [] };
  vi.stubGlobal("fetch", vi.fn(answer));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  clearTimeout(restartTimer);
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("B: a good press reads Restarting until the PC is back, then the new version", async () => {
  await mount();
  await press();
  const seen = await watch(25);
  await streamBack();
  expect(w.posts.filter((p) => p.acted)).toHaveLength(1);
  expect.soft(seen.findIndex((s) => FAIL.test(s)), seen.find((s) => FAIL.test(s))).toBe(-1);
  expect(seen.slice(0, 19).every((s) => /Restarting/.test(s))).toBe(true);
  expect(text()).toContain(`v${NEW}`);
  expect(text()).not.toMatch(/Restarting/);
});

it("B: the line breaking right after the PC took the press never reads as failed", async () => {
  w.onPost = () => "drop";
  await mount();
  await press();
  const seen = await watch(25);
  await streamBack();
  expect(w.posts.filter((p) => p.acted)).toHaveLength(1);
  expect.soft(seen.findIndex((s) => FAIL.test(s)), seen.find((s) => FAIL.test(s))).toBe(-1);
  expect(text()).toContain(`v${NEW}`);
});

for (const hole of [4, 8, 12]) {
  it(`B: a ${hole} s silent hole right after the PC took the press never reads as failed`, async () => {
    w.onPost = () => "hang";
    await mount();
    await press();
    const seen = await watch(hole);
    w.line = "ok";
    seen.push(...(await watch(25 - hole)));
    await streamBack();
    expect(w.posts.filter((p) => p.acted)).toHaveLength(1);
    expect.soft(seen.findIndex((s) => FAIL.test(s)), seen.find((s) => FAIL.test(s))).toBe(-1);
    expect(text()).toContain(`v${NEW}`);
  });
}

it("D: a PC that is really gone after the press ends in one sentence and Restart again, never a spinner forever", async () => {
  w.onPost = (world) => { world.pcUp = false; return "drop"; };
  await mount();
  await press();
  await watch(320);
  expect(text()).not.toMatch(/Restarting/);
  expect(text()).toMatch(FAIL);
  expect(button().disabled).toBe(false);
});

it("D: a PC that never took the press (line silent from the start) reads one sentence and nothing runs later", async () => {
  await mount();
  w.line = "silent";
  await press();
  const seen = await watch(40);
  const failedAt = seen.findIndex((s) => FAIL.test(s));
  w.line = "ok";
  for (const deliver of w.queued.splice(0)) deliver();
  await watch(2);
  expect(failedAt).toBeGreaterThanOrEqual(0);
  expect(w.posts.filter((p) => p.acted)).toEqual([]);
  expect(button().disabled).toBe(false);
});

for (const skew of [-5 * 60_000, 5 * 60_000]) {
  it(`E: a phone clock ${skew / 60_000} min off still restarts once, deadline on the PC's clock`, async () => {
    w.skew = skew;
    await mount();
    await press();
    const seen = await watch(25);
    await streamBack();
    expect(w.posts).toHaveLength(1);
    expect(w.posts[0]!.acted).toBe(true);
    expect(w.posts[0]!.before - w.posts[0]!.at).toBeLessThan(15_000);
    expect.soft(seen.findIndex((s) => FAIL.test(s)), seen.find((s) => FAIL.test(s))).toBe(-1);
    expect(text()).toContain(`v${NEW}`);
  });
}

it("C: pressing many times on the phone sends one press", async () => {
  await mount();
  await act(async () => { button().click(); button().click(); button().click(); });
  await watch(3);
  await press();
  expect(w.posts).toHaveLength(1);
});
