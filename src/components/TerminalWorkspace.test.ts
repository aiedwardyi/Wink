import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Bot, ScrollText } from "lucide-react";
import { afterEach, expect, it, onTestFinished, vi, type Mock } from "vitest";

type MockTermLink = { text: string; activate: (event: MouseEvent, text: string) => void };
type MockLinksOptions = {
  hover?: (event: MouseEvent, text: string, location?: unknown) => void;
  leave?: (event: MouseEvent, text: string) => void;
};
type MockLinksAddon = {
  handler?: (event: MouseEvent, url: string) => void;
  options?: MockLinksOptions;
  dispose: Mock;
};

// submittedAgo is elapsed wall time, so only its presence is pinned.
const resumeBody = (sessionId: string, afterMessageId?: string) => expect.toSatisfy((body: string) => {
  const { submittedAgo, ...rest } = JSON.parse(body);
  return Number.isInteger(submittedAgo) && JSON.stringify(rest) === JSON.stringify({ sessionId, afterMessageId });
});

const terminal = vi.hoisted(() => {
  let onDataCb: ((data: string) => void) | null = null;
  let onBinaryCb: ((data: string) => void) | null = null;
  let keyHandler: ((event: KeyboardEvent) => boolean) | null = null;
  let linkProvider: { provideLinks: (line: number, cb: (links: MockTermLink[]) => void) => void } | null = null;
  return {
    options: { disableStdin: true } as {
      disableStdin: boolean;
      fontFamily?: string;
      fontSize?: number;
      theme?: unknown;
      linkHandler?: {
        activate: (event: MouseEvent, text: string, range: unknown) => void;
        hover?: (event: MouseEvent, text: string) => void;
        leave?: (event: MouseEvent, text: string) => void;
      } | null;
    },
    cols: 80,
    rows: 24,
    write: vi.fn((data: string, cb?: () => void) => {
      // Historical DA query in a replayed snapshot must emit an emulator reply.
      if (String(data).includes("\x1b[c") || String(data).includes("\x1b[0c")) {
        onDataCb?.("\x1b[?1;2c");
      }
      if (typeof cb === "function") queueMicrotask(cb);
    }),
    focus: vi.fn(),
    dispose: vi.fn(),
    refresh: vi.fn(),
    resize: vi.fn(),
    open: vi.fn(),
    loadAddon: vi.fn((addon: { activate?: (host: object) => void }) => {
      addon.activate?.(terminal);
    }),
    registerLinkProvider: vi.fn((provider: { provideLinks: (line: number, cb: (links: MockTermLink[]) => void) => void }) => {
      linkProvider = provider;
      return { dispose: vi.fn() };
    }),
    attachCustomKeyEventHandler: vi.fn((cb: (event: KeyboardEvent) => boolean) => {
      keyHandler = cb;
    }),
    hasSelection: vi.fn(() => false),
    getSelection: vi.fn(() => ""),
    clearSelection: vi.fn(),
    getSelectionPosition: vi.fn((): { start: { x: number; y: number }; end: { x: number; y: number } } | undefined => undefined),
    select: vi.fn(),
    scrollToTop: vi.fn(),
    scrollToLine: vi.fn(),
    buffer: { active: { viewportY: 0, baseY: 0, getLine: (_row: number): { translateToString(): string } | undefined => undefined } },
    input: vi.fn(),
    modes: { bracketedPasteMode: false },
    onData: vi.fn((cb: (data: string) => void) => {
      onDataCb = cb;
      return { dispose: vi.fn() };
    }),
    onBinary: vi.fn((cb: (data: string) => void) => {
      onBinaryCb = cb;
      return { dispose: vi.fn() };
    }),
    __emitData(data: string) { onDataCb?.(data); },
    __emitBinary(data: string) { onBinaryCb?.(data); },
    __emitKey(event: KeyboardEvent) { return keyHandler?.(event); },
    __provideLinks(line: number, cb: (links: MockTermLink[]) => void) { linkProvider?.provideLinks(line, cb); },
  };
});
// oxlint-disable-next-line anti-slop/no-module-mocking -- The DOM harness has no canvas; the bridge event ordering remains under test.
vi.mock("@xterm/xterm", () => ({ Terminal: class { constructor() { return terminal; } } }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- Terminal sizing needs a real browser and is covered by packaged QA.
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
const webLinks = vi.hoisted(() => ({ instances: [] as MockLinksAddon[] }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- The harness has no canvas; capture the handler and re-list written http(s) links.
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    handler: ((event: MouseEvent, url: string) => void) | undefined;
    options: MockLinksOptions | undefined;
    dispose: Mock = vi.fn();
    constructor(handler?: (event: MouseEvent, url: string) => void, options?: MockLinksOptions) {
      this.handler = handler;
      this.options = options;
      webLinks.instances.push(this);
    }
    activate(host: typeof terminal) {
      host.registerLinkProvider({
        provideLinks: (_line: number, cb: (links: MockTermLink[]) => void) => {
          const seen = new Set<string>();
          const links: MockTermLink[] = [];
          for (const [text] of host.write.mock.calls) {
            for (const url of String(text).match(/https?:\/\/[^\s"'<>]+/g) ?? []) {
              if (seen.has(url)) continue;
              seen.add(url);
              const handler = this.handler;
              links.push({ text: url, activate: (event) => handler?.(event, url) });
            }
          }
          cb(links);
        },
      });
    }
  },
}));
// oxlint-disable-next-line anti-slop/no-module-mocking -- Folder persist uses the shared store; keep this harness free of SSE.
vi.mock("@/state/store", async () => {
  const actual = await vi.importActual<typeof import("@/state/store")>("@/state/store");
  return {
    ...actual,
    useStoreDispatch: () => vi.fn(),
    useStore: () => ({ state: {}, dispatch: vi.fn() }),
    api: vi.fn(),
  };
});
import { lastViewedPanes } from "@/lib/terminal-panes";
import { TerminalWorkspace, folderBasename, pickInitialPane } from "./TerminalWorkspace";
import { ProviderMark } from "./ProviderIcons";
import { applyTerminalMatch } from "@/lib/terminal-appearance";
import { api, initialState, reducer, type Bot as BotState, type Message } from "@/state/store";

let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
type LiveOutput = import("@/lib/web-terminal-bridge").LiveOutput;
type TerminalBridge = NonNullable<NonNullable<Window["ogb"]>["terminal"]>;
type TerminalSnapshot = Extract<Awaited<ReturnType<TerminalBridge["open"]>>, { id: string }>;
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
  vi.unstubAllGlobals();
  delete window.ogb;
  vi.clearAllMocks();
  webLinks.instances.length = 0;
  lastViewedPanes.clear();
  window.localStorage.removeItem("omb-terminal-match-profile");
});

function mountBridge(bridge: TerminalBridge, bot = { id: "bot-1", name: "Desk", cwd: "C:\\work" as string | null }) {
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: undefined } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return bot;
}

it("joins the snapshot to live output once and retains the renderer across visibility changes", async () => {
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  let resolveOpen!: (value: TerminalSnapshot) => void;
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  const unsubscribe = vi.fn();
  const open = vi.fn(() => new Promise<TerminalSnapshot>((resolve) => { resolveOpen = resolve; }));
  const appearance = vi.fn(async () => ({ profileName: "PowerShell", fontFamily: "Example Nerd Font", fontSize: 16, theme: { background: "#303446", red: "#e78284" } }));
  const bridge: TerminalBridge = { appearance, open, write: vi.fn(), resize: vi.fn(async () => {}), onData: (cb) => { receive = cb; return unsubscribe; }, onExit: () => unsubscribe };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge } });
  const bot = { id: "bot-1", name: "Desk", cwd: "C:\\work" };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = (visible: boolean) => root.render(createElement(TerminalWorkspace, { bot, visible, focusBlocked: false, onClose: vi.fn() }));
  await act(async () => render(true));
  const find = document.body.appendChild(document.createElement("input"));
  find.setAttribute("data-chat-find", "");
  find.focus();
  terminal.focus.mockClear();
  await act(async () => {
    receive({ id: "session-1", data: "already in snapshot", seq: 1 });
    receive({ id: "session-1", data: "next", seq: 2 });
    resolveOpen({ id: "session-1", cwd: "C:\\work", shell: "pwsh.exe", output: "snapshot", seq: 1, exitCode: null });
  });
  await act(async () => { await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["snapshot", "next"]);
  find.remove();
  expect(terminal.focus).not.toHaveBeenCalled();
  expect(host.textContent).toContain("work");
  await act(async () => render(false));
  await act(async () => { receive({ id: "session-1", data: "while hidden", seq: 3 }); });
  await act(async () => render(true));
  expect(open.mock.calls.length).toBeGreaterThanOrEqual(1);
  expect(terminal.dispose).not.toHaveBeenCalled();
  expect(terminal.write).toHaveBeenLastCalledWith("while hidden");
  await act(async () => applyTerminalMatch(true));
  expect(terminal.options).toMatchObject({ fontFamily: '"Example Nerd Font", monospace', fontSize: 16, theme: { background: "#303446", red: "#e78284" }, minimumContrastRatio: 4.5 });
  await act(async () => applyTerminalMatch(false));
  expect(terminal.options).toMatchObject({ fontSize: 13, minimumContrastRatio: 4.5 });
});

function terminalReader() {
  const buffer = terminal.buffer.active;
  onTestFinished(() => { terminal.buffer.active = buffer; });
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open: vi.fn(async ({ botId }) => ({ id: `session-${botId}`, cwd: "C:\\work", shell: "pwsh.exe", output: "rows", seq: 1, exitCode: null })), write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() };
  mountBridge(bridge);
  return async (id: string) => {
    await act(async () => root.render(createElement(TerminalWorkspace, { key: id, bot: { id, name: id, cwd: "C:\\work" }, visible: true, focusBlocked: false, onClose: vi.fn() })));
    await act(async () => { await Promise.resolve(); });
  };
}

it("comes back to the rows somebody read and marked, also when the oldest rows are gone", async () => {
  const visit = terminalReader();
  const lines = (from: number) => ({ viewportY: 40, baseY: 40, getLine: (row: number) => ({ translateToString: () => `row ${from + row}` }) });
  terminal.buffer.active = lines(0);
  await visit("reader");
  expect(terminal.scrollToLine).not.toHaveBeenCalled();
  terminal.buffer.active = { ...lines(0), viewportY: 12 };
  terminal.getSelectionPosition.mockReturnValueOnce({ start: { x: 3, y: 14 }, end: { x: 5, y: 15 } });
  await visit("other");
  expect(terminal.scrollToLine).not.toHaveBeenCalled();
  terminal.buffer.active = lines(2);
  await visit("reader");
  expect(terminal.scrollToLine.mock.calls).toEqual([[10]]);
  expect(terminal.select.mock.calls).toEqual([[3, 12, 82]]);
  await visit("other");
  await visit("reader");
  expect(terminal.scrollToLine).toHaveBeenCalledTimes(1);
});

it.each(["unique", "changed", "repeated"])("restores a mark below repeated status lines only when the passage is clear (%s)", async (kind) => {
  const visit = terminalReader();
  const rows = Array.from({ length: 5100 }, (_, at) => "row-" + String(at).padStart(4, "0"));
  for (const at of [200, 210]) rows.splice(at, 3, "building", "checking", "waiting");
  const lines = (from: number) => ({ viewportY: 5000, baseY: 5000, getLine: (row: number) => ({ translateToString: () => rows[from + row]! }) });
  terminal.buffer.active = lines(0);
  await visit("reader");
  terminal.buffer.active.viewportY = 200;
  terminal.getSelectionPosition.mockReturnValueOnce({ start: { x: 0, y: 204 }, end: { x: 8, y: 204 } });
  await visit("other");
  if (kind === "changed") rows[204] = "replaced";
  if (kind === "repeated") rows.copyWithin(210, 200, 205);
  terminal.buffer.active = lines(10);
  await visit("reader");
  if (kind === "unique") {
    expect(terminal.scrollToLine.mock.calls).toEqual([[190]]);
    expect(terminal.select.mock.calls).toEqual([[0, 194, 8]]);
  } else expect(terminal.select).not.toHaveBeenCalled();
});

it("changes only terminal font size on Ctrl-wheel", async () => {
  const open = vi.fn(async () => ({ id: "session-zoom", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() };
  mountBridge(bridge);
  await act(async () => root.render(createElement(TerminalWorkspace, { bot: { id: "bot-zoom", name: "Zoom", cwd: "C:\\work" }, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); });
  terminal.options.fontSize = 13;
  const pane = host.querySelector<HTMLElement>("[data-orbit-terminal]");
  if (!pane) throw new Error("terminal pane did not render");
  const target = pane.firstElementChild as HTMLElement;
  const zoomIn = new window.Event("wheel", { bubbles: true, cancelable: true }) as WheelEvent;
  Object.defineProperties(zoomIn, { deltaY: { value: -120 }, ctrlKey: { value: true } });
  await act(async () => { target.dispatchEvent(zoomIn); });
  expect(terminal.options.fontSize).toBe(14);
  const zoomOut = new window.Event("wheel", { bubbles: true, cancelable: true }) as WheelEvent;
  Object.defineProperties(zoomOut, { deltaY: { value: 120 }, ctrlKey: { value: true } });
  await act(async () => { target.dispatchEvent(zoomOut); });
  expect(terminal.options.fontSize).toBe(13);
});

it("does not open a shell while the overlay is hidden after remount", async () => {
  const open = vi.fn(async () => ({ id: "session-1", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() };
  mountBridge(bridge, { id: "bot-hidden", name: "Hidden", cwd: null });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot: { id: "bot-hidden", name: "Hidden", cwd: null }, visible: false, focusBlocked: false, onClose: vi.fn() })));
  expect(open).not.toHaveBeenCalled();
});

it("shows a neutral choose-folder state instead of throwing on needsFolder", async () => {
  const open = vi.fn(async () => ({ needsFolder: true as const, reason: "explicit-unavailable" }));
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() };
  Object.defineProperty(window, "ogb", {
    configurable: true,
    value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) },
  });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const bot = { id: "bot-missing", name: "Missing", cwd: "D:\\gone" };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => {});
  expect(host.textContent).toMatch(/unavailable|Choose a folder|폴더/i);
  expect(host.textContent).not.toMatch(/Error invoking remote method/i);
});

it("does not write device-attribute replies from historical replay to the PTY", async () => {
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const write = vi.fn(async () => {});
  const open = vi.fn(async () => ({
    id: "session-da",
    cwd: "C:\\work",
    shell: "pwsh.exe",
    output: "prompt\x1b[c more",
    seq: 4,
    exitCode: null,
  }));
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write,
    resize: vi.fn(async () => {}),
    onData: () => vi.fn(),
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-da", name: "DA", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write).toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  // After replay completes, genuine live emulator replies must reach the PTY.
  await act(async () => { terminal.__emitData("\x1b[?1;2c"); });
  expect(write).toHaveBeenCalledWith("session-da", "\x1b[?1;2c");
});

