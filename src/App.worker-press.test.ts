// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import App from "./App";
import { clearLivePaneCache } from "@/components/ChatView";
import { closeShow } from "@/lib/show-pane";
import { lastViewedPanes } from "@/lib/terminal-panes";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

// oxlint-disable-next-line anti-slop/no-module-mocking -- The DOM harness has no canvas.
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  options = {};
  cols = 80;
  rows = 24;
  buffer = { active: { viewportY: 0, baseY: 0 } };
  loadAddon() {}
  open() {}
  focus() {}
  dispose() {}
  refresh() {}
  resize() {}
  write(_data: string, done?: () => void) { done?.(); }
  onData() { return { dispose() {} }; }
  onBinary() { return { dispose() {} }; }
  attachCustomKeyEventHandler() {}
  getSelectionPosition() {}
} }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- Sizing needs a browser.
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- Link detection needs a browser.
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class { dispose() {} } }));

type Pane = { sessionId: string; label: string | null; main: boolean; generation: number; changedAt: number; workerActivity?: { state: string; at: number } };
const MAIN: Pane = { sessionId: "main-1", label: null, main: true, generation: 1, changedAt: 1 };
let root: Root | null = null;
let host: HTMLElement | null = null;

async function open(desktop: boolean, helpers = 1) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
  const base = Date.now();
  const panes: Pane[] = [{ ...MAIN }];
  const messages: Array<Record<string, unknown>> = [];
  const launch = (n: number) => {
    const sessionId = `${String(n).repeat(8)}-pane`;
    panes.push({ sessionId, label: `WORK-${n}`, main: false, generation: 1, changedAt: Date.now(), workerActivity: { state: "working", at: Date.now() } });
    return { id: `l${n}`, at: base - 60_000 + n * 1_000, role: "bot", kind: "launch", text: `Launched WORK-${n}\nLabel: WORK-${n}\nSession: ${sessionId}` };
  };
  for (let n = 1; n <= helpers; n++) messages.push(launch(n));
  const bot = { id: "b1", threadId: "t1", name: "Scout", messages, modelSelection: { instanceId: "inst", model: "m" } };
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [bot], groups: [], selectedId: "b1" }));
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const live: Array<{ onmessage: ((event: { data: string; lastEventId: string }) => void) | null }> = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("EventSource", class { onmessage = null; onopen = null; onerror = null; close = vi.fn(); addEventListener = vi.fn(); removeEventListener = vi.fn(); constructor() { live.push(this); } });
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: /pointer: fine|min-width/.test(query) && !query.includes("max-width"), media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(() => true),
  }));
  const reads: number[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    if (path === "/api/config") return json({ features: { terminalLive: true } });
    if (path === "/api/bots") return json({ bots: [{ ...bot, messages: [...messages] }], groups: [], computerControl: {} });
    if (path === "/api/bots/b1/terminal") {
      reads.push(Date.now());
      const sessionId = url.searchParams.get("sessionId");
      if (sessionId && !panes.some((pane) => pane.sessionId === sessionId)) return json({ error: "Unknown terminal" }, 404);
      return json({ sessionId: sessionId ?? MAIN.sessionId, generation: 1, screenText: "ready", panes: panes.map((pane) => ({ ...pane })) });
    }
    if (path === "/api/bots/b1/terminal/live") {
      const sessionId = url.searchParams.get("sessionId") ?? MAIN.sessionId;
      if (!panes.some((pane) => pane.sessionId === sessionId)) return json({ error: "Unknown terminal" }, 409);
      const frame = { kind: "snapshot", lease: "lease", sessionId, generation: 1, output: "ready", seq: 5, cols: 80, rows: 24, exitCode: null };
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
          init?.signal?.addEventListener("abort", () => { try { controller.close(); } catch { /* already closed */ } });
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (/^\/api\/bots\/b1\/terminal\/(start|input|resize|lease)$/.test(path)) return json({ ok: true });
    return new Promise<Response>(() => {});
  }));
  if (desktop) Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: {
    readBot: vi.fn(async () => ({ panes: panes.map((pane) => ({ ...pane })) })),
    open: vi.fn(async (input: { sessionId?: string }) => {
      const id = input.sessionId ?? MAIN.sessionId;
      if (!panes.some((pane) => pane.sessionId === id)) throw new Error("Unknown terminal");
      return { id, cwd: "C:\\work", shell: "pwsh.exe", output: "ready", seq: 0, exitCode: null };
    }),
    write: vi.fn(async () => {}), resize: vi.fn(async () => {}), cancelOpen: vi.fn(async () => true),
    onData: () => () => {}, onExit: () => () => {}, onError: () => () => {}, onOpened: () => () => {}, onClosed: () => () => {},
  } } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(App)));
  const pushed = (frame: Record<string, unknown>) => act(async () => { for (const stream of live) stream.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }); });
  const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const row = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("main [data-worker-run] button[data-list-press]")].find((item) => item.textContent?.includes(label));
  const screen = () => {
    const aside = document.querySelector<HTMLElement>("aside[data-tab]:not([data-closing])");
    if (!aside) return "side pane shut";
    const tabs = [...aside.querySelectorAll<HTMLElement>("[data-pane-tab]")].map((tab) => tab.textContent?.trim() || tab.dataset.paneTab);
    const terminal = aside.dataset.tab === "terminal" ? aside.querySelector("[data-pane-terminal]") : null;
    const failed = terminal?.textContent?.includes("Unknown terminal") ? " + Unknown terminal" : "";
    return `${terminal?.querySelector("header h1")?.textContent ?? aside.dataset.tab}${failed} [tabs ${tabs.join(", ")}]`;
  };
  return {
    panes, reads, screen, later, pushed,
    key: (code: string, init: KeyboardEventInit) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true, ...init })); }),
    // A row opens a terminal once its pane is known to be live; before that it folds its report open.
    ready: (label: string) => vi.waitFor(() => {
      const found = row(label);
      if (!found || found.hasAttribute("aria-expanded")) throw new Error(`${label} opens no terminal yet`);
      return found;
    }, { timeout: 8_000 }),
    click: async (label: string) => { const found = row(label)!; await act(async () => found.click()); },
    helper: async (n: number) => {
      const message = launch(n);
      messages.push(message);
      await pushed({ kind: "message", threadId: "t1", message });
    },
    row,
    close: async (n: number) => {
      const message = { ...messages[n - 1], workerActivity: { state: "ended", at: Date.now(), open: false } };
      await pushed({ kind: "message.patch", threadId: "t1", message });
    },
    hello: () => pushed({ kind: "hello", resumed: false, cursor: "s:0" }),
    until: (text: string) => vi.waitFor(() => { if (!screen().includes(text)) throw new Error(`${screen()} instead of ${text}`); }, { timeout: 8_000 }),
  };
}