it("forwards Enter to the PTY after a full-screen turn settles", async () => {
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  const write = vi.fn(async () => {});
  const open = vi.fn(async () => ({
    id: "session-tui",
    cwd: "C:\\work",
    shell: "pwsh.exe",
    output: "\x1b[?1049hprompt",
    seq: 1,
    exitCode: null as number | null,
  }));
  const bot = mountBridge({
    appearance: vi.fn(async () => null),
    open,
    write,
    resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  });
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot, visible: true, focusBlocked: false, onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.options.disableStdin).toBe(false);
  await act(async () => { terminal.__emitData("first\r"); });
  expect(write).toHaveBeenCalledWith("session-tui", "first\r");
  write.mockClear();
  await act(async () => {
    receive({ id: "session-tui", data: "\x1b[?2026h\x1b[5;1Hdone\x1b[?2026l", seq: 2 });
  });
  expect(terminal.options.disableStdin).toBe(false);
  await act(async () => { terminal.__emitData("\r"); });
  expect(write).toHaveBeenCalledWith("session-tui", "\r");
  await act(async () => { terminal.__emitData("second\r"); });
  expect(write).toHaveBeenCalledWith("session-tui", "second\r");
});

it.each([true, false])("reapplies DEC modes without moving the cursor, full screen=%s", async (active) => {
  const output = "\x1b[?1049hscreen" + (active ? "" : "\x1b[?1049lmore\r\n$ ");
  const open = vi.fn(async () => ({
    id: "session-modes",
    cwd: "C:\\work",
    shell: "pwsh.exe",
    output,
    modes: [1, 25, 1000, 1002, 1004, 1006, 1015, 2004, ...(active ? [1049] : [])],
    resetModes: active ? [] : [7, 1049],
    seq: 1,
    exitCode: null as number | null,
  }));
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() };
  const bot = mountBridge(bridge, { id: "bot-modes", name: "Modes", cwd: "C:\\work" });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual([
    output,
    (active ? "" : "\x1b[?7l") + "\x1b[?1h\x1b[?25h\x1b[?1000h\x1b[?1002h\x1b[?1004h\x1b[?1006h\x1b[?1015h\x1b[?2004h",
  ]);
});

it("queues live output until historical replay finishes and preserves seq order", async () => {
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  let resolveOpen!: (value: TerminalSnapshot) => void;
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  let writeCb: (() => void) | undefined;
  terminal.write.mockImplementation((data: string, cb?: () => void) => {
    if (String(data) === "SNAP") {
      writeCb = cb;
      return;
    }
    if (typeof cb === "function") queueMicrotask(cb);
  });
  const open = vi.fn(() => new Promise<TerminalSnapshot>((resolve) => { resolveOpen = resolve; }));
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write: vi.fn(),
    resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-q", name: "Queue", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => {
    resolveOpen({ id: "session-q", cwd: "C:\\work", shell: "pwsh.exe", output: "SNAP", seq: 1, exitCode: null });
  });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SNAP"]);
  await act(async () => {
    receive({ id: "session-q", data: "live-b", seq: 3 });
    receive({ id: "session-q", data: "live-a", seq: 2 });
  });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SNAP"]);
  await act(async () => { writeCb?.(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SNAP", "live-a", "live-b"]);
});

it("shows header folder controls for a private workspace", async () => {
  const open = vi.fn(async () => ({ id: "session-p", cwd: "C:\\Users\\private", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() };
  Object.defineProperty(window, "ogb", {
    configurable: true,
    value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) },
  });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-p", name: "Chief of Staff", cwd: null },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); });
  expect(host.textContent).toMatch(/Private workspace/i);
  expect(host.textContent).toContain("Chief of Staff");
});

it("persists a header folder choice without restarting a live session", async () => {
  const open = vi.fn(async () => ({ id: "session-f", cwd: "C:\\old", shell: "pwsh.exe", output: "hi", seq: 1, exitCode: null }));
  const pickFolder = vi.fn(async () => "C:\\AI Newsroom");
  vi.mocked(api).mockResolvedValue({ bot: { id: "bot-f", name: "News", cwd: "C:\\AI Newsroom" } });
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const bot = { id: "bot-f", name: "News", cwd: "C:\\old" };
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(open).toHaveBeenCalledTimes(1);
  const folderBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("old"));
  expect(folderBtn).toBeTruthy();
  await act(async () => { folderBtn!.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(pickFolder).toHaveBeenCalled();
  expect(api).toHaveBeenCalledWith("/api/bots/bot-f", expect.objectContaining({ method: "PATCH" }));
  expect(open).toHaveBeenCalledTimes(1);
});

it("folderBasename keeps root paths non-empty", () => {
  expect(folderBasename("/")).toBe("/");
  expect(folderBasename("///")).toBe("///");
  expect(folderBasename("\\")).toBe("\\");
  expect(folderBasename("C:\\")).toBe("C:");
  expect(folderBasename("/home/user")).toBe("user");
  expect(folderBasename("C:\\work\\orbit")).toBe("orbit");
});

it("same-id fallback preserves liveQueue events from the restart IPC gap", async () => {
  const snapshot = { id: "session-gap", cwd: "C:\\work", shell: "pwsh.exe", output: "SCROLLBACK", seq: 2, exitCode: null as number | null, launchProject: "C:\\elsewhere" };
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  let resolveFallback!: (value: typeof snapshot) => void;
  const open = vi.fn(async (opts: { restart?: boolean }) => {
    if (opts.restart) return { needsFolder: true as const, reason: "explicit-unavailable" };
    if (open.mock.calls.length === 1) return { ...snapshot };
    return new Promise<typeof snapshot>((resolve) => { resolveFallback = resolve; });
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write: vi.fn(),
    resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-gap", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SCROLLBACK"]);
  const restartBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"));
  expect(restartBtn).toBeTruthy();
  await act(async () => { restartBtn!.click(); });
  const confirmBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal");
  expect(confirmBtn).toBeTruthy();
  await act(async () => { confirmBtn!.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  // PTY output during restart:true / restart:false IPC gap — seq in (lastSeq=2, resumed.seq=4].
  await act(async () => {
    receive({ id: "session-gap", data: "GAP_3", seq: 3 });
    receive({ id: "session-gap", data: "GAP_4", seq: 4 });
  });
  await act(async () => {
    resolveFallback({ ...snapshot, seq: 4, output: "SCROLLBACK\nGAP_3\nGAP_4" });
    await Promise.resolve();
    await Promise.resolve();
  });
  // Same-id path must not re-dump scrollback, but must drain the gap (not drop via seq > snapshot.seq).
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SCROLLBACK", "GAP_3", "GAP_4"]);
});

it("fallback resume after failed restart does not rewrite xterm scrollback", async () => {
  const snapshot = { id: "session-same", cwd: "C:\\work", shell: "pwsh.exe", output: "SCROLLBACK", seq: 2, exitCode: null as number | null, launchProject: "C:\\elsewhere" };
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  const open = vi.fn(async (opts: { restart?: boolean }) => {
    if (opts.restart) return { needsFolder: true as const, reason: "explicit-unavailable" };
    return { ...snapshot };
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write: vi.fn(),
    resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-fb", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SCROLLBACK"]);
  const restartBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"));
  expect(restartBtn).toBeTruthy();
  await act(async () => { restartBtn!.click(); });
  const confirmBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal");
  expect(confirmBtn).toBeTruthy();
  await act(async () => { confirmBtn!.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  // restart:true -> needsFolder, then restart:false resumes same id -- must not dump SCROLLBACK again
  expect(open.mock.calls.some((call) => call[0]?.restart === true)).toBe(true);
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SCROLLBACK"]);
  expect(host.textContent).not.toMatch(/unavailable|Choose a folder/i);
  // Same-id skip path must restore replayComplete so live output is not stuck in liveQueue.
  await act(async () => { receive({ id: "session-same", data: "LIVE_AFTER_FALLBACK", seq: 3 }); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SCROLLBACK", "LIVE_AFTER_FALLBACK"]);
  // finishAttach (resize + focus) must still run on the same-id path.
  expect(terminal.focus).toHaveBeenCalled();
});

it("does not flash needsFolder banner while restart fallback is pending", async () => {
  const snapshot = { id: "session-pending", cwd: "C:\\work", shell: "pwsh.exe", output: "SCROLLBACK", seq: 2, exitCode: null as number | null, launchProject: "C:\\elsewhere" };
  let resolveFallback!: (value: typeof snapshot) => void;
  const open = vi.fn(async (opts: { restart?: boolean }) => {
    if (opts.restart) return { needsFolder: true as const, reason: "explicit-unavailable" };
    if (open.mock.calls.length === 1) return { ...snapshot };
    return new Promise<typeof snapshot>((resolve) => { resolveFallback = resolve; });
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write: vi.fn(),
    resize: vi.fn(async () => {}),
    onData: () => vi.fn(),
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-pending", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const restartBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"));
  expect(restartBtn).toBeTruthy();
  await act(async () => { restartBtn!.click(); });
  const confirmBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal");
  expect(confirmBtn).toBeTruthy();
  await act(async () => { confirmBtn!.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  // Fallback open is still pending — choose-folder banner must not flash yet.
  expect(host.textContent).not.toMatch(/unavailable|Choose a folder/i);
  await act(async () => { resolveFallback({ ...snapshot }); await Promise.resolve(); await Promise.resolve(); });
  expect(host.textContent).not.toMatch(/unavailable|Choose a folder/i);
});

it("new-id fallback attach uses current bot cwd, not stale launchProject", async () => {
  const open = vi.fn(async (opts: { restart?: boolean }) => {
    if (opts.restart) return { needsFolder: true as const, reason: "explicit-unavailable" };
    if (open.mock.calls.length === 1) {
      return { id: "session-old", cwd: "C:\\old", shell: "pwsh.exe", output: "OLD", seq: 1, exitCode: null as number | null };
    }
    // Host GC'd the prior session — fallback returns a fresh id.
    return { id: "session-new", cwd: "C:\\new", shell: "pwsh.exe", output: "NEW", seq: 1, exitCode: null as number | null };
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write: vi.fn(),
    resize: vi.fn(async () => {}),
    onData: () => vi.fn(),
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = (cwd: string) => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-stale", name: "Desk", cwd },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  }));
  await act(async () => render("C:\\old"));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["OLD"]);
  // Mid-flight cwd change: mismatch banner shows old launch folder.
  await act(async () => render("C:\\new"));
  expect(host.textContent).toMatch(/Terminal started in a different folder/i);
  expect(host.textContent).toContain("C:\\old");
  const restartHere = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"));
  expect(restartHere).toBeTruthy();
  await act(async () => { restartHere!.click(); });
  const confirmBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal");
  expect(confirmBtn).toBeTruthy();
  await act(async () => { confirmBtn!.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  // New-id fallback must set launchProject from expectedProject (current cwd), clearing the mismatch banner.
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["OLD", "NEW"]);
  expect(host.textContent).not.toMatch(/Terminal started in a different folder/i);
  expect(host.textContent).not.toContain("C:\\old");
});

it("uses host launch metadata after switching bots", async () => {
  const snapshotA: TerminalSnapshot = { id: "session-a", cwd: "C:\\old", shell: "pwsh.exe", output: "A", seq: 1, exitCode: null, launchProject: "C:\\old" };
  const snapshotB: TerminalSnapshot = { id: "session-b", cwd: "C:\\other", shell: "pwsh.exe", output: "B", seq: 1, exitCode: null, launchProject: "C:\\other" };
  const open = vi.fn(async (opts: { botId: string; projectCwd?: string | null }) => opts.botId === "bot-a" ? snapshotA : snapshotB);
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write: vi.fn(),
    resize: vi.fn(async () => {}),
    onData: () => vi.fn(),
    onExit: () => vi.fn(),
  };
  mountBridge(bridge);
  const render = (bot: { id: string; name: string; cwd: string }) => root.render(createElement(TerminalWorkspace, {
    bot, visible: true, focusBlocked: false, onClose: vi.fn(),
  }));
  await act(async () => render({ id: "bot-a", name: "A", cwd: "C:\\old" }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  terminal.write.mockClear();
  await act(async () => render({ id: "bot-b", name: "B", cwd: "C:\\other" }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  await act(async () => render({ id: "bot-a", name: "A", cwd: "C:\\new" }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(open.mock.calls.map(([opts]) => opts.projectCwd)).toEqual(["C:\\old", "C:\\other", "C:\\new"]);
  expect(host.textContent).toContain("Terminal started in a different folder");
  expect(host.textContent).toContain("C:\\old");
});

it("starts a new shell from an exited session via New shell", async () => {
  let exitHandler: ((event: { id: string; exitCode: number }) => void) | null = null;
  let openCount = 0;
  const open = vi.fn(async (opts: { restart?: boolean }) => {
    openCount += 1;
    if (openCount === 1) {
      return { id: "session-dead", cwd: "C:\\work", shell: "pwsh.exe", output: "BEFORE_EXIT", seq: 1, exitCode: null as number | null };
    }
    expect(opts.restart).toBe(true);
    return { id: "session-fresh", cwd: "C:\\work", shell: "pwsh.exe", output: "AFTER_RESTART", seq: 1, exitCode: null as number | null };
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write: vi.fn(),
    resize: vi.fn(async () => {}),
    onData: () => vi.fn(),
    onExit: (cb) => { exitHandler = cb; return vi.fn(); },
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-dead", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["BEFORE_EXIT"]);
  expect(exitHandler).toBeTruthy();
  const disposeBefore = terminal.dispose.mock.calls.length;
  await act(async () => { exitHandler!({ id: "session-dead", exitCode: 0 }); });
  expect(host.textContent).toMatch(/The terminal closed\./i);
  const newShellBtn = [...host.querySelectorAll("button")].find((el) => /New shell|새 셸/i.test(el.textContent ?? ""));
  expect(newShellBtn).toBeTruthy();
  await act(async () => { newShellBtn!.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  // Must restart in place (restart:true) without remounting the xterm effect.
  expect(open.mock.calls.some((call) => call[0]?.restart === true)).toBe(true);
  expect(terminal.dispose.mock.calls.length).toBe(disposeBefore);
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["BEFORE_EXIT", "AFTER_RESTART"]);
  expect(host.textContent).not.toMatch(/The terminal closed\..*Exit code 0/i);
});

it.each([null, 7])("retains replacement events before restart resolves with exit %s", async (exitCode) => {
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  let exit!: (event: { id: string; exitCode: number }) => void;
  let resolveRestart!: (snapshot: TerminalSnapshot) => void;
  const open = vi.fn(async () => {
    if (open.mock.calls.length === 1) {
      return { id: "old", cwd: "C:\\work", shell: "pwsh.exe", output: "OLD", seq: 10, exitCode: null, launchProject: "C:\\elsewhere" };
    }
    return new Promise<TerminalSnapshot>((resolve) => { resolveRestart = resolve; });
  });
  const write = vi.fn(async () => {});
  const bot = mountBridge({
    appearance: vi.fn(async () => null), open, write, resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: (cb) => { exit = cb; return vi.fn(); },
  });
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot, visible: true, focusBlocked: false, onClose: vi.fn(),
  })));
  const restart = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"));
  expect(restart).toBeTruthy();
  await act(async () => { restart!.click(); });
  const confirm = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal");
  expect(confirm).toBeTruthy();
  await act(async () => { confirm!.click(); });
  await act(async () => {
    receive({ id: "new", data: "SNAPSHOT", seq: 1 });
    receive({ id: "new", data: "GAP", seq: 2 });
    receive({ id: "old", data: "STALE", seq: 11 });
    exit({ id: "old", exitCode: 0 });
    if (exitCode !== null) exit({ id: "new", exitCode });
    terminal.__emitData("blocked\r");
  });
  expect(write).not.toHaveBeenCalled();
  await act(async () => {
    resolveRestart({ id: "new", cwd: "C:\\work", shell: "pwsh.exe", output: "SNAPSHOT", seq: 1, exitCode: null });
  });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["OLD", "SNAPSHOT", "GAP"]);
  expect(terminal.options.disableStdin).toBe(exitCode !== null);
  await act(async () => { terminal.__emitData("dir\r"); });
  if (exitCode === null) expect(write).toHaveBeenCalledWith("new", "dir\r");
  else {
    expect(write).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Exit code 7");
  }
});

it("restores keyboard input forwarding when fallback restart IPC throws", async () => {
  const snapshot = { id: "session-fallback-err", cwd: "C:\\work", shell: "pwsh.exe", output: "READY", seq: 1, exitCode: null as number | null, launchProject: "C:\\elsewhere" };
  const write = vi.fn(async () => {});
  const open = vi.fn(async (opts: { restart?: boolean }) => {
    if (open.mock.calls.length === 1) return { ...snapshot };
    if (opts.restart) return { needsFolder: true as const, reason: "explicit-unavailable" };
    throw new Error("IPC transport failure");
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write,
    resize: vi.fn(async () => {}),
    onData: () => vi.fn(),
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-err", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const restartBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"));
  expect(restartBtn).toBeTruthy();
  await act(async () => { restartBtn!.click(); });
  const confirmBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal");
  expect(confirmBtn).toBeTruthy();
  await act(async () => { confirmBtn!.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(host.textContent).toMatch(/unavailable|Choose a folder/i);
  // Fallback restart failed, but preserved session must still forward keyboard input.
  await act(async () => { terminal.__emitData("ls\r"); });
  expect(write).toHaveBeenCalledWith("session-fallback-err", "ls\r");
});

it("preserves an exit received during snapshot replay", async () => {
  let exitHandler: ((event: { id: string; exitCode: number }) => void) | null = null;
  let writeCallback: (() => void) | undefined;
  terminal.write.mockImplementation((data: string, cb?: () => void) => {
    if (String(data) === "SNAPSHOT") {
      writeCallback = cb;
      return;
    }
    if (typeof cb === "function") queueMicrotask(cb);
  });
  const open = vi.fn(async () => ({ id: "session-exit", cwd: "C:\\work", shell: "pwsh.exe", output: "SNAPSHOT", seq: 1, exitCode: null as number | null }));
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write: vi.fn(async () => {}),
    resize: vi.fn(async () => {}),
    onData: () => vi.fn(),
    onExit: (cb) => { exitHandler = cb; return vi.fn(); },
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-exit", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(writeCallback).toBeTruthy();
  await act(async () => { exitHandler!({ id: "session-exit", exitCode: 7 }); });
  await act(async () => { writeCallback?.(); await Promise.resolve(); });
  expect(host.textContent).toMatch(/The terminal closed\..*Exit code 7/i);
  expect(terminal.options.disableStdin).toBe(true);
});

it("restores replayComplete and drains gap events when openShell restart rejects on a live session", async () => {
  const snapshot = { id: "session-live-rej", cwd: "C:\\work", shell: "pwsh.exe", output: "LIVE_SNAP", seq: 1, exitCode: null as number | null, launchProject: "C:\\elsewhere" };
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  let rejectRestart!: (error: Error) => void;
  const write = vi.fn(async () => {});
  const open = vi.fn(async (_opts: { restart?: boolean }) => {
    if (open.mock.calls.length === 1) return { ...snapshot };
    return new Promise<typeof snapshot>((_, reject) => { rejectRestart = reject; });
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write,
    resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-live-rej", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["LIVE_SNAP"]);
  const restartBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"));
  expect(restartBtn).toBeTruthy();
  await act(async () => { restartBtn!.click(); });
  const confirmBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal");
  expect(confirmBtn).toBeTruthy();
  await act(async () => { confirmBtn!.click(); });
  await act(async () => { await Promise.resolve(); });
  // Event arrives during in-flight restart IPC.
  await act(async () => {
    receive({ id: "session-live-rej", data: "GAP_DATA", seq: 2 });
  });
  await act(async () => {
    rejectRestart(new Error("Restart IPC rejected"));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(host.textContent).toMatch(/Restart IPC rejected/i);
  // Queued gap event must be drained exactly once without replaying scrollback.
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["LIVE_SNAP", "GAP_DATA"]);
  // Stdin forwarding must be restored on live session.
  await act(async () => { terminal.__emitData("dir\r"); });
  expect(write).toHaveBeenCalledWith("session-live-rej", "dir\r");
  // Subsequent live output must forward immediately.
  await act(async () => {
    receive({ id: "session-live-rej", data: "AFTER_DATA", seq: 3 });
  });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["LIVE_SNAP", "GAP_DATA", "AFTER_DATA"]);
  expect(terminal.options.disableStdin).toBe(false);
});

it("never revives an exited session when openShell restart rejects", async () => {
  const snapshot = { id: "session-dead-rej", cwd: "C:\\work", shell: "pwsh.exe", output: "BEFORE_EXIT", seq: 1, exitCode: 5 as number | null };
  let rejectRestart!: (error: Error) => void;
  const write = vi.fn(async () => {});
  const open = vi.fn(async (_opts: { restart?: boolean }) => {
    if (open.mock.calls.length === 1) return { ...snapshot };
    return new Promise<typeof snapshot>((_, reject) => { rejectRestart = reject; });
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write,
    resize: vi.fn(async () => {}),
    onData: () => vi.fn(),
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-dead-rej", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(host.textContent).toMatch(/The terminal closed\..*Exit code 5/i);
  expect(terminal.options.disableStdin).toBe(true);
  const restartBtn = [...host.querySelectorAll("button")].find((el) => /New shell|새 셸/i.test(el.textContent ?? ""));
  expect(restartBtn).toBeTruthy();
  await act(async () => { restartBtn!.click(); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => {
    rejectRestart(new Error("Spawn failed"));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(host.textContent).toMatch(/Spawn failed/i);
  // Exited session must remain exited and never accept stdin.
  expect(host.textContent).toMatch(/The terminal closed\..*Exit code 5/i);
  expect(terminal.options.disableStdin).toBe(true);
  await act(async () => { terminal.__emitData("dir\r"); });
  expect(write).not.toHaveBeenCalled();
});

it("forwards binary mouse reports to the PTY", async () => {
  const write = vi.fn(async () => {});
  const open = vi.fn(async () => ({ id: "session-bin", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write, resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() };
  const bot = mountBridge(bridge, { id: "bot-bin", name: "Bin", cwd: "C:\\work" });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  // X10 wheel report (non-UTF8 bytes) arrives via onBinary, not onData.
  await act(async () => { terminal.__emitBinary("\x1b[M\x60\x21\x10"); });
  expect(write).toHaveBeenCalledWith("session-bin", "\x1b[M\x60\x21\x10");
});

it.each([
  { cols: 80, rows: 24, sizes: [[80, 23], [80, 24]] },
  { cols: 110, rows: 30, sizes: [[80, 24]] },
])("repaints an alternate screen without restoring stale dimensions ($cols by $rows)", async ({ cols, rows, sizes }) => {
  let frame!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frame = cb; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const resize = vi.fn(async () => {});
  const open = vi.fn(async () => ({ id: "session-alt", cwd: "C:\\work", shell: "pwsh.exe", output: "TUI", seq: 1, exitCode: null, cols, rows, alternate: true }));
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(async () => {}), resize, onData: () => vi.fn(), onExit: () => vi.fn() };
  const bot = mountBridge(bridge, { id: "bot-alt", name: "Alt", cwd: "C:\\work" });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  Object.defineProperties(host.querySelector("[data-orbit-terminal] > div")!, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  await act(async () => frame(0));
  expect(resize.mock.calls).toEqual(sizes.map((size) => ["session-alt", ...size]));
});

it("draws each piece of history at its own size, then fits, and what comes meanwhile after it", async () => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 0; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const box = ["clientWidth", "clientHeight"].map((name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)] as const);
  for (const [name] of box) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value: 600 });
  const steps: string[] = [];
  const queue: Array<[string, (() => void)?]> = [];
  const parse = async () => { for (let next; (next = queue.shift());) { steps.push(next[0]); next[1]?.(); await Promise.resolve(); } };
  terminal.write.mockImplementation((data: string, cb?: () => void) => void queue.push([data, cb]));
  terminal.resize.mockImplementation((cols: number, rows: number) => void steps.push(`${cols}x${rows}`));
  try {
    const resize = vi.fn(async () => { steps.push("fit"); });
    const sizes = [{ at: 0, cols: 120, rows: 30 }, { at: 4, cols: 48, rows: 30 }, { at: 10, cols: 100, rows: 20 }];
    const open = vi.fn(async () => ({ id: "sized", cwd: "C:\\work", shell: "pwsh.exe", output: "widenarrow", seq: 1, exitCode: null, cols: 100, rows: 20, sizes }));
    let live!: (event: LiveOutput) => void;
    const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(async () => {}), resize, onData: (cb) => { live = cb; return vi.fn(); }, onExit: () => vi.fn() };
    const bot = mountBridge(bridge, { id: "bot-sized", name: "Sized", cwd: "C:\\work" });
    await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
    await act(async () => live({ id: "sized", seq: 2, data: "live" }));
    await act(parse);
    expect(steps).toEqual(["120x30", "wide", "48x30", "narrow", "100x20", "", "fit", "live"]);
    steps.length = 0;
    terminal.refresh.mockClear();
    const done = vi.fn();
    await act(async () => {
      live({ id: "sized", seq: 3, data: "\x1bcwidenarrow", sizes: [sizes[0]!, { at: 6, cols: 48, rows: 30 }], done });
      live({ id: "sized", seq: 4, data: "later" });
      live({ id: "sized", seq: 5, data: "end", sizes: [{ at: 0, cols: 80, rows: 22 }] });
      live({ id: "sized", seq: 6, data: "last", done: () => expect(terminal.refresh).not.toHaveBeenCalled() });
    });
    await act(parse);
    expect(steps.filter(Boolean)).toEqual(["120x30", "\x1bcwide", "48x30", "narrow", "later", "80x22", "end", "last"]);
    expect(done).toHaveBeenCalledOnce();
    expect(terminal.refresh).toHaveBeenCalled();
  } finally {
    terminal.write.mockReset();
    terminal.resize.mockReset();
    for (const [name, old] of box) old ? Object.defineProperty(HTMLElement.prototype, name, old) : Reflect.deleteProperty(HTMLElement.prototype, name);
  }
});

it("replays history at the PTY's size and fits only after the replay", async () => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 0; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const widthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  const heightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 800 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 600 });
  try {
    const resize = vi.fn(async () => {});
    const open = vi.fn(async () => ({ id: "session-size", cwd: "C:\\work", shell: "pwsh.exe", output: "history", seq: 1, exitCode: null, cols: 100, rows: 30 }));
    const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(async () => {}), resize, onData: () => vi.fn(), onExit: () => vi.fn() };
    const bot = mountBridge(bridge, { id: "bot-size", name: "Size", cwd: "C:\\work" });
    let observed!: () => void;
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
    let replayed!: () => void;
    terminal.write.mockImplementationOnce((_data: string, cb?: () => void) => { replayed = cb!; });
    await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(terminal.write).toHaveBeenLastCalledWith("history", expect.any(Function));
    expect(terminal.resize).toHaveBeenCalledWith(100, 30);
    expect(terminal.resize.mock.invocationCallOrder[0]).toBeLessThan(terminal.write.mock.invocationCallOrder.at(-1)!);
    // A tab row appearing mid-replay must not resize the client or the PTY under the history.
    terminal.refresh.mockClear();
    await act(async () => observed());
    expect(terminal.refresh).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
    await act(async () => { replayed(); await Promise.resolve(); });
    expect(resize.mock.calls).toEqual([["session-size", 80, 24]]);
  } finally {
    if (widthDesc) Object.defineProperty(HTMLElement.prototype, "clientWidth", widthDesc);
    if (heightDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", heightDesc);
  }
});

it("re-runs fit, refresh, and PTY sync when the terminal becomes visible again", async () => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 0; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const widthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  const heightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 800 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 600 });
  try {
    const resize = vi.fn(async () => {});
    const open = vi.fn(async () => ({ id: "session-vis", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
    const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(async () => {}), resize, onData: () => vi.fn(), onExit: () => vi.fn() };
    const bot = mountBridge(bridge, { id: "bot-vis", name: "Vis", cwd: "C:\\work" });
    const render = (visible: boolean) => root.render(createElement(TerminalWorkspace, { bot, visible, focusBlocked: false, onClose: vi.fn() }));
    await act(async () => render(true));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    resize.mockClear();
    terminal.refresh.mockClear();
    await act(async () => render(false));
    expect(resize).not.toHaveBeenCalled();
    await act(async () => render(true));
    // Overlay keeps layout size while hidden, so this path replaces the missing ResizeObserver event.
    expect(terminal.refresh).toHaveBeenCalledWith(0, 23);
    expect(resize.mock.calls).toEqual([["session-vis", 80, 24]]);
  } finally {
    if (widthDesc) Object.defineProperty(HTMLElement.prototype, "clientWidth", widthDesc);
    if (heightDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", heightDesc);
  }
});

it("keeps the PTY size on close and sends each visible size once, before the next command", async () => {
  let frame!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frame = cb; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const resize = vi.fn(async () => {});
  const write = vi.fn(async () => {});
  const open = vi.fn(async () => ({ id: "session-size", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const bot = mountBridge({ appearance: vi.fn(async () => null), open, write, resize, onData: () => vi.fn(), onExit: () => vi.fn() });
  let observed!: () => void;
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
  const render = (visible: boolean) => act(async () => root.render(createElement(TerminalWorkspace, { bot, visible, focusBlocked: false, onClose: vi.fn() })));
  const tick = () => act(async () => frame(0));
  await render(true);
  const element = host.querySelector("[data-orbit-terminal] > div")!;
  Object.defineProperties(element, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  await tick();
  resize.mockClear();
  try {
    await render(false);
    terminal.cols = 68;
    observed();
    await tick();
    expect(resize).not.toHaveBeenCalled();

    terminal.cols = 85;
    await render(true);
    await tick();
    observed();
    await tick();
    expect(resize.mock.calls).toEqual([["session-size", 85, 24]]);

    terminal.cols = 75;
    observed();
    await act(async () => terminal.__emitData("ls\r"));
    await tick();
    expect(resize.mock.calls).toEqual([["session-size", 85, 24], ["session-size", 75, 24]]);
    expect(resize.mock.invocationCallOrder.at(-1)).toBeLessThan(write.mock.invocationCallOrder[0]!);
  } finally {
    terminal.cols = 80;
  }
});

it("sends typing and submits in channel order during an unacknowledged resize", async () => {
  let frame!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frame = cb; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const acks: Array<() => void> = [];
  const resize = vi.fn(() => new Promise<void>((resolve) => { acks.push(resolve); }));
  const write = vi.fn(async () => {});
  const open = vi.fn(async () => ({ id: "session-input", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const bot = mountBridge({ appearance: vi.fn(async () => null), open, write, resize, onData: () => vi.fn(), onExit: () => vi.fn() });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  Object.defineProperties(host.querySelector("[data-orbit-terminal] > div")!, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  await act(async () => frame(0));

  try {
    terminal.cols = 75;
    await act(async () => {
      terminal.__emitData("ls");
      terminal.__emitData("\r");
      terminal.__emitData("pwd");
    });
    expect(resize.mock.calls).toEqual([["session-input", 80, 24], ["session-input", 75, 24]]);
    expect(write.mock.calls).toEqual([["session-input", "ls"], ["session-input", "\r"], ["session-input", "pwd"]]);
    expect(resize.mock.invocationCallOrder.at(-1)).toBeLessThan(write.mock.invocationCallOrder[1]!);
  } finally {
    terminal.cols = 80;
    await act(async () => { for (const ack of acks) ack(); });
  }
});

it("preserves exit received during a rejected restart attempt", async () => {
  const snapshot = { id: "session-dying-rej", cwd: "C:\\work", shell: "pwsh.exe", output: "BEFORE", seq: 1, exitCode: null as number | null, launchProject: "C:\\elsewhere" };
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  let exitHandler!: (event: { id: string; exitCode: number }) => void;
  let rejectRestart!: (error: Error) => void;
  const write = vi.fn(async () => {});
  const open = vi.fn(async (_opts: { restart?: boolean }) => {
    if (open.mock.calls.length === 1) return { ...snapshot };
    return new Promise<typeof snapshot>((_, reject) => { rejectRestart = reject; });
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write,
    resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: (cb) => { exitHandler = cb; return vi.fn(); },
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-dying-rej", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const restartBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"));
  expect(restartBtn).toBeTruthy();
  await act(async () => { restartBtn!.click(); });
  const confirmBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal");
  expect(confirmBtn).toBeTruthy();
  await act(async () => { confirmBtn!.click(); });
  await act(async () => { await Promise.resolve(); });
  // Event and exit arrive while restart IPC is in flight.
  await act(async () => {
    receive({ id: "session-dying-rej", data: "FINAL_WORDS", seq: 2 });
    exitHandler({ id: "session-dying-rej", exitCode: 137 });
  });
  await act(async () => {
    rejectRestart(new Error("Restart failure"));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["BEFORE", "FINAL_WORDS"]);
  expect(host.textContent).toMatch(/The terminal closed\..*Exit code 137/i);
  expect(terminal.options.disableStdin).toBe(true);
  await act(async () => { terminal.__emitData("dir\r"); });
  expect(write).not.toHaveBeenCalled();
});

function copyKeyEvent(type: string, init: { key?: string; ctrlKey?: boolean; shiftKey?: boolean; keyCode?: number }) {
  const { keyCode, ...rest } = init;
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...rest });
  if (keyCode !== undefined) {
    Object.defineProperties(event, { keyCode: { value: keyCode }, which: { value: keyCode } });
  }
  return event;
}

function stubClipboard(readText: () => Promise<string>, writeText: (text: string) => Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText, writeText } });
  return () => {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else Reflect.deleteProperty(navigator, "clipboard");
  };
}

async function mountLiveSession(sessionId: string, botId: string, write: TerminalBridge["write"]) {
  const open = vi.fn(async () => ({
    id: sessionId,
    cwd: "C:\\work",
    shell: "pwsh.exe",
    output: "prompt",
    seq: 1,
    exitCode: null as number | null,
  }));
  const bot = mountBridge({
    appearance: vi.fn(async () => null),
    open,
    write,
    resize: vi.fn(async () => {}),
    onData: () => vi.fn(),
    onExit: () => vi.fn(),
  }, { id: botId, name: "Copy", cwd: "C:\\work" });
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot, visible: true, focusBlocked: false, onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.options.disableStdin).toBe(false);
  expect(terminal.attachCustomKeyEventHandler).toHaveBeenCalled();
}

it.each([["MacIntel", true], ["Win32", false], ["Linux x86_64", false]] as const)("leaves Ctrl+C and Ctrl+V to the shell only on a Mac (%s)", async (platform, shell) => {
  const system = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const writeText = vi.fn(async () => {});
  const restore = stubClipboard(async () => "", writeText);
  try {
    await mountLiveSession("session-keys", "bot-keys", vi.fn(async () => {}));
    terminal.hasSelection.mockReturnValue(true);
    terminal.getSelection.mockReturnValue("selected");
    for (const key of ["c", "v"]) {
      expect.soft(await act(async () => terminal.__emitKey(copyKeyEvent("keydown", { key, ctrlKey: true })))).toBe(shell);
      expect(terminal.__emitKey(new KeyboardEvent("keydown", { key, metaKey: true }))).toBe(true);
    }
    expect(writeText).toHaveBeenCalledTimes(shell ? 0 : 1);
    expect(terminal.clearSelection).toHaveBeenCalledTimes(shell ? 0 : 1);
  } finally {
    restore();
    system.mockRestore();
  }
});

it.each([
  { key: "[", code: "KeyF", ctrlKey: true, altKey: true },
  { key: "φ", code: "KeyF", ctrlKey: true, altKey: true },
  { key: "ƒ", code: "KeyF", metaKey: true, altKey: true },
])("keeps a typed $key in the docked shell", async (key) => {
  await mountLiveSession(`session-alt-${key.key}`, `bot-alt-${key.key}`, vi.fn(async () => {}));
  host.setAttribute("data-side", "");
  expect(await act(async () => terminal.__emitKey(copyKeyEvent("keydown", { ...key, keyCode: 70 })))).toBe(true);
  const reached = vi.fn();
  window.addEventListener("keydown", reached);
  try {
    await act(async () => host.querySelector("[data-orbit-terminal]")!.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true })));
    expect(reached).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", reached);
  }
});

it("copies the selection on Ctrl+C and sends nothing to the PTY", async () => {
  const write = vi.fn(async () => {});
  await mountLiveSession("session-copy", "bot-copy", write);
  vi.mocked(terminal.hasSelection).mockReturnValue(true);
  vi.mocked(terminal.getSelection).mockReturnValue("sel-text");
  const writeText = vi.fn(async (_text: string) => {});
  const restore = stubClipboard(async () => "", writeText);
  try {
    const handled = await act(async () => terminal.__emitKey(copyKeyEvent("keydown", { key: "c", ctrlKey: true, keyCode: 67 })));
    expect(handled).toBe(false);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith("sel-text");
    expect(terminal.clearSelection).toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it.each([
  [true, { key: "f", ctrlKey: true }],
  [false, { key: "f", ctrlKey: true }],
  [true, { key: "ㄹ", code: "KeyF", metaKey: true }],
  [false, { key: "ㄹ", code: "KeyF", metaKey: true }],
] as const)("passes Find to the chat only when docked=%s for %o", async (docked, key) => {
  await mountLiveSession(`session-find-${docked}`, `bot-find-${docked}`, vi.fn(async () => {}));
  if (docked) host.setAttribute("data-side", "");
  expect(await act(async () => terminal.__emitKey(copyKeyEvent("keydown", { ...key, keyCode: 70 })))).toBe(!docked);
  const reached = vi.fn();
  window.addEventListener("keydown", reached);
  try {
    await act(async () => host.querySelector("[data-orbit-terminal]")!.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true })));
    expect(reached).toHaveBeenCalledTimes(docked ? 1 : 0);
  } finally {
    window.removeEventListener("keydown", reached);
  }
});

it("lets bare Ctrl+C reach the PTY as ^C when nothing is selected", async () => {
  const write = vi.fn(async () => {});
  await mountLiveSession("session-plain-c", "bot-plain-c", write);
  vi.mocked(terminal.hasSelection).mockReturnValue(false);
  vi.mocked(terminal.getSelection).mockReturnValue("");
  const handled = await act(async () => terminal.__emitKey(copyKeyEvent("keydown", { key: "c", ctrlKey: true, keyCode: 67 })));
  expect(handled).toBe(true);
  await act(async () => { terminal.__emitData("\x03"); });
  expect(write).toHaveBeenCalledWith("session-plain-c", "\x03");
});

it("copies on Ctrl+Shift+C and leaves Ctrl+Shift+V to native paste", async () => {
  const write = vi.fn(async () => {});
  await mountLiveSession("session-shift", "bot-shift", write);
  vi.mocked(terminal.hasSelection).mockReturnValue(true);
  vi.mocked(terminal.getSelection).mockReturnValue("shift-sel");
  const writeText = vi.fn(async (_text: string) => {});
  const readText = vi.fn(async () => "shift-paste");
  const restore = stubClipboard(readText, writeText);
  try {
    const copyHandled = await act(async () => terminal.__emitKey(copyKeyEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, keyCode: 67 })));
    expect(copyHandled).toBe(false);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith("shift-sel");
    const pasteHandled = await act(async () => terminal.__emitKey(copyKeyEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true, keyCode: 86 })));
    expect(pasteHandled).toBe(false);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(terminal.input).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it("keeps a long framed paste intact across terminal input boundaries", async () => {
  const write = vi.fn(async (_id: string, _text: string) => {});
  await mountLiveSession("session-paste", "bot-paste", write);
  const data = "\x1b[200~" + "x".repeat(65529) + "\u{1f600}\x1b[201~";
  await act(async () => terminal.__emitData(data));
  const sent = write.mock.calls.map(([, text]) => text);
  expect(sent.join("")).toBe(data);
  expect(sent.every(text => text.length <= 65536 && !/[\uD800-\uDBFF]$/.test(text))).toBe(true);
});

it("keeps Enter behind a pending Shift+Insert", async () => {
  const write = vi.fn(async (_id: string, _text: string) => {});
  await mountLiveSession("session-paste", "bot-paste", write);
  let finish!: (text: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  const restore = stubClipboard(() => pending, async () => {});
  terminal.input.mockImplementationOnce((text: string) => terminal.__emitData(text));
  try {
    await act(async () => {
      terminal.__emitKey(copyKeyEvent("keydown", { key: "Insert", shiftKey: true, keyCode: 45 }));
      terminal.__emitData("\r");
    });
    expect(write).not.toHaveBeenCalled();
    await act(async () => finish("draft"));
    expect(write.mock.calls.map(([, text]) => text)).toEqual(["draft", "\r"]);
  } finally {
    terminal.input.mockReset();
    restore();
  }
});

it("leaves Ctrl+V to native paste and pastes once on Shift+Insert", async () => {
  const write = vi.fn(async () => {});
  await mountLiveSession("session-paste", "bot-paste", write);
  vi.mocked(terminal.hasSelection).mockReturnValue(false);
  vi.mocked(terminal.getSelection).mockReturnValue("");
  const writeText = vi.fn(async (_text: string) => {});
  const readText = vi.fn(async () => "pasted");
  const restore = stubClipboard(readText, writeText);
  try {
    const ctrlHandled = await act(async () => terminal.__emitKey(copyKeyEvent("keydown", { key: "v", ctrlKey: true, keyCode: 86 })));
    expect(ctrlHandled).toBe(false);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(terminal.input).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
    readText.mockResolvedValue("inserted");
    const insertEvent = copyKeyEvent("keydown", { key: "Insert", shiftKey: true, keyCode: 45 });
    const preventDefault = vi.spyOn(insertEvent, "preventDefault");
    const insertHandled = await act(async () => terminal.__emitKey(insertEvent));
    expect(insertHandled).toBe(false);
    expect(preventDefault).toHaveBeenCalled();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(terminal.input).toHaveBeenCalledTimes(1);
    expect(terminal.input).toHaveBeenCalledWith("inserted");
    expect(write).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it("frames a Shift+Insert paste for a program that asked for it", async () => {
  await mountLiveSession("session-frame", "bot-frame", vi.fn(async () => {}));
  const restore = stubClipboard(async () => "one\r\ntwo\nthree", async () => {});
  terminal.modes.bracketedPasteMode = true;
  try {
    await act(async () => { terminal.__emitKey(copyKeyEvent("keydown", { key: "Insert", shiftKey: true, keyCode: 45 })); });
    await vi.waitFor(() => expect(terminal.input).toHaveBeenCalledWith("\x1b[200~one\rtwo\rthree\x1b[201~"));
  } finally {
    terminal.modes.bracketedPasteMode = false;
    restore();
  }
});

it("ignores keyup and dead sessions for copy/paste keys", async () => {
  const write = vi.fn(async () => {});
  await mountLiveSession("session-dead", "bot-dead", write);
  vi.mocked(terminal.hasSelection).mockReturnValue(true);
  vi.mocked(terminal.getSelection).mockReturnValue("sel-text");
  const writeText = vi.fn(async (_text: string) => {});
  const restore = stubClipboard(async () => "pasted", writeText);
  try {
    const keyup = await act(async () => terminal.__emitKey(copyKeyEvent("keyup", { key: "c", ctrlKey: true, keyCode: 67 })));
    expect(keyup).toBe(true);
    terminal.options.disableStdin = true;
    const dead = await act(async () => terminal.__emitKey(copyKeyEvent("keydown", { key: "c", ctrlKey: true, keyCode: 67 })));
    expect(dead).toBe(true);
    terminal.options.disableStdin = false;
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(writeText).not.toHaveBeenCalled();
    expect(terminal.input).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it("opens Ctrl+clicked http(s) links via openExternal and ignores other schemes", async () => {
  const openExternal = vi.fn(async () => true);
  const open = vi.fn(async () => ({
    id: "session-links",
    cwd: "C:\\work",
    shell: "pwsh.exe",
    output: "see https://example.com/docs plus file:///etc/hosts and javascript:alert(1)",
    seq: 1,
    exitCode: null as number | null,
  }));
  const bridge: TerminalBridge = { appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, openExternal } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-links", name: "Links", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.loadAddon).toHaveBeenCalledTimes(2);
  expect(webLinks.instances).toHaveLength(1);
  const addon = webLinks.instances[0];
  expect(terminal.loadAddon.mock.calls[0][0]).not.toBe(addon);
  expect(terminal.loadAddon.mock.calls[1][0]).toBe(addon);
  let found: MockTermLink[] = [];
  await act(async () => { terminal.__provideLinks(1, (links) => { found = links; }); });
  expect(found.map((link) => link.text)).toEqual(["https://example.com/docs"]);
  await act(async () => { found[0].activate(new MouseEvent("mouseup", { bubbles: true }), found[0].text); });
  expect(openExternal).not.toHaveBeenCalled();
  await act(async () => { found[0].activate(new MouseEvent("mouseup", { bubbles: true, ctrlKey: true }), found[0].text); });
  expect(openExternal).toHaveBeenCalledWith("https://example.com/docs");
  const osc = terminal.options.linkHandler;
  expect(osc).toBeTruthy();
  const range = { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } };
  await act(async () => {
    osc!.activate(new MouseEvent("mouseup", { bubbles: true, ctrlKey: true }), "file:///etc/hosts", range);
    osc!.activate(new MouseEvent("mouseup", { bubbles: true, ctrlKey: true }), "javascript:alert(1)", range);
    osc!.activate(new MouseEvent("mouseup", { bubbles: true }), "https://example.org/", range);
  });
  expect(openExternal).toHaveBeenCalledTimes(1);
  await act(async () => { osc!.activate(new MouseEvent("mouseup", { bubbles: true, ctrlKey: true }), "https://example.org/", range); });
  expect(openExternal).toHaveBeenCalledWith("https://example.org/");
  const pane = host.querySelector<HTMLElement>("[data-orbit-terminal]");
  const tip = pane?.firstElementChild as HTMLElement | null;
  expect(tip?.title).toBe("");
  await act(async () => { addon.options?.hover?.(new MouseEvent("mousemove", { bubbles: true }), "https://example.com/docs"); });
  expect(tip?.title).toBe("https://example.com/docs");
  await act(async () => { addon.options?.leave?.(new MouseEvent("mouseout", { bubbles: true }), "https://example.com/docs"); });
  expect(tip?.title).toBe("");
  await act(async () => root.unmount());
  root = undefined as unknown as ReturnType<typeof createRoot>;
  expect(addon.dispose).toHaveBeenCalled();
});


const chip = () => host.querySelector<HTMLButtonElement>("header [data-worker-strip]")!;
const shownPane = () => host.querySelector("header h1 span")?.textContent?.replace(/^\/ /, "");
const closePaneButton = () => host.querySelector<HTMLButtonElement>('header button[aria-label="Close pane"]');
const nickOf = (row: Element) => row.querySelector("span.truncate.font-medium")?.textContent;

async function openList() {
  if (!host.querySelector("[data-worker-list]")) await act(async () => { chip().click(); });
  return host.querySelector<HTMLElement>("[data-worker-list]")!;
}

async function closeList() {
  if (host.querySelector("[data-worker-list]")) await act(async () => { chip().click(); });
}

async function paneRows() {
  const rows = [...(await openList()).querySelectorAll<HTMLButtonElement>("li button")].map((row) => ({
    nick: nickOf(row), state: row.querySelector("[data-worker-state]")?.getAttribute("data-worker-state"), title: row.title, tipKey: row.dataset.tipKey,
  }));
  await closeList();
  return rows;
}

async function paneRow(nick: string) {
  return [...(await openList()).querySelectorAll<HTMLButtonElement>("li button")].find((row) => nickOf(row) === nick)!;
}

async function pickPane(nick: string) {
  const row = await paneRow(nick);
  await act(async () => { row.click(); });
}

async function pickMain() {
  const row = (await openList()).querySelector<HTMLButtonElement>("[data-worker-terminal]")!;
  await act(async () => { row.click(); });
}

it("switches panes on a focus request and names the watched pane in a one-line header title", async () => {
  const open = vi.fn(async (input: { sessionId?: string }) => ({ id: input.sessionId ?? "session-main", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const panes = ["worker-one-with-a-long-label", "worker-two-with-a-long-label"].map((label, index) => ({ sessionId: `pane-${index + 1}`, generation: 1, label, cwd: "C:\\work", main: false, exited: false }));
  const readBot = vi.fn(async () => ({ botId: "bot-1", seq: 0, capturedAt: 0, exitCode: null, exited: false, screenText: "", recentText: "", truncated: false, panes }));
  const bot = mountBridge({ appearance: vi.fn(async () => null), open, readBot, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() });
  const props = { bot, visible: true, focusBlocked: false, onClose: vi.fn() };
  await act(async () => root.render(createElement(TerminalWorkspace, props)));
  await act(async () => { await Promise.resolve(); });

  expect(host.querySelector("header h1")?.className).toContain("truncate");
  expect((await paneRows()).map((row) => [row.title, row.tipKey])).toEqual([["worker-one-with-a-long-label", "Alt+1"], ["worker-two-with-a-long-label", "Alt+2"]]);
  await act(async () => root.render(createElement(TerminalWorkspace, { ...props, paneFocus: { sessionId: "pane-2" } })));
  expect(shownPane()).toBe("worker-two-with-a-long-label");
  await act(async () => root.render(createElement(TerminalWorkspace, { ...props, paneFocus: { sessionId: "missing" } })));
  expect(shownPane()).toBe("worker-two-with-a-long-label");
  await act(async () => root.render(createElement(TerminalWorkspace, { ...props, paneFocus: { sessionId: null } })));
  expect(shownPane()).toBe("Desk");
});

it("renders no pane tab strip and keeps the worker chip in the header", async () => {
  const open = vi.fn(async (input: { sessionId?: string }) => ({ id: input.sessionId ?? "session-main", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const panes = ["one", "two"].map((label) => ({ sessionId: `pane-${label}`, generation: 1, label, cwd: "C:\\work", main: false, exited: false }));
  const readBot = vi.fn(async () => ({ botId: "bot-1", seq: 0, capturedAt: 0, exitCode: null, exited: false, screenText: "", recentText: "", truncated: false, panes }));
  const bot = mountBridge({ appearance: vi.fn(async () => null), open, readBot, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); });

  expect(host.querySelector('[role="tablist"]')).toBeNull();
  expect(host.querySelector('[role="tab"]')).toBeNull();
  expect(host.querySelectorAll("[data-worker-strip]")).toHaveLength(1);
  expect(chip().closest("header")).not.toBeNull();
  expect(host.querySelector("header")?.nextElementSibling).toBe(host.querySelector("[data-orbit-terminal]"));
});

it("activates the pane a notification names, once it is listed, and ignores unknown panes", async () => {
  const open = vi.fn(async (input: { sessionId?: string }) => ({ id: input.sessionId ?? "session-main", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const panes = ["one", "two"].map((label) => ({ sessionId: `pane-${label}`, generation: 1, label, cwd: "C:\\work", main: false, exited: false }));
  const readBot = vi.fn(async () => ({ botId: "bot-1", seq: 0, capturedAt: 0, exitCode: null, exited: false, screenText: "", recentText: "", truncated: false, panes }));
  const bot = mountBridge({ appearance: vi.fn(async () => null), open, readBot, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() });
  const props = { bot, visible: true, focusBlocked: false, onClose: vi.fn() };
  await act(async () => root.render(createElement(TerminalWorkspace, { ...props, paneFocus: { sessionId: "pane-two" } })));
  await act(async () => { await Promise.resolve(); });
  expect(shownPane()).toBe("two");

  await act(async () => root.render(createElement(TerminalWorkspace, { ...props, paneFocus: { sessionId: null } })));
  expect(shownPane()).toBe("Desk");
  await act(async () => root.render(createElement(TerminalWorkspace, { ...props, paneFocus: { sessionId: "pane-gone" } })));
  expect(shownPane()).toBe("Desk");
  await act(async () => root.render(createElement(TerminalWorkspace, { ...props, paneFocus: { sessionId: "pane-one" } })));
  expect(shownPane()).toBe("one");
});

function paneFixture() {
  let receive!: Parameters<TerminalBridge["onData"]>[0];
  const exits: Parameters<TerminalBridge["onExit"]>[0][] = [];
  let closed!: Parameters<NonNullable<TerminalBridge["onClosed"]>>[0];
  let opened!: Parameters<NonNullable<TerminalBridge["onOpened"]>>[0];
  const panes = ["one", "two"].map((label) => ({ sessionId: `pane-${label}`, generation: 1, label, cwd: "C:\\work", main: false, exited: false }));
  const snapshot = { botId: "bot-1", seq: 0, capturedAt: 0, exitCode: null, exited: false, screenText: "", recentText: "", truncated: false, panes };
  const open = vi.fn<TerminalBridge["open"]>(async (input) => ({ id: input.sessionId ?? `main-${input.botId}`, cwd: "C:\\work", launchProject: "C:\\work", shell: "pwsh.exe", output: "snapshot", seq: 0, exitCode: null }));
  const readBot = vi.fn(async () => snapshot);
  const close = vi.fn(async () => {});
  const write = vi.fn(async () => {});
  const watch = vi.fn(async (_id: string | null) => {});
  const bot = mountBridge({
    open, readBot, close, write, watch, appearance: vi.fn(async () => null), resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: (cb) => { exits.push(cb); return vi.fn(); },
    onClosed: (cb) => { closed = cb; return vi.fn(); },
    onOpened: (cb) => { opened = cb; return vi.fn(); },
  });
  const props = { bot, visible: true, focusBlocked: false, onClose: vi.fn() };
  const render = (next = props) => act(async () => root.render(createElement(TerminalWorkspace, next)));
  const names = async () => (await paneRows()).map((row) => row.nick);
  const select = (nick: string | null) => (nick === null ? pickMain() : pickPane(nick));
  return { props, render, names, select, open, readBot, close, write, watch, snapshot,
    receive: (event: Parameters<typeof receive>[0]) => receive(event),
    exit: (event: Parameters<Parameters<TerminalBridge["onExit"]>[0]>[0]) => { for (const cb of exits) cb(event); },
    closed: (event: Parameters<typeof closed>[0]) => closed(event),
    opened: (event: Parameters<typeof opened>[0]) => opened(event),
  };
}

it.each([
  ["Claude Opus", "claudeAgent"], ["Codex Sol", "codex"], ["Grok 4.7", "grokAgent"],
  ["Muse 1.3", "museAgent"], ["script", "script"], ["Nova 2", null],
])("shows a %s pane's worker mark on its list row", async (model, provider) => {
  const f = paneFixture();
  const sessionId = f.snapshot.panes[0].sessionId;
  const messages: Message[] = [{ id: "launch", at: 1, role: "bot", kind: "launch", text: `Launched Worker | ${model} | high\nLabel: Worker | ${model} | high\nWorking folder: C:\\work\nSession: ${sessionId}` }];
  await act(async () => root.render(createElement(TerminalWorkspace, { ...f.props, bot: { ...f.props.bot, messages } })));
  const worker = await paneRow("Worker");
  if (provider === "script") {
    expect(worker).toBeUndefined();
    expect(host.querySelector("[data-worker-list] .lucide-scroll-text")).toBeNull();
    expect(await paneRow("two")).toBeDefined();
    return;
  }
  const mark = provider ? createElement(ProviderMark, { driverKind: provider, size: 14 })
    : createElement(Bot, { size: 14, className: "text-ink-secondary", "aria-hidden": true });
  const expected = document.createElement("span");
  const markRoot = createRoot(expected);
  await act(async () => markRoot.render(mark));
  const markup = expected.innerHTML;
  await act(async () => markRoot.unmount());
  expect(worker.innerHTML).toContain(markup);
  expect(worker.firstElementChild?.querySelector("svg")).not.toBeNull();
  expect(host.querySelector("[data-worker-terminal] .lucide-bot, [data-worker-terminal] .lucide-scroll-text")).toBeNull();
});

it("starts a pane without a worker run with a plain bot mark", async () => {
  const f = paneFixture();
  await f.render();
  const row = await paneRow("one");
  expect(row.querySelector(".lucide-bot")).not.toBeNull();
  expect(row.querySelector(".lucide-scroll-text")).toBeNull();
});

it("takes the mark from the pane label when its launch is outside the loaded page", async () => {
  const f = paneFixture();
  f.snapshot.panes[0].label = "one | Codex Sol | high";
  await f.render();
  const row = await paneRow("one");
  expect(row.innerHTML).toContain(renderToStaticMarkup(createElement(ProviderMark, { driverKind: "codex", size: 14 })));
  expect(row.querySelector(".lucide-bot")).toBeNull();
});

it.each([
  ["Codex Sol", createElement(ProviderMark, { driverKind: "codex", size: 14 })],
  ["Claude Opus", createElement(ProviderMark, { driverKind: "claudeAgent", size: 14 })],
  ["script", createElement(ScrollText, { size: 14, className: "text-ink-secondary", "aria-hidden": true })],
])("shows the watched %s pane's mark in the title and none on Main", async (model, mark) => {
  const f = paneFixture();
  f.snapshot.panes[0].label = `one | ${model} | high`;
  await f.render();
  await f.select(null);
  expect(host.querySelector("header h1 svg")).toBeNull();
  if (model === "script") {
    expect(await paneRow("one")).toBeUndefined();
    await closeList();
    await act(async () => root.render(createElement(TerminalWorkspace, { ...f.props, paneFocus: { sessionId: "pane-one" } })));
  } else await f.select("one");
  const h1 = host.querySelector("header h1")!;
  expect(h1.innerHTML).toContain(renderToStaticMarkup(mark));
  expect(h1.querySelector("[aria-hidden]")).not.toBeNull();
  expect(h1.textContent).toBe("Terminal / one");
  await f.select(null);
  expect(host.querySelector("header h1 svg")).toBeNull();
});

it("hides the script and offers Close pane on the remaining worker", async () => {
  const f = paneFixture();
  f.snapshot.panes[1].label = "CI-WAIT | script";
  await f.render();
  expect(await paneRow("CI-WAIT")).toBeUndefined();
  const row = await paneRow("one");
  expect(row.querySelector(".lucide-scroll-text")).toBeNull();
  await act(async () => { row.click(); });
  expect(shownPane()).toBe("one");
  expect(closePaneButton()).not.toBeNull();
});

it("switches clicked rows and sends input only to the selected pane", async () => {
  const f = paneFixture();
  await f.render();
  for (const [nick, id] of [["one", "pane-one"], ["two", "pane-two"], [null, "main-bot-1"]] as const) {
    await f.select(nick);
    expect(shownPane()).toBe(nick ?? "Desk");
    expect(host.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
    expect(f.open).toHaveBeenLastCalledWith(expect.objectContaining({ restart: false, ...(nick ? { sessionId: id } : {}) }));
    await act(async () => { terminal.__emitData("hello\r"); });
    expect(f.write).toHaveBeenLastCalledWith(id, "hello\r");
  }
});

it("returns to the main shell from the Open terminal row, without an Alt+1 hint", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("two");
  expect(shownPane()).toBe("two");
  expect((await openList()).querySelector<HTMLButtonElement>("[data-worker-terminal]")?.title).toBe("");
  f.open.mockClear();
  await pickMain();
  expect(shownPane()).toBe("Desk");
  expect(f.open.mock.calls.at(-1)?.[0].sessionId).toBeUndefined();
});

it("closes the watched pane from the header Close pane button while ignoring late worker output", async () => {
  const f = paneFixture();
  await f.render();
  await f.select(null);
  expect(closePaneButton()).toBeNull();
  await f.select("one");
  const button = closePaneButton()!;
  expect(button.title).toBe("Close pane");
  expect(button.querySelector(".lucide-square-x")).not.toBeNull();
  expect(button.querySelector(".lucide-x")).toBeNull();
  await act(async () => { f.receive({ id: "pane-one", data: "working", seq: 1 }); });
  expect(terminal.write).toHaveBeenLastCalledWith("working");
  await act(async () => { button.click(); });
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "Close pane")!.click(); });
  expect(f.close).toHaveBeenLastCalledWith("pane-one");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(shownPane()).toBe("Desk");
  expect(closePaneButton()).toBeNull();
  expect(await f.names()).toEqual(["two"]);
  terminal.write.mockClear();
  await act(async () => { f.receive({ id: "pane-one", data: "late", seq: 2 }); });
  expect(terminal.write).not.toHaveBeenCalled();
  await f.select("two");
  await act(async () => { closePaneButton()!.click(); });
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "Close pane")!.click(); });
  expect(f.close).toHaveBeenLastCalledWith("pane-two");
  expect(await f.names()).toEqual([]);
  expect(f.open.mock.calls.at(-1)?.[0].sessionId).toBeUndefined();
});

it("keeps a worker pane selected and listed and shows the error when Close pane fails", async () => {
  const f = paneFixture();
  let rejectClose!: (cause: Error) => void;
  f.close.mockImplementation(() => new Promise<void>((_resolve, reject) => { rejectClose = reject; }));
  await f.render();
  await f.select("one");
  await act(async () => { closePaneButton()!.click(); });
  await act(async () => {
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "Close pane")!.click();
  });
  expect(f.close).toHaveBeenCalledWith("pane-one");
  // While close is still pending, keep the pane in the picker and active
  expect(shownPane()).toBe("one");
  expect(await f.names()).toEqual(["one", "two"]);
  // When close rejects, keep the pane and show the error
  await act(async () => { rejectClose(new Error("Host busy")); });
  expect(shownPane()).toBe("one");
  expect(await f.names()).toEqual(["one", "two"]);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Host busy");
});

it("keeps an exited pane listed as an ended row that still opens until the host closes it", async () => {
  const f = paneFixture();
  f.snapshot.panes[0].exited = true;
  const messages: Message[] = [
    { id: "first", at: 1, role: "bot", kind: "launch", text: "Launched one\nSession: pane-one" },
    { id: "second", at: 2, role: "bot", kind: "launch", text: "Launched two\nSession: pane-two" },
  ];
  const bot = { ...f.props.bot, messages };
  await f.render({ ...f.props, bot });
  expect((await paneRows()).map(({ nick, state }) => [nick, state])).toEqual([["two", "working"], ["one", "ended"]]);
  await act(async () => { f.exit({ id: "pane-two", exitCode: 0 }); });
  expect((await paneRows()).map(({ nick, state }) => [nick, state])).toEqual([["one", "ended"], ["two", "ended"]]);
  f.open.mockClear();
  await f.select("one");
  expect(shownPane()).toBe("one");
  expect(f.open).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "pane-one" }));
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-one" }); });
  expect(await f.names()).toEqual(["two"]);
  expect(shownPane()).toBe("Desk");
});

it("says which worker's terminal is on screen, and none while the window is hidden or the chat is in front", async () => {
  const f = paneFixture();
  let hidden = false;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => hidden ? "hidden" : "visible");
  const flip = async (to: boolean) => { hidden = to; await act(async () => { document.dispatchEvent(new Event("visibilitychange")); }); };
  const now = () => f.watch.mock.calls.at(-1)?.[0] ?? null;
  await f.render();
  expect(now()).toBeNull();
  await f.select("one");
  expect(now()).toBe("pane-one");
  await f.select("two");
  expect(now()).toBe("pane-two");
  await flip(true);
  expect(now()).toBeNull();
  await flip(false);
  expect(now()).toBe("pane-two");
  await f.render({ ...f.props, visible: false });
  expect(now()).toBeNull();
  await flip(true);
  await flip(false);
  expect(now()).toBeNull();
  await f.render();
  expect(now()).toBe("pane-two");
  await f.select(null);
  expect(now()).toBeNull();
});

it("removes host-closed panes and ignores events for other bots", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  await act(async () => { f.closed({ botId: "bot-2", id: "pane-one" }); });
  expect(await f.names()).toEqual(["one", "two"]);
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-two" }); });
  expect(shownPane()).toBe("one");
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-one" }); });
  expect(await f.names()).toEqual([]);
  expect(f.open.mock.calls.at(-1)?.[0].sessionId).toBeUndefined();
  expect(f.close).not.toHaveBeenCalled();
});

it("does not resurrect a host-closed pane from a delayed initial snapshot", async () => {
  const f = paneFixture();
  let resolve!: (snapshot: typeof f.snapshot) => void;
  f.readBot.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  await f.render();
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-one" }); });
  await act(async () => { resolve(f.snapshot); });
  expect(await f.names()).toEqual(["two"]);
});

it.each([null, 0])("gates every visible Restart entry point on a spawned pane with exit %s", async (exitCode) => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  await f.render({ ...f.props, bot: { ...f.props.bot, cwd: "C:\\other" } });
  if (exitCode !== null) await act(async () => { f.exit({ id: "pane-one", exitCode }); });
  const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")].filter((button) => /^(Open terminal here|New shell)$/.test(button.textContent?.trim() ?? ""));
  expect(buttons).toHaveLength(exitCode === null ? 1 : 2);
  f.open.mockClear();
  for (const button of buttons) {
    expect(button.disabled).toBe(true);
    await act(async () => { button.click(); });
  }
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(f.open).not.toHaveBeenCalled();
});

it("has no header Restart button on the own terminal or a worker pane", async () => {
  const f = paneFixture();
  await f.render();
  for (const nick of [null, "one"]) {
    await f.select(nick);
    expect(host.querySelector("header")!.textContent).not.toContain("Restart");
  }
});

it.each([false, true])("persists a folder without reattaching a spawned pane when attachment is pending: %s", async (pending) => {
  const f = paneFixture();
  await f.render();
  let resolve!: (snapshot: TerminalSnapshot) => void;
  if (pending) f.open.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  await f.select("one");
  const pickFolder = vi.fn(async () => "C:\\other");
  Object.assign(window.ogb!, { pickFolder });
  vi.mocked(api).mockResolvedValueOnce({ bot: { ...f.props.bot, cwd: "C:\\other" } });
  f.open.mockClear();
  await act(async () => { [...host.querySelectorAll("button")].find((button) => button.title === "C:\\work")!.click(); });
  expect(api).toHaveBeenCalledWith("/api/bots/bot-1", { method: "PATCH", body: JSON.stringify({ cwd: "C:\\other" }) });
  expect(f.open).not.toHaveBeenCalled();
  expect(f.close).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
  if (pending) await act(async () => { resolve({ id: "pane-one", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }); });
});

it("keeps snapshot labels isolated across panes and bot remounts", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  expect(shownPane()).toBe("one");
  await f.select("two");
  expect(shownPane()).toBe("two");
  f.readBot.mockResolvedValueOnce({ ...f.snapshot, botId: "bot-2", panes: [{ ...f.snapshot.panes[0], sessionId: "foreign", label: "other bot" }] });
  await act(async () => root.render(createElement(TerminalWorkspace, { ...f.props, key: "bot-2", bot: { ...f.props.bot, id: "bot-2" } })));
  expect(await f.names()).toEqual(["other bot"]);
  await act(async () => { f.opened({ botId: "bot-1", id: "ignored", label: "wrong bot", generation: 1 }); });
  expect(await f.names()).toHaveLength(1);
  await act(async () => root.render(createElement(TerminalWorkspace, { ...f.props, key: "bot-1" })));
  expect(await f.names()).toEqual(["one", "two"]);
});

it("pickInitialPane uses the last viewed pane or Main", () => {
  const panes = [{ id: "a" }, { id: "b" }, { id: "c", exited: true }];
  expect(pickInitialPane(panes, "a")).toBe("a");
  expect(pickInitialPane(panes, "c")).toBe("c");
  expect(pickInitialPane(panes, null)).toBeNull();
  expect(pickInitialPane(panes, "gone")).toBeNull();
  expect(pickInitialPane(panes)).toBeNull();
  expect(pickInitialPane([{ id: "a", exited: true }, { id: "b", exited: true }])).toBeNull();
  expect(pickInitialPane([])).toBeNull();
  expect(pickInitialPane([], "gone")).toBeNull();
});

it("opens on Main when nothing was viewed", async () => {
  const f = paneFixture();
  f.snapshot.panes[1].exited = true;
  await f.render();
  expect(shownPane()).toBe("Desk");
  await act(async () => { f.opened({ botId: "bot-1", id: "pane-three", label: "three", generation: 1 }); });
  expect(shownPane()).toBe("Desk");
});

it("treats a pane that exits before opening as exited", async () => {
  const f = paneFixture();
  await f.render({ ...f.props, visible: false });
  await act(async () => { f.exit({ id: "pane-two", exitCode: 0 }); });
  await f.render();
  expect((await paneRows()).find((row) => row.nick === "two")?.state).toBe("ended");
  expect(shownPane()).toBe("Desk");
});

it("walks chat, Main, a picked worker, and Main after the worker closes", async () => {
  const f = paneFixture();
  await f.render({ ...f.props, visible: false });
  expect(f.open).not.toHaveBeenCalled();
  await f.render();
  expect(shownPane()).toBe("Desk");
  await f.select("one");
  await f.render({ ...f.props, visible: false });
  await f.render();
  expect(shownPane()).toBe("one");
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-one" }); });
  await f.render({ ...f.props, visible: false });
  await f.render();
  expect(shownPane()).toBe("Desk");
  expect(f.open.mock.calls.at(-1)?.[0].sessionId).toBeUndefined();
});

it("reopens on the last viewed pane, main included, and falls back when it closes", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  await f.render({ ...f.props, visible: false });
  await f.render();
  expect(shownPane()).toBe("one");
  await f.select(null);
  await act(async () => root.unmount());
  await act(async () => { root = createRoot(host); });
  await f.render();
  expect(shownPane()).toBe("Desk");
  await f.select("one");
  await f.render({ ...f.props, visible: false });
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-one" }); });
  await f.render();
  expect(shownPane()).toBe("Desk");
});

it("stays on Main when workers appear between opens", async () => {
  const f = paneFixture();
  await f.render();
  expect(shownPane()).toBe("Desk");
  await f.render({ ...f.props, visible: false });
  await act(async () => { f.opened({ botId: "bot-1", id: "pane-three", label: "three", generation: 1 }); });
  await f.render();
  expect(shownPane()).toBe("Desk");

  lastViewedPanes.clear();
  await act(async () => root.unmount());
  await act(async () => { root = createRoot(host); });
  f.snapshot.panes.splice(0);
  await f.render();
  expect(await f.names()).toEqual([]);
  expect(shownPane()).toBe("Desk");
  await f.render({ ...f.props, visible: false });
  await act(async () => { f.opened({ botId: "bot-1", id: "pane-new", label: "new", generation: 1 }); });
  await f.render();
  expect(shownPane()).toBe("Desk");
});

it("remembers an ended pane across opens until it closes", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  await act(async () => { f.exit({ id: "pane-one", exitCode: 0 }); });
  await f.render({ ...f.props, visible: false });
  await f.render();
  expect(shownPane()).toBe("one");
  expect((await paneRows()).find((row) => row.nick === "one")?.state).toBe("ended");
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-one" }); });
  await f.render({ ...f.props, visible: false });
  await f.render();
  expect(shownPane()).toBe("Desk");
});

it("remembers picks per bot and returns to Main if a pane closed while away", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  const other = { ...f.props, key: "bot-2", bot: { ...f.props.bot, id: "bot-2", name: "Other" } };
  await act(async () => root.render(createElement(TerminalWorkspace, other)));
  expect(shownPane()).toBe("Other");
  await f.select("two");
  const original = { ...f.props, key: "bot-1" };
  await act(async () => root.render(createElement(TerminalWorkspace, original)));
  expect(shownPane()).toBe("one");
  await act(async () => root.render(createElement(TerminalWorkspace, other)));
  expect(shownPane()).toBe("two");
  f.snapshot.panes.splice(0, 1);
  await act(async () => root.render(createElement(TerminalWorkspace, original)));
  expect(shownPane()).toBe("Desk");
});

it("returns to Main after the user closes the picked pane", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  await act(async () => { closePaneButton()!.click(); });
  expect(f.close).not.toHaveBeenCalled();
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "Close pane")!.click(); });
  expect(f.close).toHaveBeenCalledExactlyOnceWith("pane-one");
  await f.render({ ...f.props, visible: false });
  await f.render();
  expect(shownPane()).toBe("Desk");
});

it("counts a notification-focused pane as last viewed", async () => {
  const f = paneFixture();
  await f.render({ ...f.props, paneFocus: { sessionId: "pane-one" } } as typeof f.props);
  expect(shownPane()).toBe("one");
  await f.render({ ...f.props, visible: false });
  await f.render();
  expect(shownPane()).toBe("one");
});

it("notifies a typed worker follow-up after writing without waiting for the network", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  vi.mocked(api).mockReturnValue(new Promise(() => {}));
  await act(async () => { terminal.__emitData("follow up"); });
  expect(api).not.toHaveBeenCalled();
  await act(async () => {
    terminal.__emitData("\r");
    expect(f.write).toHaveBeenLastCalledWith("pane-one", "\r");
  });
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/terminal/resume", {
    method: "POST", body: resumeBody("pane-one"),
  });
  await act(async () => { terminal.__emitData("still responsive"); });
  expect(f.write).toHaveBeenLastCalledWith("pane-one", "still responsive");
  vi.mocked(api).mockReset();
});

it.each([
  ["\r"], ["\x03", "\x15", "\r"],
  ["\x1b", "\r"], ["\x1b[?1;2c", "\r"],
  ["\x1b[M !!", "\r"], ["\x1b[<0;12;24M", "\r"],
  ["\x1b[99;5u\r"],
])("does not notify key-only worker input %j", async (...chunks) => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  await act(async () => { for (const chunk of chunks) terminal.__emitData(chunk); });
  expect(api).not.toHaveBeenCalled();
});

it.each([
  ["\x1b[A", "\r"], ["\t", "\r"],
  ["x\x1b[D\x7f", "\r"],
])("notifies edited worker input %j", async (...chunks) => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  await act(async () => { for (const chunk of chunks) terminal.__emitData(chunk); });
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/terminal/resume", {
    method: "POST", body: resumeBody("pane-one"),
  });
});

it("notifies Delete after an erased worker line", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  await act(async () => {
    terminal.__emitData("ab");
    terminal.__emitData("\x7f\x7f");
    terminal.__emitData("\x1b[3~\r");
  });
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/terminal/resume", {
    method: "POST", body: resumeBody("pane-one"),
  });
});