afterEach(async () => {
  await act(async () => root?.unmount());
  closeShow();
  host?.remove();
  root = null;
  host = null;
  delete window.ogb;
  lastViewedPanes.clear();
  clearLivePaneCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([0, 5_000, 60_000])("opens a helper that started %i ms after the terminal was shut with one press", async (gap) => {
  const f = await open(false);
  await f.hello();
  await f.ready("WORK-1");
  await f.click("WORK-1");
  await f.until("Terminal / WORK-1");
  await f.key("Backquote", { ctrlKey: true });
  expect(f.screen()).toBe("side pane shut");
  await f.later(gap);
  await f.helper(2);
  await f.ready("WORK-2");
  await f.click("WORK-2");
  await f.later(4_000);
  expect(f.screen()).toContain("Terminal / WORK-2");
});

it.each([0, 400, 900, 1_400, 1_900])("opens a helper that started beside the open terminal with one press, %i ms after the last look at the list", async (phase) => {
  const f = await open(false);
  await f.hello();
  await f.ready("WORK-1");
  await f.key("Backquote", { ctrlKey: true });
  await f.until("Terminal / Scout");
  await f.later(4_000);
  const count = f.reads.length;
  while (f.reads.length === count) await f.later(50);
  await f.later(phase);
  await f.helper(2);
  await f.ready("WORK-2");
  await f.click("WORK-2");
  await f.later(4_000);
  expect(f.screen()).toContain("Terminal / WORK-2");
});

it.each([["browser", "first"], ["browser", "again"], ["app", "first"], ["app", "again"]] as const)("keeps the open tab when the pressed helper has just gone, in the %s, terminal opened %s", async (where, time) => {
  const f = await open(where === "app");
  await f.hello();
  await f.ready("WORK-1");
  if (time === "again") {
    await f.key("Backquote", { ctrlKey: true });
    await f.until("Terminal / Scout");
    await f.key("Backquote", { ctrlKey: true });
  }
  await f.key("KeyW", { altKey: true });
  await f.until("workers");
  f.panes.splice(1, 1);
  await f.click("WORK-1");
  await f.later(4_000);
  expect(f.screen()).toMatch(/\[tabs .*Workers\]/);
});

it.each(["browser", "app"] as const)("keeps the open terminal when the pressed helper has just gone, in the %s", async (where) => {
  const f = await open(where === "app");
  await f.hello();
  await f.ready("WORK-1");
  await f.key("Backquote", { ctrlKey: true });
  await f.until("Terminal / Scout");
  f.panes.splice(1, 1);
  await f.click("WORK-1");
  await f.later(4_000);
  expect(f.screen()).toContain("Terminal / Scout");
});

it("drops a helper from Workers as soon as its launch row says it closed, before the next look at the list", async () => {
  const f = await open(false, 2);
  await f.hello();
  await f.ready("WORK-1");
  await f.key("KeyW", { altKey: true });
  await f.until("workers");
  const list = () => [...document.querySelectorAll<HTMLButtonElement>('aside[data-tab="workers"] [data-worker-list] li button[data-list-press]')].map((item) => item.dataset.listPress);
  await vi.waitFor(() => expect(list()).toHaveLength(2));
  const reads = f.reads.length;
  await f.close(1);
  expect(f.reads).toHaveLength(reads);
  expect(list()).toEqual([f.panes[2].sessionId]);
  expect(f.row("WORK-1")?.hasAttribute("aria-expanded")).toBe(true);
});

it.each([[2, 1, true], [20, 10, false]] as const)("presses a Workers row among %i helpers, WORK-%i, gone %s", async (count, n, gone) => {
  const f = await open(false, count);
  await f.hello();
  await f.ready("WORK-1");
  await f.key("KeyW", { altKey: true });
  await f.until("workers");
  const list = () => [...document.querySelectorAll<HTMLButtonElement>('aside[data-tab="workers"] [data-worker-list] li button[data-list-press]')];
  await vi.waitFor(() => expect(list()).toHaveLength(count));
  const before = f.screen();
  const { sessionId, label } = f.panes[n];
  const row = list().find(item => item.dataset.listPress === sessionId)!;
  expect(row.textContent).toContain(label);
  if (count === 20) expect([10, 11]).toContain(list().indexOf(row) + 1);
  const pointer = (type: string) => row.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 1, isPrimary: true }));
  await act(async () => { pointer("pointerdown"); });
  if (gone) f.panes.splice(n, 1);
  const reads = f.reads.length;
  await act(async () => { pointer("pointerup"); row.click(); });
  await act(async () => vi.dynamicImportSettled());
  await vi.waitFor(() => expect(f.reads.length).toBeGreaterThan(reads));
  if (gone) expect(f.screen()).toBe(before);
  else await f.until(`Terminal / ${label}`);
});