it("does not notify typed input in the main terminal or a failed write", async () => {
  const f = paneFixture();
  await f.render();
  await f.select(null);
  await act(async () => { terminal.__emitData("main command\r"); });
  expect(api).not.toHaveBeenCalled();
  await f.select("one");
  f.write.mockRejectedValueOnce(new Error("pane closed"));
  await act(async () => { terminal.__emitData("follow up\r"); });
  expect(api).not.toHaveBeenCalled();
});

it("keeps a partial worker line separate across pane switches", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  await act(async () => { terminal.__emitData("follow up"); });
  await f.select("two");
  await act(async () => { terminal.__emitData("\r"); });
  expect(api).not.toHaveBeenCalled();
  await f.select("one");
  await act(async () => { terminal.__emitData("\r"); });
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/terminal/resume", {
    method: "POST", body: resumeBody("pane-one"),
  });
});

it.each([undefined, null])("lists an ambiguous permission without a pane action (%s)", async workerSessionId => {
  const f = paneFixture();
  const first = "abc00001-first", second = "abc00001-second";
  Object.assign(f.snapshot.panes[0], { sessionId: first, label: "Check" });
  Object.assign(f.snapshot.panes[1], { sessionId: second, label: "Build" });
  const messages: Message[] = [
    { id: "first", at: 0, role: "bot", kind: "launch", text: "Launched Check\nSession: " + first },
    { id: "second", at: 1, role: "bot", kind: "launch", text: "Launched Build\nSession: " + second },
    { id: "ask", at: 2, role: "bot", kind: "note", workerSessionId, workerPermission: "open", text: "[pane abc00001] PERMISSION: Review" },
    { id: "resume", at: 8, role: "bot", kind: "launch", text: `Resumed Build\nSession: ${second}\nSubmitted: 4` },
  ];
  const bot = { ...f.props.bot, messages };
  await act(async () => root.render(createElement(TerminalWorkspace, { ...f.props, bot, paneFocus: { sessionId: second } })));
  expect(host.querySelector('header [role="status"]')).toBeNull();
  expect(chip().getAttribute("aria-label")).toContain("1 waiting");
  expect(chip().querySelector("[data-worker-chip-desktop]")?.textContent).toBe("2 workers");
  expect(chip().querySelector("[data-worker-chip-phone]")?.textContent).toBe("2");
  const list = await openList();
  const waiting = list.querySelectorAll('[data-worker-state="waiting"]');
  expect(waiting).toHaveLength(1);
  expect(waiting[0]!.closest("button")).toBeNull();
  expect(list.querySelectorAll('li button [data-worker-state="working"]')).toHaveLength(2);
  expect(f.write).not.toHaveBeenCalled();
});

it("clears the selected pane's off-page wait when its labelled resume arrives", async () => {
  const f = paneFixture();
  const sessionId = "0f3c9a1e-full";
  const label = "Check | Codex | high";
  Object.assign(f.snapshot.panes[0], { sessionId, label });
  const ask: Message = { id: "ask", at: 1, role: "bot", kind: "note", workerPermission: "open", text: "[pane 0f3c9a1e] PERMISSION: Review" };
  const bot: BotState = {
    ...f.props.bot, threadId: "thread", title: "", description: "", notifications: true, color: "blue", unread: false,
    modelSelection: { instanceId: "test", model: "test" }, workerPermissions: [ask], hasMore: true, activeLeafId: "tail",
    messages: [{ id: "tail", at: 2, role: "bot", kind: "text", parentId: "older" }],
  };
  const paneFocus = { sessionId };
  const render = (bot: BotState) => act(async () => root.render(createElement(TerminalWorkspace, { ...f.props, bot, paneFocus })));
  const status = () => host.querySelector('header [role="status"]')?.textContent;
  await render(bot);
  expect(status()).toBe("Waiting");
  await act(async () => { terminal.__emitData("follow up\r"); });
  expect(f.write).toHaveBeenCalledExactlyOnceWith(sessionId, "follow up\r");
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/terminal/resume", {
    method: "POST", body: resumeBody(sessionId, ask.id),
  });
  expect(status()).toBe("Waiting");
  const message: Message = {
    id: "resume", at: 4, role: "bot", kind: "launch", parentId: "tail",
    text: `Resumed ${label}\nLabel: ${label}\nSession: ${sessionId}\nSubmitted: 3`,
  };
  const next = reducer({ ...initialState, bots: [bot] }, { type: "messageAdded", threadId: bot.threadId, message });
  await render(next.bots[0]!);
  expect(shownPane()).toBe("Check");
  expect(status()).toBeUndefined();
  expect(await paneRows()).toContainEqual(expect.objectContaining({ nick: "Check", state: "working" }));
});

it("binds the desktop notification to the worker row before the write settles", async () => {
  const f = paneFixture();
  const sessionId = "0f3c9a1e-full";
  f.snapshot.panes[0].sessionId = sessionId;
  const messages: Message[] = [
    { id: "launch", at: 1, role: "bot", kind: "launch", text: `Launched WORKER\nLabel: WORKER\nSession: ${sessionId}` },
    { id: "settled", at: 2, role: "bot", kind: "note", text: "[pane 0f3c9a1e] [WORKER] from Desk (bot-1): DONE WORKER branch=x sha=y dirty=no" },
  ];
  const bot = { ...f.props.bot, messages };
  await f.render({ ...f.props, bot });
  await f.select("WORKER");
  let finish!: () => void;
  f.write.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
  await act(async () => { terminal.__emitData("follow up\r"); });
  expect(api).not.toHaveBeenCalled();
  const updated = { ...bot, messages: [...messages, { ...messages[1], id: "reported-again", at: 3 }] };
  await f.render({ ...f.props, bot: updated });
  await act(async () => { finish(); });
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/terminal/resume", {
    method: "POST", body: resumeBody(sessionId, "settled"),
  });
});

it("binds the desktop notification to the active branch when a fork holds a later note", async () => {
  const f = paneFixture();
  const sessionId = "0f3c9a1e-full";
  f.snapshot.panes[0].sessionId = sessionId;
  const messages: Message[] = [
    { id: "launch", at: 1, role: "bot", kind: "launch", parentId: null, text: `Launched WORKER\nLabel: WORKER\nSession: ${sessionId}` },
    { id: "settled", at: 2, role: "bot", kind: "note", parentId: "launch", text: "[pane 0f3c9a1e] [WORKER] from Desk (bot-1): DONE WORKER branch=x sha=y dirty=no" },
    { id: "inactive-later", at: 3, role: "bot", kind: "note", parentId: "launch", text: "[pane 0f3c9a1e] [WORKER] from Desk (bot-1): DONE WORKER branch=x sha=z dirty=no" },
  ];
  const bot = { ...f.props.bot, messages, activeLeafId: "settled" };
  await f.render({ ...f.props, bot });
  await f.select("WORKER");
  await act(async () => { terminal.__emitData("follow up\r"); });
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/terminal/resume", {
    method: "POST", body: resumeBody(sessionId, "settled"),
  });
});

type IOEntry = { isIntersecting: boolean };
type IOInstance = { fire: (intersecting: boolean) => void; observe: Mock; disconnect: Mock };

function stubIntersectionObserver() {
  const instances: IOInstance[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    observe = vi.fn();
    disconnect = vi.fn();
    constructor(private cb: (entries: IOEntry[]) => void) {
      instances.push(this as unknown as IOInstance);
    }
    fire(intersecting: boolean) {
      this.cb([{ isIntersecting: intersecting }]);
    }
  });
  return instances;
}

it("replays only once the terminal is on screen", async () => {
  const ios = stubIntersectionObserver();
  const open = vi.fn(async () => ({ id: "session-seen", cwd: "C:\\work", shell: "pwsh.exe", output: "SNAP", seq: 1, exitCode: null, cols: 100, rows: 30 }));
  const bot = mountBridge({ appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(ios).toHaveLength(1);
  expect(terminal.resize).not.toHaveBeenCalled();
  expect(terminal.write).not.toHaveBeenCalled();
  await act(async () => { ios[0].fire(false); });
  expect(terminal.write).not.toHaveBeenCalled();
  await act(async () => { ios[0].fire(true); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.resize).toHaveBeenCalledWith(100, 30);
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SNAP"]);
  expect(terminal.options.disableStdin).toBe(false);
  expect(ios[0].disconnect).toHaveBeenCalled();
  await act(async () => { ios[0].fire(true); });
  expect(terminal.write).toHaveBeenCalledTimes(1);
});

it("disconnects the on-screen observer on unmount without replaying", async () => {
  const ios = stubIntersectionObserver();
  const open = vi.fn(async () => ({ id: "session-gone", cwd: "C:\\work", shell: "pwsh.exe", output: "SNAP", seq: 1, exitCode: null, cols: 100, rows: 30 }));
  const bot = mountBridge({ appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(ios).toHaveLength(1);
  expect(terminal.write).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  root = undefined as unknown as ReturnType<typeof createRoot>;
  expect(ios[0].disconnect).toHaveBeenCalled();
  await act(async () => { ios[0].fire(true); });
  expect(terminal.resize).not.toHaveBeenCalled();
  expect(terminal.write).not.toHaveBeenCalled();
});

it("replays at once without IntersectionObserver", async () => {
  expect("IntersectionObserver" in globalThis).toBe(false);
  const open = vi.fn(async () => ({ id: "session-plain", cwd: "C:\\work", shell: "pwsh.exe", output: "SNAP", seq: 1, exitCode: null, cols: 100, rows: 30 }));
  const bot = mountBridge({ appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.resize).toHaveBeenCalledWith(100, 30);
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["SNAP"]);
});

type LiveQueueEntry = { id: string; data: string; seq: number };
async function liveQueues() {
  const module = await import("./TerminalWorkspace") as unknown as { terminalLiveQueues?: LiveQueueEntry[][] };
  expect(module.terminalLiveQueues, "terminalLiveQueues hook").toBeDefined();
  return module.terminalLiveQueues!;
}

it("queues nothing while hidden with no attach in flight", async () => {
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  const open = vi.fn(async () => ({ id: "session-hide", cwd: "C:\\work", shell: "pwsh.exe", output: "HIDE_SNAP", seq: 1, exitCode: null }));
  const bot = mountBridge({
    appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  });
  const render = (visible: boolean) => root.render(createElement(TerminalWorkspace, { bot, visible, focusBlocked: false, onClose: vi.fn() }));
  await act(async () => render(false));
  expect(open).not.toHaveBeenCalled();
  await act(async () => {
    receive({ id: "other-pane", data: "OTHER", seq: 99 });
    receive({ id: "session-hide", data: "HIDDEN_EARLY", seq: 99 });
  });
  // No attach in flight, so every event is dropped instead of queued.
  expect((await liveQueues()).flat()).toHaveLength(0);
  await act(async () => render(true));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["HIDE_SNAP"]);
});

it("shows attaching-session output mid-replay once, in order", async () => {
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  let writeCb: (() => void) | undefined;
  terminal.write.mockImplementation((data: string, cb?: () => void) => {
    if (String(data) === "MID_SNAP") {
      writeCb = cb;
      return;
    }
    if (typeof cb === "function") queueMicrotask(cb);
  });
  const open = vi.fn(async () => ({ id: "session-mid", cwd: "C:\\work", shell: "pwsh.exe", output: "MID_SNAP", seq: 1, exitCode: null }));
  const bot = mountBridge({
    appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["MID_SNAP"]);
  await act(async () => {
    receive({ id: "session-mid", data: "live-b", seq: 3 });
    receive({ id: "other-pane", data: "OTHER", seq: 99 });
    receive({ id: "session-mid", data: "live-a", seq: 2 });
    receive({ id: "session-mid", data: "live-a-dup", seq: 2 });
  });
  // Only the attaching session is queued; other panes' output is dropped.
  expect((await liveQueues()).flat().map((event) => event.data).sort()).toEqual(["live-a", "live-a-dup", "live-b"]);
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["MID_SNAP"]);
  await act(async () => { writeCb?.(); });
  await act(async () => { await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["MID_SNAP", "live-a", "live-b"]);
});

it("keeps new-session output from the restart fallback gap", async () => {
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  let resolveFallback!: (value: TerminalSnapshot) => void;
  const open = vi.fn(async (opts: { restart?: boolean }) => {
    if (opts.restart) return { needsFolder: true as const, reason: "explicit-unavailable" };
    if (open.mock.calls.length === 1) return { id: "session-old", cwd: "C:\\work", shell: "pwsh.exe", output: "OLD", seq: 1, exitCode: null as number | null, launchProject: "C:\\elsewhere" };
    return new Promise<TerminalSnapshot>((resolve) => { resolveFallback = resolve; });
  });
  const bridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    open,
    write: vi.fn(),
    resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge, pickFolder: vi.fn(async () => null) } });
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, {
    bot: { id: "bot-gap-new", name: "Desk", cwd: "C:\\work" },
    visible: true,
    focusBlocked: false,
    onClose: vi.fn(),
  })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["OLD"]);
  const restartBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"));
  expect(restartBtn).toBeTruthy();
  await act(async () => { restartBtn!.click(); });
  const confirmBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal");
  expect(confirmBtn).toBeTruthy();
  await act(async () => { confirmBtn!.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  // New session output arrives while the fallback open is still pending.
  await act(async () => {
    receive({ id: "session-new", data: "NEW_GAP", seq: 2 });
  });
  await act(async () => {
    resolveFallback({ id: "session-new", cwd: "C:\\work", shell: "pwsh.exe", output: "NEW", seq: 1, exitCode: null });
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["OLD", "NEW", "NEW_GAP"]);
});

it("drops a pending on-screen replay on hide and replays fresh on show", async () => {
  const ios = stubIntersectionObserver();
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  const open = vi.fn(async () => open.mock.calls.length === 1
    ? { id: "session-drop", cwd: "C:\\work", shell: "pwsh.exe", output: "STALE", seq: 1, exitCode: null as number | null }
    : { id: "session-drop", cwd: "C:\\work", shell: "pwsh.exe", output: "STALE\nLATEST", seq: 3, exitCode: null as number | null });
  const bot = mountBridge({
    appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  });
  const render = (visible: boolean) => root.render(createElement(TerminalWorkspace, { bot, visible, focusBlocked: false, onClose: vi.fn() }));
  await act(async () => render(true));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(ios).toHaveLength(1);
  expect(terminal.write).not.toHaveBeenCalled();
  await act(async () => render(false));
  expect(ios[0].disconnect).toHaveBeenCalled();
  await act(async () => {
    receive({ id: "session-drop", data: "LATEST-2", seq: 2 });
    receive({ id: "session-drop", data: "LATEST-3", seq: 3 });
  });
  expect((await liveQueues()).flat()).toHaveLength(0);
  await act(async () => render(true));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(open).toHaveBeenCalledTimes(2);
  expect(ios).toHaveLength(2);
  await act(async () => { ios[0].fire(true); });
  expect(terminal.write).not.toHaveBeenCalled();
  await act(async () => { ios[1].fire(true); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["STALE\nLATEST"]);
  expect((await liveQueues()).flat()).toHaveLength(0);
});

it("drops a snapshot that settles while hidden and reopens on show", async () => {
  const ios = stubIntersectionObserver();
  let receive!: (event: { id: string; data: string; seq: number }) => void;
  let resolveOpen!: (value: TerminalSnapshot) => void;
  const open = vi.fn(async () => {
    if (open.mock.calls.length === 1) return new Promise<TerminalSnapshot>((resolve) => { resolveOpen = resolve; });
    return { id: "session-late", cwd: "C:\\work", shell: "pwsh.exe", output: "FRESH", seq: 3, exitCode: null as number | null };
  });
  const bot = mountBridge({
    appearance: vi.fn(async () => null), open, write: vi.fn(), resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: () => vi.fn(),
  });
  const render = (visible: boolean) => root.render(createElement(TerminalWorkspace, { bot, visible, focusBlocked: false, onClose: vi.fn() }));
  await act(async () => render(true));
  await act(async () => render(false));
  expect(open).toHaveBeenCalledTimes(1);
  await act(async () => {
    resolveOpen({ id: "session-late", cwd: "C:\\work", shell: "pwsh.exe", output: "STALE", seq: 1, exitCode: null });
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(ios).toHaveLength(0);
  await act(async () => {
    receive({ id: "session-late", data: "LIVE", seq: 2 });
  });
  expect((await liveQueues()).flat()).toHaveLength(0);
  await act(async () => render(true));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(open).toHaveBeenCalledTimes(2);
  expect(ios).toHaveLength(1);
  await act(async () => { ios[0].fire(true); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(terminal.write.mock.calls.map(([text]) => text)).toEqual(["FRESH"]);
});

it("shows Alt+N row titles only for workers 1 to 9 with 16 workers", async () => {
  const open = vi.fn(async (input: { sessionId?: string }) => ({ id: input.sessionId ?? "session-main", cwd: "C:\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
  const panes = Array.from({ length: 16 }, (_, index) => ({ sessionId: `pane-${index + 1}`, generation: 1, label: `worker-${index + 1}`, cwd: "C:\work", main: false, exited: false }));
  const readBot = vi.fn(async () => ({ botId: "bot-1", seq: 0, capturedAt: 0, exitCode: null, exited: false, screenText: "", recentText: "", truncated: false, panes }));
  const bot = mountBridge({ appearance: vi.fn(async () => null), open, readBot, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => vi.fn(), onExit: () => vi.fn() });
  await act(async () => root.render(createElement(TerminalWorkspace, { bot, visible: true, focusBlocked: false, onClose: vi.fn() })));
  await act(async () => { await Promise.resolve(); });

  const list = await openList();
  expect(list.querySelector<HTMLButtonElement>("[data-worker-terminal]")?.title).toBe("");
  const rows = [...list.querySelectorAll<HTMLButtonElement>("li button")];
  expect(rows).toHaveLength(16);
  expect([rows[0].title, rows[0].dataset.tipKey]).toEqual(["worker-1", "Alt+1"]);
  expect([rows[8].title, rows[8].dataset.tipKey]).toEqual(["worker-9", "Alt+9"]);
  expect(rows[9].dataset.tipKey).toBeUndefined();
  expect(rows[9].title).toBe("");
  expect(rows[15].title).toBe("");
});

it("runs on a web bridge prop with no preload, without new-shell controls, and hands xterm the parse callback", async () => {
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  let receive!: (event: { id: string; data: string; seq: number; done?: () => void }) => void;
  let exit!: (event: { id: string; exitCode: number }) => void;
  const write = vi.fn(async () => {});
  const readBot = vi.fn(async () => ({ botId: "bot-web", seq: 0, capturedAt: 0, exitCode: null, exited: false, screenText: "", recentText: "", truncated: false, panes: [{ sessionId: "pane-1", generation: 1, label: "codex-1", cwd: "C:\\work", main: false, exited: false }] }));
  const webBridge: TerminalBridge = {
    appearance: vi.fn(async () => null),
    readBot,
    open: vi.fn(async () => ({ id: "session-web", cwd: "", shell: "", output: "web snapshot", seq: 3, exitCode: null })),
    write,
    resize: vi.fn(async () => {}),
    onData: (cb) => { receive = cb; return vi.fn(); },
    onExit: (cb) => { exit = cb; return vi.fn(); },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, { bot: { id: "bot-web", name: "Web", cwd: "C:\\work" }, visible: true, focusBlocked: false, onClose: vi.fn(), webBridge })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(window.ogb).toBeUndefined();
  expect(readBot).toHaveBeenCalledWith("bot-web", { panesOnly: true });
  expect(webBridge.open).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[aria-label="Choose a folder"]')).toBeNull();
  expect(host.textContent).toContain("work");
  const done = vi.fn();
  await act(async () => { receive({ id: "session-web", data: "live", seq: 4, done }); });
  expect(terminal.write).toHaveBeenLastCalledWith("live", done);
  terminal.__emitData("\x1b[A");
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(write).toHaveBeenCalledWith("session-web", "\x1b[A");
  await act(async () => { exit({ id: "session-web", exitCode: 1 }); });
  expect(host.textContent).toMatch(/The terminal closed\./i);
  expect([...host.querySelectorAll("button")].some((el) => /New shell|Restart|새 셸/i.test(el.textContent ?? ""))).toBe(false);
});

it.each(["is gone", "still fades out"])("takes no typing when a closed dialog %s, since the person was not in it", async (how) => {
  const f = paneFixture();
  await f.render();
  await f.render({ ...f.props, focusBlocked: true });
  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.appendChild(document.createElement("input")).focus();
  if (how === "is gone") dialog.remove();
  else dialog.setAttribute("inert", "");
  terminal.focus.mockClear();
  try {
    await f.render();
    expect(terminal.focus).not.toHaveBeenCalled();
  } finally {
    dialog.remove();
  }
});

it.each(["input", "textarea"])("leaves the cursor in the %s after closing search", async (tag) => {
  const f = paneFixture();
  await f.render();
  await f.render({ ...f.props, focusBlocked: true });
  const field = document.body.appendChild(document.createElement(tag));
  field.focus();
  terminal.focus.mockClear();
  try {
    await f.render();
    expect(terminal.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
  } finally {
    field.remove();
  }
});

it("keeps the keyboard in the chat box when the docked worker pane closes on its own", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  const chatBox = document.createElement("textarea");
  document.body.append(chatBox);
  chatBox.focus();
  terminal.focus.mockClear();
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-one" }); });
  expect(shownPane()).toBe("Desk");
  expect(terminal.focus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(chatBox);
  chatBox.remove();
});

it("focuses Main on Restart after a quiet hand-off from a closed worker pane", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("one");
  const chatBox = document.createElement("textarea");
  document.body.append(chatBox);
  chatBox.focus();
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-one" }); });
  expect(shownPane()).toBe("Desk");
  await f.render({ ...f.props, bot: { ...f.props.bot, cwd: "C:\\other" } });
  terminal.focus.mockClear();
  const here = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("Open terminal here"))!;
  await act(async () => { here.click(); });
  const confirm = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Restart terminal")!;
  await act(async () => { confirm.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(f.open).toHaveBeenLastCalledWith(expect.objectContaining({ restart: true }));
  expect(terminal.focus).toHaveBeenCalled();
  chatBox.remove();
});

it("moves the keyboard to Main when the closed worker pane had it", async () => {
  const f = paneFixture();
  await f.render();
  await f.select("two");
  const xtermInput = document.createElement("textarea");
  host.querySelector("[data-orbit-terminal] > div")!.append(xtermInput);
  xtermInput.focus();
  terminal.focus.mockClear();
  await act(async () => { f.closed({ botId: "bot-1", id: "pane-two" }); });
  expect(shownPane()).toBe("Desk");
  expect(terminal.focus).toHaveBeenCalled();
});

it("never restarts Main on a pane switch after Try again, and Try again on a live Main reattaches", async () => {
  const f = paneFixture();
  await f.render();
  f.write.mockRejectedValueOnce(new Error("write failed"));
  await act(async () => { terminal.__emitData("ls\r"); });
  const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
  expect(retry).toBeTruthy();
  await act(async () => { retry.click(); });
  expect(f.open).toHaveBeenLastCalledWith(expect.objectContaining({ restart: false }));
  await f.select("one");
  await f.select(null);
  expect(f.open.mock.calls.filter(([input]) => !input.sessionId).map(([input]) => input.restart)).toEqual([false, false, false]);
});

it("never restarts Main on a pane switch after a folder pick", async () => {
  const f = paneFixture();
  const pickFolder = vi.fn(async () => "C:\\new");
  Object.assign(window.ogb!, { pickFolder });
  vi.mocked(api).mockResolvedValue({ bot: { id: "bot-1", name: "Desk", cwd: "C:\\new" } });
  f.open.mockResolvedValueOnce({ needsFolder: true, reason: "choose-folder" });
  await f.render();
  const choose = host.querySelector<HTMLButtonElement>('[role="status"] button')!;
  await act(async () => { choose.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(pickFolder).toHaveBeenCalled();
  await f.select("one");
  await f.select(null);
  expect(f.open.mock.calls.filter(([input]) => !input.sessionId).map(([input]) => input.restart)).toEqual([false, false, false]);
});

it("never shows Main or sends it a key while a clicked worker waits on the pane list", async () => {
  const { createWebTerminalBridge } = await import("@/lib/web-terminal-bridge");
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const writes: { sessionId: string; data: string }[] = [];
  const lives: string[] = [];
  let release!: () => void;
  const listed = new Promise<void>((resolve) => { release = resolve; });
  let asked!: () => void;
  const rosterAsked = new Promise<void>((resolve) => { asked = resolve; });
  const roster = [{ sessionId: "main", label: "Main", generation: 1, main: true }, { sessionId: "worker", label: "Worker", generation: 1, main: false }];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1");
    if (url.pathname.endsWith("/terminal/live")) {
      const sessionId = url.searchParams.get("sessionId") ?? "main";
      lives.push(sessionId);
      const frame = { kind: "snapshot", lease: "lease", sessionId, generation: 1, output: `${sessionId} scrollback`, seq: 5, cols: 80, rows: 24, exitCode: null };
      const body = new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
        init?.signal?.addEventListener("abort", () => { try { controller.close(); } catch {} }, { once: true });
      } });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname.endsWith("/terminal/input")) {
      writes.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }
    if (url.pathname.endsWith("/terminal")) {
      asked();
      await listed;
      return Response.json({ panes: roster });
    }
    return Response.json({ ok: true });
  }));
  const webBridge = createWebTerminalBridge("bot-web");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const painted = terminal.write.mock.calls.length;
  try {
    await act(async () => root.render(createElement(TerminalWorkspace, { bot: { id: "bot-web", name: "Web" }, visible: true, focusBlocked: false, onClose: vi.fn(), paneFocus: { sessionId: "worker" }, webBridge })));
    await act(async () => { await rosterAsked; });
    await act(async () => { terminal.__emitData("q"); });
    expect(lives).toEqual([]);
    expect(terminal.write.mock.calls.slice(painted).map(([text]) => text)).not.toContain("main scrollback");
    expect(writes).toEqual([]);
    await act(async () => { release(); });
    await vi.waitFor(() => expect(terminal.write.mock.calls.slice(painted).map(([text]) => text)).toContain("worker scrollback"));
    expect(lives.at(-1)).toBe("worker");
    await act(async () => { terminal.__emitData("z"); });
    await vi.waitFor(() => expect(writes).toEqual([expect.objectContaining({ sessionId: "worker", data: "z" })]));
  } finally {
    release();
    await webBridge.cancelOpen?.("bot-web");
  }
});

it("never sends Main a key when the bridge's pane list would land before the workspace's", async () => {
  const { createWebTerminalBridge } = await import("@/lib/web-terminal-bridge");
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const writes: { sessionId: string; data: string }[] = [];
  const lives: string[] = [];
  let bridgeRosters = 0;
  let release!: () => void;
  const listed = new Promise<void>((resolve) => { release = resolve; });
  let asked!: () => void;
  const rosterAsked = new Promise<void>((resolve) => { asked = resolve; });
  const roster = [{ sessionId: "main", label: "Main", generation: 1, main: true }, { sessionId: "worker", label: "Worker", generation: 1, main: false }];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1");
    if (url.pathname.endsWith("/terminal/live")) {
      const sessionId = url.searchParams.get("sessionId") ?? "main";
      lives.push(sessionId);
      const frame = { kind: "snapshot", lease: "lease", sessionId, generation: 1, output: `${sessionId} scrollback`, seq: 5, cols: 80, rows: 24, exitCode: null };
      const body = new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
        init?.signal?.addEventListener("abort", () => { try { controller.close(); } catch {} }, { once: true });
      } });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname.endsWith("/terminal/input")) {
      writes.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }
    if (url.pathname.endsWith("/terminal")) {
      // The bridge's own pane read asks past the cache and answers at once; the workspace's waits.
      if (init?.cache === "no-store") bridgeRosters++;
      else {
        asked();
        await listed;
      }
      return Response.json({ panes: roster });
    }
    return Response.json({ ok: true });
  }));
  const webBridge = createWebTerminalBridge("bot-web");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const painted = terminal.write.mock.calls.length;
  try {
    await act(async () => root.render(createElement(TerminalWorkspace, { bot: { id: "bot-web", name: "Web" }, visible: true, focusBlocked: false, onClose: vi.fn(), paneFocus: { sessionId: "worker" }, webBridge })));
    await act(async () => { await rosterAsked; });
    await act(async () => { terminal.__emitData("q"); });
    expect(bridgeRosters).toBe(0);
    expect(lives).toEqual([]);
    expect(writes).toEqual([]);
    await act(async () => { release(); });
    await vi.waitFor(() => expect(terminal.write.mock.calls.slice(painted).map(([text]) => text)).toContain("worker scrollback"));
    expect(lives).toEqual(["worker"]);
    await act(async () => { terminal.__emitData("z"); });
    await vi.waitFor(() => expect(writes).toEqual([expect.objectContaining({ sessionId: "worker", data: "z" })]));
  } finally {
    release();
    await webBridge.cancelOpen?.("bot-web");
  }
});

it("opens Main once the pane list lands without the clicked worker", async () => {
  const f = paneFixture();
  let release!: (snapshot: typeof f.snapshot) => void;
  f.readBot.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  await act(async () => root.render(createElement(TerminalWorkspace, { ...f.props, paneFocus: { sessionId: "pane-gone" } })));
  expect(f.open).not.toHaveBeenCalled();
  await act(async () => { release(f.snapshot); });
  expect(f.open).toHaveBeenCalledTimes(1);
  expect(f.open.mock.calls[0]?.[0].sessionId).toBeUndefined();
});

function pressFixture() {
  const f = paneFixture();
  const answer = f.open.getMockImplementation()!;
  let settle!: (fail?: string) => void;
  const opening = new Promise<string | undefined>((resolve) => { settle = resolve; });
  f.open.mockImplementation(async (input) => {
    const fail = input.sessionId === "pane-one" ? await opening : undefined;
    if (fail) throw new Error(fail);
    return answer(input);
  });
  const press = (sessionId: string) => act(async () => root.render(createElement(TerminalWorkspace, { ...f.props, paneFocus: { sessionId, workerOnly: true } })));
  return { ...f, press, settle: (fail?: string) => act(async () => settle(fail)) };
}

it.each([
  ["a second press on another one while it opened", 2, undefined],
  ["a press on another one that failed to open", 1, "terminal bridge unreachable"],
])("stays on the worker picked in the list after %s", async (_name, presses, fail) => {
  const f = pressFixture();
  await f.render({ ...f.props, visible: false });
  for (let n = 0; n < presses; n++) await f.press("pane-one");
  await f.settle(fail);
  await f.select("two");
  await act(async () => { f.opened({ botId: "bot-1", id: "pane-three", label: "three", generation: 1 }); });
  await act(async () => { terminal.__emitData("hello\r"); });
  expect(shownPane()).toBe("two");
  expect(f.write).toHaveBeenLastCalledWith("pane-two", "hello\r");
});

it("closes once when a worker pressed twice is gone", async () => {
  const f = pressFixture();
  await f.render({ ...f.props, visible: false });
  await f.press("pane-one");
  await f.press("pane-one");
  await f.settle("Unknown terminal");
  expect(f.props.onClose).toHaveBeenCalledOnce();
});

it("opens a pressed worker the list lacks when the second look at the list fails", async () => {
  const f = pressFixture();
  await f.render({ ...f.props, visible: false });
  f.readBot.mockRejectedValueOnce(new Error("terminal bridge unreachable"));
  await f.press("pane-three");
  expect(f.open).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "pane-three" }));
  expect(f.props.onClose).not.toHaveBeenCalled();
});

it("opens Main picked while a pressed worker is still looked up, and stays there", async () => {
  const f = pressFixture();
  await f.render({ ...f.props, visible: false });
  let found!: (snapshot: typeof f.snapshot) => void;
  f.readBot.mockImplementationOnce(() => new Promise((resolve) => { found = resolve; }));
  await f.press("pane-three");
  await f.select(null);
  await act(async () => found({ ...f.snapshot, panes: [...f.snapshot.panes, { ...f.snapshot.panes[0], sessionId: "pane-three", label: "three" }] }));
  expect(shownPane()).toBe("Desk");
  expect(f.open.mock.calls.map(([input]) => input.sessionId)).toEqual([undefined]);
});
