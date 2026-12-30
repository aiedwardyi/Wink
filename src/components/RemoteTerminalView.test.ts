// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Bot, ScrollText } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";

const store = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async () => {
  const actual = await vi.importActual<typeof import("@/state/store")>("@/state/store");
  return { ...actual, api: store.api };
});

import { I18nProvider, translate } from "@/lib/i18n";
import { ConnectionError } from "@/lib/error-text";
import { ServerError } from "@/lib/server-error-text";
import { lastViewedPanes } from "@/lib/terminal-panes";
import * as usageStats from "@/lib/usage-stats";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import { paintRun, runPaint } from "@/lib/ansi-palette";
import { RemoteTerminalView, snapshotText } from "./RemoteTerminalView";
import { ProviderMark } from "./ProviderIcons";

const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "App.tsx"), "utf8");

afterEach(() => {
  lastViewedPanes.clear();
  localStorage.clear();
  store.api.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

async function renderView(visible = true, messages: Message[] = []) {
  const onClose = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada", messages }, visible, onClose }))),
  );
  return { host, root, onClose };
}

const button = (host: HTMLElement, label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const click = (target: Element) => target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
const title = (host: HTMLElement) => host.querySelector("header h1")?.textContent;
const rows = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>("[data-worker-list] li button")];
const nickOf = (row: Element) => row.querySelector("span.truncate.font-medium")?.textContent;
const stateOf = (row: Element) => row.querySelector("[data-worker-state]")?.getAttribute("data-worker-state");
async function openList(host: HTMLElement) {
  if (!host.querySelector("[data-worker-list]")) await act(async () => click(host.querySelector("header [data-worker-strip]")!));
  return rows(host);
}
async function pickPane(host: HTMLElement, nick: string) {
  const row = (await openList(host)).find((item) => nickOf(item) === nick);
  if (!row) throw new Error(`no row ${nick}`);
  await act(async () => click(row));
}
async function pickMain(host: HTMLElement) {
  await openList(host);
  await act(async () => click(host.querySelector("[data-worker-terminal]")!));
}
// Terminal reads skip the browser cache, so a hung read never holds the next one, and say when their answer begins.
const READ = [expect.objectContaining({ cache: "no-store" }), expect.any(Function)];
const composer = (host: HTMLElement) => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Type a command"]');
const sends = () => store.api.mock.calls.filter(([path]) => String(path).endsWith("/send"));
// submittedAgo is elapsed wall time, so only its presence is pinned.
const resumeBody = (sessionId: string, afterMessageId?: string) => expect.toSatisfy((body: string) => {
  const { submittedAgo, ...rest } = JSON.parse(body);
  return Number.isInteger(submittedAgo) && JSON.stringify(rest) === JSON.stringify({ sessionId, afterMessageId });
});

function typeLine(input: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressEnter(input: HTMLTextAreaElement, shiftKey = false) {
  const event = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, shiftKey, bubbles: true, cancelable: true });
  input.dispatchEvent(event);
  return event;
}

function pointer(coarse: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: coarse && query === "(pointer: coarse)" }));
}

const typingSnapshot = async (path: string) =>
  path.endsWith("/send") ? { screenText: "$ sent", sessionId: "s1", generation: 2 } : { screenText: "$", sessionId: "s1", generation: 2 };

describe("RemoteTerminalView", () => {
  it("paints the first phone snapshot with the active skin when the portal starts detached", async () => {
    const portal = document.createElement("div");
    const host = document.createElement("div");
    const style = document.createElement("style");
    style.textContent = ":root { color-scheme: light; --color-inset: #e3e6ec; --color-ink: #1b1d22; }";
    document.head.append(style);
    document.body.append(host);
    const runs: TerminalRun[] = [
      { t: "Levitating…", fg: "#ffe64b" },
      { t: "Read 2 files", fg: "#999999" },
      { t: "Working…", fg: "#999999", d: 1 },
      { t: "○", fg: "#eeeeee" },
      { t: "main | ctx 2k/200k", fg: "#999999" },
    ];
    store.api.mockResolvedValue({ screenText: runs.map((run) => run.t).join("\n"), screenRuns: runs.map((run) => [run]) });
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(I18nProvider, null, createElement("div", {
          ref: (element: HTMLDivElement | null) => { if (element && !portal.isConnected) element.append(portal); },
        }, createPortal(createElement(RemoteTerminalView, {
          bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: vi.fn(),
        }), portal)))),
      );
      const palette = runPaint((name) => getComputedStyle(document.documentElement).getPropertyValue(`--color-${name}`).trim());
      const expected = document.createElement("span");
      const colors = runs.map((run) => {
        expected.style.color = paintRun(run, palette).color!;
        return expected.style.color;
      });
      expect([...host.querySelectorAll<HTMLSpanElement>("pre > span")].map((span) => span.style.color)).toEqual(colors);
    } finally {
      await act(async () => root.unmount());
      style.remove();
    }
  });

  it.each([true, false])("counts remote-terminal only when visible (%s)", async (visible) => {
    const track = vi.spyOn(usageStats, "trackScreen").mockImplementation(() => {});
    store.api.mockResolvedValue({ screenText: "$" });
    const { root } = await renderView(visible);
    try {
      expect(track.mock.calls.filter(([name]) => name === "remote-terminal")).toHaveLength(visible ? 1 : 0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([false, true])("opens at the prompt above trailing blank rows (styled %s)", async (styled) => {
    const lines = ["PS C:\\work> ", ...Array(50).fill("   ")];
    store.api.mockResolvedValue({ screenText: lines.join("\n"), ...(styled ? { screenRuns: lines.map((t) => [{ t }]) } : {}) });
    const { host, root } = await renderView();
    try {
      expect(host.querySelector("pre")?.textContent).toBe(lines[0]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps internal blank rows and a full output screen", async () => {
    const screenText = ["first", "", ...Array.from({ length: 50 }, (_, i) => `output ${i}`), "PS>"].join("\n");
    store.api.mockResolvedValue({ screenText });
    const { host, root } = await renderView();
    try {
      expect(host.querySelector("pre")?.textContent).toBe(screenText);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("stops following while scrolled up and resumes at the bottom", async () => {
    vi.useFakeTimers();
    let screenText = "first output";
    store.api.mockImplementation(async () => ({ screenText }));
    const { host, root } = await renderView();
    try {
      const pre = host.querySelector("pre")!;
      Object.defineProperty(pre, "scrollHeight", { configurable: true, value: 1000 });
      Object.defineProperty(pre, "clientHeight", { configurable: true, value: 200 });
      pre.scrollTop = 300;
      await act(async () => pre.dispatchEvent(new Event("scroll", { bubbles: true })));
      screenText = "more output";
      await act(async () => vi.advanceTimersByTime(1000));
      expect(pre.scrollTop).toBe(300);
      pre.scrollTop = 800;
      await act(async () => pre.dispatchEvent(new Event("scroll", { bubbles: true })));
      screenText = "latest output";
      await act(async () => vi.advanceTimersByTime(1000));
      expect(pre.scrollTop).toBe(1000);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders recent text then the live screen with the cwd", async () => {
    store.api.mockResolvedValue({ screenText: "$ ls", recentText: "done", cwd: "C:\work", exited: false });
    const { host, root } = await renderView();
    expect(store.api).toHaveBeenCalledWith("/api/bots/bot-1/terminal", ...READ);
    expect(host.querySelector("pre")?.textContent).toBe("done\n\n$ ls");
    expect(host.textContent).toContain("C:\work");
    await act(async () => root.unmount());
  });

  describe("on a phone", () => {
    const phoneOnly = () => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_QUERY }));

    it("drops the folder line, keeps the same buttons in the same order, and tightens them to 40px taps", async () => {
      phoneOnly();
      store.api.mockResolvedValue({ screenText: "$ ls", cwd: "D:\\wink\\scratch", exited: false, panes: [{ sessionId: "main", main: true }] });
      const { host, root } = await renderView();
      try {
        const header = host.querySelector("header")!;
        expect(header.querySelector("p")).toBeNull();
        expect(header.textContent).not.toContain("wink");
        expect(title(host)).toBe("Terminal / Ada");
        // The title word and slash hide below md so the worker name takes the room; the name itself never hides.
        const h1 = header.querySelector("h1")!;
        const hidden = [...h1.querySelectorAll("span")].filter((el) => el.className.split(" ").includes("max-md:hidden"));
        expect(hidden.map((el) => el.textContent)).toEqual(["Terminal ", "/ "]);
        expect(h1.querySelector("span.max-md\\:text-ink")?.textContent).toBe("/ Ada");
        expect(header.className.split(" ")).toContain("max-md:gap-0.5");
        const buttons = [...header.querySelectorAll<HTMLButtonElement>("button:not([data-worker-strip])")];
        expect(buttons.map((el) => el.getAttribute("aria-label"))).toEqual(["Refresh", "Copy", "Close terminal"]);
        for (const el of buttons) expect(el.className.split(" ")).toEqual(expect.arrayContaining(["max-md:min-h-10", "max-md:min-w-10", "max-md:px-2"]));
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("keeps the exited status without the folder", async () => {
      phoneOnly();
      store.api.mockResolvedValue({ screenText: "$", cwd: "D:\\wink\\scratch", exited: true, exitCode: 2, panes: [{ sessionId: "main", main: true }] });
      const { host, root } = await renderView();
      try {
        expect(host.querySelector("header p")?.textContent).toBe("The terminal closed.");
        expect(host.querySelector("header details")?.textContent).toContain("Exit code 2");
      } finally {
        await act(async () => root.unmount());
      }
    });

    it.each([[false, "Work PC"], [true, "Work PC · The terminal closed."]])("names the PC of an opened helper (closed %s)", async (exited, line) => {
      phoneOnly();
      const [sessionId, label] = ["aaaaaaaa-1", "BUILD | Opus 5.5 | high"];
      store.api.mockResolvedValue({ screenText: "$", cwd: "D:\\wink\\scratch", exited, panes: [{ sessionId: "main", main: true }, { sessionId, label, main: false }] });
      lastViewedPanes.set("bot-1", sessionId);
      const { host, root } = await renderView(true, [{ id: "l1", at: 1, role: "bot", kind: "launch", workerPc: "Work PC", text: `Launched ${label}\nLabel: ${label}\nSession: ${sessionId}` }]);
      try {
        expect(host.querySelector("header h1")?.textContent).toContain("BUILD");
        expect([...host.querySelectorAll("header p")].map((el) => el.textContent)).toEqual([line]);
      } finally {
        await act(async () => root.unmount());
      }
    });
  });

  it("renders styled screen runs with palette colors", async () => {
    store.api.mockResolvedValue({
      screenText: "ok bar\n$",
      screenRuns: [[{ t: "ok", fg: 2, b: 1 }, { t: " " }, { t: "bar", bg: "#010203", u: 1, s: 1 }], [{ t: "$" }]],
      recentText: "done",
    });
    const { host, root } = await renderView();
    const pre = host.querySelector("pre")!;
    expect(pre.textContent).toBe("done\n\nok bar\n$");
    const [ok, , bar] = [...pre.querySelectorAll("span")];
    expect(ok.style.color).toMatch(/#4e9a06|rgb\(78, 154, 6\)/);
    expect(ok.style.fontWeight).toBe("600");
    expect(bar.style.backgroundColor).toMatch(/#010203|rgb\(1, 2, 3\)/);
    expect(bar.style.textDecoration).toBe("underline line-through");
    await act(async () => root.unmount());
  });

  it("renders plain text when the desktop sends no screen runs", async () => {
    store.api.mockResolvedValue({ screenText: "$ ls", recentText: "done" });
    const { host, root } = await renderView();
    expect(host.querySelector("pre")?.textContent).toBe("done\n\n$ ls");
    expect(host.querySelector("pre span")).toBeNull();
    await act(async () => root.unmount());
  });

  it("keeps pty-width rows unwrapped and scrolls sideways", async () => {
    store.api.mockResolvedValue({ screenText: "─".repeat(120), screenRuns: [[{ t: "─".repeat(120) }]] });
    const { host, root } = await renderView();
    const pre = host.querySelector("pre")!;
    expect(pre.className.split(" ")).toEqual(expect.arrayContaining(["whitespace-pre", "overflow-auto"]));
    expect(pre.className).not.toMatch(/pre-wrap|break-words/);
    await act(async () => root.unmount());
  });

  it("copies the full text to the clipboard", async () => {
    store.api.mockResolvedValue({ screenText: "$ ls", recentText: "done" });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { host, root } = await renderView();
    await act(async () => click(button(host, "Copy")));
    expect(writeText).toHaveBeenCalledWith("done\n\n$ ls");
    await act(async () => root.unmount());
  });

  it("shows the no-terminal state and disables copy", async () => {
    store.api.mockResolvedValue({ state: "no-terminal", screenText: "", recentText: "" });
    const { host, root } = await renderView();
    expect(host.textContent).toContain("Workers show up here when Ada starts one.");
    expect(host.querySelector("pre")).toBeNull();
    expect(button(host, "Copy").disabled).toBe(true);
    await act(async () => root.unmount());
  });

  it("asks the host to open the main terminal from the no-terminal state", async () => {
    store.api.mockImplementation(async (path: string) =>
      path.endsWith("/start") ? { screenText: "PS>", sessionId: "s1", generation: 1, panes: [{ sessionId: "s1", main: true }] } : { state: "no-terminal", screenText: "", recentText: "" });
    const { host, root } = await renderView();
    try {
      const open = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("Open terminal") && !item.closest("[data-closing]"))!;
      await act(async () => click(open));
      expect(store.api).toHaveBeenCalledWith("/api/bots/bot-1/terminal/start", { method: "POST" });
      expect(host.querySelector("pre")?.textContent).toBe("PS>");
      expect(composer(host)).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the no-terminal state and shows why when the host cannot open one", async () => {
    store.api.mockImplementation(async (path: string) => {
      if (path.endsWith("/start")) throw new Error("Terminal folder is unavailable");
      return { state: "no-terminal", screenText: "", recentText: "" };
    });
    const { host, root } = await renderView();
    try {
      const open = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("Open terminal") && !item.closest("[data-closing]"))!;
      await act(async () => click(open));
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("Shell unavailable: Terminal folder is unavailable");
      expect(open.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("closes and refreshes on tap", async () => {
    store.api.mockResolvedValue({ screenText: "one" });
    const { host, root, onClose } = await renderView();
    await act(async () => click(button(host, "Refresh")));
    expect(store.api).toHaveBeenCalledTimes(2);
    click(button(host, "Close terminal"));
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
  });

  it("reads nothing while its page is hidden, and again once it shows", async () => {
    vi.useFakeTimers();
    store.api.mockResolvedValue({ screenText: "one" });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const { root } = await renderView();
    try {
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(store.api).toHaveBeenCalledTimes(2);
      visibility.mockReturnValue("hidden");
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(store.api).toHaveBeenCalledTimes(2);
      visibility.mockReturnValue("visible");
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(store.api).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("spins the refresh icon briefly on tap so the button reads as live", async () => {
    vi.useFakeTimers();
    store.api.mockResolvedValue({ screenText: "one" });
    const { host, root } = await renderView();
    await act(async () => click(button(host, "Refresh")));
    expect(button(host, "Refresh").disabled).toBe(true);
    expect(button(host, "Refresh").querySelector("svg")?.getAttribute("class")).toContain("animate-spin");
    await act(async () => vi.advanceTimersByTime(500));
    expect(button(host, "Refresh").disabled).toBe(false);
    expect(button(host, "Refresh").querySelector("svg")?.getAttribute("class")).not.toContain("animate-spin");
    await act(async () => root.unmount());
  });

  it("stops spinning after 5s when the refresh hangs", async () => {
    vi.useFakeTimers();
    store.api.mockResolvedValueOnce({ screenText: "one" }).mockReturnValue(new Promise(() => {}));
    const { host, root } = await renderView();
    try {
      await act(async () => click(button(host, "Refresh")));
      await act(async () => vi.advanceTimersByTime(4_900));
      expect(button(host, "Refresh").disabled).toBe(true);
      await act(async () => vi.advanceTimersByTime(100));
      expect(button(host, "Refresh").disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("scrolls to the bottom on refresh even when the text is unchanged", async () => {
    store.api.mockResolvedValue({ screenText: "one" });
    const { host, root } = await renderView();
    const pre = host.querySelector("pre")!;
    Object.defineProperty(pre, "scrollHeight", { configurable: true, value: 800 });
    pre.scrollTop = 0;
    await act(async () => click(button(host, "Refresh")));
    expect(pre.scrollTop).toBe(800);
    await act(async () => root.unmount());
  });

  it("polls every 1s only while visible", async () => {
    vi.useFakeTimers();
    store.api.mockResolvedValue({ screenText: "one" });
    const { root } = await renderView(false);
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(store.api).not.toHaveBeenCalled();
    await act(async () =>
      root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: () => {} }))),
    );
    expect(store.api).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(store.api).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
  });

  it("lists each worker pane from the header chip instead of a tab strip", async () => {
    store.api.mockResolvedValue({
      screenText: "$ ls",
      cwd: "C:\\main",
      panes: [
        { sessionId: "main", label: null, cwd: "C:\\main", main: true, exited: false },
        { sessionId: "worker", label: null, cwd: "C:\\work\\build", main: false, exited: false },
      ],
    });
    const { host, root } = await renderView();
    try {
      expect(host.querySelector('[role="tablist"], [role="tab"]')).toBeNull();
      expect(host.querySelector("header [data-worker-strip]")).not.toBeNull();
      expect(title(host)).toBe("Terminal / Ada");
      expect((await openList(host)).map(nickOf)).toEqual(["worker"]);
      expect(host.querySelector("[data-worker-list] [data-worker-terminal]")?.textContent).toContain("Open terminal");
      await pickPane(host, "worker");
      expect(title(host)).toBe("Terminal / worker");
      expect(host.querySelector('[role="tablist"], [role="tab"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    ["Claude Opus", "claudeAgent"], ["Codex Sol", "codex"], ["Grok 4.7", "grokAgent"],
    ["Muse 1.3", "museAgent"], ["script", "script"], ["Nova 2", null],
  ])("lists a %s pane row with its worker mark", async (model, provider) => {
    const sessionId = "aaaaaaaa-1111-4222-8333-944455556661";
    const messages: Message[] = [{ id: "launch", at: 1, role: "bot", kind: "launch", text: `Launched Worker | ${model} | high\nLabel: Worker | ${model} | high\nWorking folder: C:\\work\nSession: ${sessionId}` }];
    store.api.mockResolvedValue({ screenText: "$", panes: [{ sessionId: "main", main: true }, { sessionId, label: "Worker", main: false }] });
    const { host, root } = await renderView(true, messages);
    try {
      const [worker, ...rest] = await openList(host);
      if (provider === "script") {
        expect(rest).toHaveLength(0);
        expect(worker).toBeUndefined();
        expect(host.querySelector("[data-worker-list] .lucide-scroll-text")).toBeNull();
        expect(title(host)).not.toContain("Worker");
        return;
      }
      const mark = provider ? createElement(ProviderMark, { driverKind: provider, size: 14 })
        : createElement(Bot, { size: 14, className: "text-ink-secondary", "aria-hidden": true });
      expect(rest).toHaveLength(0);
      const expected = document.createElement("span");
      const markRoot = createRoot(expected);
      await act(async () => markRoot.render(mark));
      const markup = expected.innerHTML;
      await act(async () => markRoot.unmount());
      expect(worker.innerHTML).toContain(markup);
      expect(worker.firstElementChild?.querySelector("svg")).not.toBeNull();
      expect(nickOf(worker)).toBe("Worker");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    ["Codex Sol", createElement(ProviderMark, { driverKind: "codex", size: 14 })],
    ["Claude Opus", createElement(ProviderMark, { driverKind: "claudeAgent", size: 14 })],
    ["script", createElement(ScrollText, { size: 14, className: "text-ink-secondary", "aria-hidden": true })],
  ])("shows the watched %s pane's mark in the title and none on Main", async (model, mark) => {
    store.api.mockResolvedValue({ screenText: "$", panes: [{ sessionId: "main", main: true }, { sessionId: "worker", label: `Worker | ${model} | high`, main: false }] });
    const { host, root } = await renderView();
    try {
      expect(host.querySelector("header h1 svg")).toBeNull();
      if (model === "script") {
        expect(await openList(host)).toEqual([]);
        await act(async () => root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, {
          bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: vi.fn(), paneFocus: { sessionId: "worker" },
        }))));
      } else await pickPane(host, "Worker");
      const h1 = host.querySelector("header h1")!;
      expect(h1.innerHTML).toContain(renderToStaticMarkup(mark));
      expect(h1.querySelector("[aria-hidden]")).not.toBeNull();
      expect(title(host)).toBe("Terminal / Worker");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("starts a pane without a worker run with a plain bot mark", async () => {
    store.api.mockResolvedValue({ screenText: "$", panes: [{ sessionId: "main", main: true }, { sessionId: "worker", main: false }] });
    const { host, root } = await renderView();
    try {
      const [worker] = await openList(host);
      expect(worker.querySelector(".lucide-bot")).not.toBeNull();
      expect(worker.querySelector(".lucide-scroll-text")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("takes the mark from the pane label when its launch is outside the loaded page", async () => {
    store.api.mockResolvedValue({ screenText: "$", panes: [{ sessionId: "main", main: true }, { sessionId: "worker", label: "Worker | Codex Sol | high", main: false }] });
    const { host, root } = await renderView();
    try {
      const [worker] = await openList(host);
      expect(worker.innerHTML).toContain(renderToStaticMarkup(createElement(ProviderMark, { driverKind: "codex", size: 14 })));
      expect(worker.querySelector(".lucide-bot")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("lists no worker rows with only a main pane", async () => {
    store.api.mockResolvedValue({
      screenText: "$ ls",
      panes: [{ sessionId: "main", label: null, main: true, exited: false }],
    });
    const { host, root } = await renderView();
    try {
      expect(await openList(host)).toHaveLength(0);
      expect(host.querySelector("[data-worker-terminal]")).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("switches the fetched URL, screen and title when a worker row is picked", async () => {
    const panes = [
      { sessionId: "main", label: null, main: true, exited: false },
      { sessionId: "worker", label: "build", main: false, exited: false },
    ];
    store.api.mockImplementation(async (path: string) => ({
      screenText: path.includes("sessionId=worker") ? "$ npm run build" : "$ ls",
      panes,
    }));
    const { host, root } = await renderView();
    expect(host.querySelector("pre")?.textContent).toBe("$ ls");
    expect(title(host)).toBe("Terminal / Ada");
    await pickPane(host, "build");
    expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal?sessionId=worker", ...READ);
    expect(host.querySelector("pre")?.textContent).toBe("$ npm run build");
    expect(title(host)).toBe("Terminal / build");
    await act(async () => root.unmount());
  });

  it("ignores a previous pane's response after switching panes", async () => {
    const panes = [
      { sessionId: "main", main: true },
      { sessionId: "worker", main: false },
    ];
    let resolve!: (value: { screenText: string; panes: typeof panes }) => void;
    const pending = new Promise<{ screenText: string; panes: typeof panes }>((done) => { resolve = done; });
    store.api.mockResolvedValueOnce({ screenText: "main", panes }).mockReturnValueOnce(pending)
      .mockResolvedValue({ screenText: "worker", panes });
    const { host, root } = await renderView();
    try {
      await act(async () => click(button(host, "Refresh")));
      await pickPane(host, "worker");
      expect(host.querySelector("pre")?.textContent).toBe("worker");
      await act(async () => resolve({ screenText: "stale main", panes }));
      expect(host.querySelector("pre")?.textContent).toBe("worker");
      expect(title(host)).toBe("Terminal / worker");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("drops the old pane's styled screen while a row tap is fetching", async () => {
    const panes = [
      { sessionId: "main", main: true },
      { sessionId: "worker", main: false },
    ];
    const pending = new Promise<never>(() => {});
    store.api.mockImplementation(async (path: string) =>
      path.includes("sessionId=worker") ? pending : { sessionId: "main", screenText: "old", screenRuns: [[{ t: "old", fg: 2 }]], recentText: "history", panes });
    const { host, root } = await renderView();
    try {
      expect(host.querySelector("pre")?.textContent).toBe("history\n\nold");
      await pickPane(host, "worker");
      expect(host.querySelector("pre")?.textContent).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("ignores a closed pane's late error after selecting another pane", async () => {
    const panes = [
      { sessionId: "main", main: true },
      { sessionId: "one", main: false },
      { sessionId: "two", main: false },
    ];
    let reject!: (error: Error) => void;
    const pending = new Promise<never>((_resolve, fail) => { reject = fail; });
    store.api.mockImplementation(async (path: string) => {
      if (path.includes("sessionId=one")) return pending;
      return { screenText: path.includes("sessionId=two") ? "two" : "main", panes };
    });
    const { host, root } = await renderView();
    try {
      await pickPane(host, "one");
      await pickPane(host, "two");
      expect(host.querySelector("pre")?.textContent).toBe("two");
      await act(async () => reject(new Error("Unknown terminal")));
      expect(host.querySelector("pre")?.textContent).toBe("two");
      expect(title(host)).toBe("Terminal / two");
    } finally {
      await act(async () => root.unmount());
    }
  });

  // A read that never answers, the way a fetch rejects once it is cancelled.
  const hung = (signals: (AbortSignal | undefined)[]) => (_path: string, init?: RequestInit) => {
    signals.push(init?.signal ?? undefined);
    return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  };

  it("sends the next read past a hung one and cancels the hung one once it answers", async () => {
    vi.useFakeTimers();
    const signals: (AbortSignal | undefined)[] = [];
    store.api.mockImplementationOnce(hung(signals)).mockResolvedValue({ screenText: "next read" });
    const { host, root } = await renderView();
    try {
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(signals[0]?.aborted).toBe(false);
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(store.api).toHaveBeenCalledTimes(2);
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal", ...READ);
      expect(host.querySelector("pre")?.textContent).toBe("next read");
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(signals[0]?.aborted).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps at most two reads open on a link that answers nothing, and cancels them on close", async () => {
    vi.useFakeTimers();
    const signals: (AbortSignal | undefined)[] = [];
    store.api.mockImplementation(hung(signals));
    const { root } = await renderView();
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    expect(signals.map((signal) => signal?.aborted)).toEqual([false, false]);
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false, false]);
    await act(async () => root.unmount());
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, true, true]);
  });

  // A response still arriving when the watchdog gives up; cancelling its body makes responseBody() answer {}.
  const arriving = (ms: number, frame: object) => (_path: string, init?: RequestInit) =>
    new Promise((done) => {
      const timer = window.setTimeout(() => done(frame), ms);
      init?.signal?.addEventListener("abort", () => { window.clearTimeout(timer); done({}); });
    });

  it("paints a first read that is still arriving when the watchdog gives up", async () => {
    vi.useFakeTimers();
    store.api.mockImplementation(arriving(7_300, { screenText: "P12 slow", sessionId: "s1", generation: 1 }));
    const { host, root } = await renderView();
    try {
      await act(async () => vi.advanceTimersByTimeAsync(7_300));
      expect(host.querySelector("pre")?.textContent).toBe("P12 slow");
      expect(composer(host)).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the screen while a slow refresh arrives, then shows it", async () => {
    vi.useFakeTimers();
    store.api.mockResolvedValueOnce({ screenText: "P12 first", sessionId: "s1", generation: 1 })
      .mockImplementation(arriving(7_000, { screenText: "P12 second", sessionId: "s1", generation: 1 }));
    const { host, root } = await renderView();
    try {
      expect(host.querySelector("pre")?.textContent).toBe("P12 first");
      // The refresh starts at 1 s and its body lands at 8 s, past the 5 s watchdog.
      for (const step of [1_000, 4_250, 800, 1_450]) {
        await act(async () => vi.advanceTimersByTimeAsync(step));
        expect(host.querySelector("pre")?.textContent).toBe("P12 first");
        expect(composer(host)).not.toBeNull();
      }
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(host.querySelector("pre")?.textContent).toBe("P12 second");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the last frame when a refresh body is cut off", async () => {
    vi.useFakeTimers();
    store.api.mockResolvedValueOnce({ screenText: "P12 first", sessionId: "s1", generation: 1 }).mockResolvedValue({});
    const { host, root } = await renderView();
    try {
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(store.api).toHaveBeenCalledTimes(2);
      expect(host.querySelector("pre")?.textContent).toBe("P12 first");
      expect(composer(host)).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps Refresh taps on a link that answers nothing to two open reads, and cancels them once a read answers", async () => {
    vi.useFakeTimers();
    const signals: (AbortSignal | undefined)[] = [];
    store.api.mockResolvedValueOnce({ screenText: "P12 first", sessionId: "s1", generation: 1 }).mockImplementation(hung(signals));
    const { host, root } = await renderView();
    try {
      const open = () => signals.filter((signal) => !signal?.aborted).length;
      const peak: number[] = [];
      for (let tap = 0; tap < 5; tap++) {
        await act(async () => click(button(host, "Refresh")));
        await act(async () => vi.advanceTimersByTimeAsync(5_100));
        peak.push(open());
      }
      expect(Math.max(...peak)).toBeLessThanOrEqual(2);
      expect(host.querySelector("pre")?.textContent).toBe("P12 first");
      store.api.mockResolvedValue({ screenText: "P12 back", sessionId: "s1", generation: 1 });
      await act(async () => vi.advanceTimersByTimeAsync(6_000));
      expect(host.querySelector("pre")?.textContent).toBe("P12 back");
      expect(open()).toBe(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  // An answer on its way: its headers are in and its body keeps arriving until ms.
  const streaming = (ms: number, frame: object) => (path: string, init?: RequestInit, onResponse?: () => void) => {
    onResponse?.();
    return arriving(ms, frame)(path, init);
  };

  it("paints a read that keeps arriving however long it takes", async () => {
    vi.useFakeTimers();
    store.api.mockImplementation(streaming(14_000, { screenText: "P12 slow", sessionId: "s1", generation: 1 }));
    const { host, root } = await renderView();
    try {
      await act(async () => vi.advanceTimersByTimeAsync(13_900));
      expect(host.querySelector("pre")?.textContent).toBe("");
      await act(async () => vi.advanceTimersByTimeAsync(100));
      expect(host.querySelector("pre")?.textContent).toBe("P12 slow");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("waits for a slow poll before the next read and renders it", async () => {
    vi.useFakeTimers();
    let resolve!: (value: { screenText: string }) => void;
    const pending = new Promise<{ screenText: string }>((done) => { resolve = done; });
    store.api.mockReturnValueOnce(pending).mockReturnValue(new Promise(() => {}));
    const { host, root } = await renderView();
    try {
      await act(async () => vi.advanceTimersByTime(3_000));
      expect(store.api).toHaveBeenCalledTimes(1);
      await act(async () => resolve({ screenText: "slow response" }));
      expect(host.querySelector("pre")?.textContent).toBe("slow response");
      expect(store.api).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(store.api).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(store.api).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("lists an exited pane as an ended row below live ones", async () => {
    store.api.mockResolvedValue({
      screenText: "$ ls",
      panes: [
        { sessionId: "main", label: null, main: true, exited: false },
        { sessionId: "worker", label: "build", main: false, exited: true },
        { sessionId: "live", label: "run", main: false, exited: false },
      ],
    });
    const { host, root } = await renderView(true, [
      { id: "launch", at: 1, role: "bot", kind: "launch", text: "Launched run\nSession: live" },
    ]);
    try {
      const listed = await openList(host);
      expect(listed.map(nickOf)).toEqual(["run", "build"]);
      expect(listed.map(stateOf)).toEqual(["working", "ended"]);
      expect(listed[1].querySelector("[data-worker-state]")?.textContent).toContain("Ended");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens an ended row's last screen and drops the row once the host closes the pane", async () => {
    vi.useFakeTimers();
    const server = {
      panes: [
        { sessionId: "main", main: true, exited: false },
        { sessionId: "done", label: "CAPTION-FIX | Opus 5.5 | max", main: false, exited: true },
      ],
    };
    store.api.mockImplementation(async (path: string) => {
      const id = new URLSearchParams(path.split("?")[1] ?? "").get("sessionId");
      if (id && !server.panes.some((pane) => pane.sessionId === id)) throw new Error("Unknown terminal");
      return id === "done"
        ? { screenText: "last words", sessionId: "done", generation: 1, exited: true, exitCode: 0, panes: server.panes }
        : { screenText: "PS>", sessionId: "main", generation: 1, panes: server.panes };
    });
    const { host, root } = await renderView();
    try {
      const [row] = await openList(host);
      expect(stateOf(row)).toBe("ended");
      await pickPane(host, "CAPTION-FIX");
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal?sessionId=done", ...READ);
      expect(host.querySelector("pre")?.textContent).toBe("last words");
      expect(title(host)).toBe("Terminal / CAPTION-FIX");
      expect(composer(host)).toBeNull();
      server.panes = [server.panes[0]];
      await act(async () => vi.advanceTimersByTime(1_000));
      await act(async () => {});
      expect(await openList(host)).toHaveLength(0);
      expect(title(host)).toBe("Terminal / Ada");
      expect(host.querySelector("pre")?.textContent).toBe("PS>");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("hides a script pane and opens the remaining worker", async () => {
    store.api.mockResolvedValue({
      screenText: "$",
      panes: [{ sessionId: "main", main: true }, { sessionId: "ci-wait", label: "CI-WAIT | script", main: false }, { sessionId: "worker", label: "FINAL-QA | Opus 5.5 | max", main: false }],
    });
    const { host, root } = await renderView();
    try {
      const listed = await openList(host);
      expect(listed.map(nickOf)).toEqual(["FINAL-QA"]);
      expect(listed.find(row => nickOf(row) === "CI-WAIT")).toBeUndefined();
      expect(listed[0].querySelector(".lucide-scroll-text")).toBeNull();
      await pickPane(host, "FINAL-QA");
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal?sessionId=worker", ...READ);
      expect(title(host)).toBe("Terminal / FINAL-QA");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("names a long worker label in a title that truncates instead of wrapping", async () => {
    const nick = "CAPTION-FIX-EP2-P3-AND-THE-REST-OF-A-VERY-LONG-TASK-NAME";
    store.api.mockResolvedValue({ screenText: "$", panes: [{ sessionId: "main", main: true }, { sessionId: "worker", label: `${nick} | Sol | max`, main: false }] });
    const { host, root } = await renderView();
    try {
      await pickPane(host, nick);
      const h1 = host.querySelector("header h1")!;
      expect(h1.textContent).toBe(`Terminal / ${nick}`);
      expect(h1.className.split(" ")).toContain("truncate");
      expect(h1.parentElement?.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("returns to a live Main from the Open terminal row", async () => {
    const panes = [{ sessionId: "main", main: true }, { sessionId: "worker", label: "Worker", main: false }];
    store.api.mockImplementation(async (path: string) => {
      const sessionId = path.includes("sessionId=worker") ? "worker" : "main";
      return { screenText: `$ ${sessionId}`, sessionId, generation: 1, panes };
    });
    const { host, root } = await renderView();
    try {
      await pickPane(host, "Worker");
      expect(host.querySelector("pre")?.textContent).toBe("$ worker");
      await pickMain(host);
      expect(host.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal", ...READ);
      expect(host.querySelector("pre")?.textContent).toBe("$ main");
      expect(title(host)).toBe("Terminal / Ada");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("offers no Close pane button on a remote worker pane", async () => {
    store.api.mockResolvedValue({ screenText: "$", sessionId: "worker", generation: 1, panes: [{ sessionId: "main", main: true }, { sessionId: "worker", label: "Worker", main: false }] });
    const { host, root } = await renderView();
    try {
      await pickPane(host, "Worker");
      expect(title(host)).toBe("Terminal / Worker");
      expect(host.querySelector('[aria-label="Close pane"], [title="Close pane"]')).toBeNull();
      expect([...host.querySelectorAll("header button:not([data-worker-strip])")].filter((el) => !el.closest("[data-closing]")).map((el) => el.getAttribute("aria-label"))).toEqual(["Refresh", "Copy", "Close terminal"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("selects the first pane when the roster has no Main pane", async () => {
    const panes = [
      { sessionId: "one", label: "one", main: false, exited: false },
      { sessionId: "two", label: "two", main: false, exited: false },
    ];
    store.api.mockResolvedValue({ screenText: "$ ls", panes });
    const { host, root } = await renderView();
    expect(title(host)).toBe("Terminal / one");
    expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal?sessionId=one", ...READ);
    await act(async () => root.unmount());
  });

  describe("with workers and no main", () => {
    type Pane = { sessionId: string; main: boolean; label?: string };
    const workers: Pane[] = [{ sessionId: "one", label: "one", main: false }, { sessionId: "two", label: "two", main: false }];
    const openButton = (host: HTMLElement) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("Open terminal") && !item.closest("[data-closing]"))!;

    function mainServer(initial: Pane[] = workers, mainLast = false) {
      const server = { panes: initial };
      store.api.mockImplementation(async (path: string) => {
        if (path.endsWith("/start")) {
          const main = { sessionId: "main", main: true };
          server.panes = mainLast ? [...server.panes, main] : [main, ...server.panes];
          return { screenText: "PS>", sessionId: "main", generation: 1, panes: server.panes };
        }
        const id = new URLSearchParams(path.split("?")[1] ?? "").get("sessionId") ?? server.panes.find((pane) => pane.main)?.sessionId ?? server.panes[0]?.sessionId;
        return { screenText: id === "main" ? "PS>" : `$ ${id}`, sessionId: id, generation: 1, panes: server.panes };
      });
      return server;
    }

    it("opens the only worker while Main is closed and still offers Main", async () => {
      mainServer([workers[0]]);
      const { host, root } = await renderView();
      try {
        expect(title(host)).toBe("Terminal / one");
        expect(host.querySelector("pre")?.textContent).toBe("$ one");
        expect((await openList(host)).map(nickOf)).toEqual(["one"]);
        expect(host.querySelector("[data-worker-terminal]")).not.toBeNull();
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("shows the start screen with no worker screen or composer when Open terminal is picked", async () => {
      mainServer();
      const { host, root } = await renderView();
      try {
        await pickMain(host);
        expect(title(host)).toBe("Terminal / Ada");
        expect(host.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
        expect(host.textContent).toContain("No active terminal");
        expect(host.querySelector("pre")).toBeNull();
        expect(composer(host)).toBeNull();
        expect(button(host, "Copy").disabled).toBe(true);
        expect(openButton(host)).toBeDefined();
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("starts main from the start screen and stays on it", async () => {
      mainServer();
      const { host, root } = await renderView();
      try {
        await pickMain(host);
        await act(async () => click(openButton(host)));
        expect(store.api).toHaveBeenCalledWith("/api/bots/bot-1/terminal/start", { method: "POST" });
        expect(title(host)).toBe("Terminal / Ada");
        expect(host.querySelector("pre")?.textContent).toBe("PS>");
        expect(composer(host)).not.toBeNull();
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("returns to a worker row from Main", async () => {
      mainServer();
      const { host, root } = await renderView();
      try {
        await pickMain(host);
        await pickPane(host, "two");
        expect(host.querySelector("pre")?.textContent).toBe("$ two");
        expect(title(host)).toBe("Terminal / two");
        expect(composer(host)).not.toBeNull();
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("keeps polling for main while Main is open", async () => {
      vi.useFakeTimers();
      const server = mainServer();
      const { host, root } = await renderView();
      try {
        await pickMain(host);
        server.panes = [{ sessionId: "main", main: true }, ...workers];
        await act(async () => vi.advanceTimersByTime(1_000));
        expect(host.querySelector("pre")?.textContent).toBe("PS>");
        expect(title(host)).toBe("Terminal / Ada");
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("opens a live Main when the roster has a worker before it", async () => {
      mainServer([...workers, { sessionId: "main", main: true }]);
      const { host, root } = await renderView();
      try {
        expect(title(host)).toBe("Terminal / Ada");
        expect(host.querySelector("pre")?.textContent).toBe("PS>");
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("selects workers in a main-first roster", async () => {
      mainServer([{ sessionId: "main", main: true }, ...workers]);
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      const view = (paneFocus: { sessionId: string | null } | null) =>
        createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: () => {}, paneFocus }));
      try {
        await act(async () => root.render(view(null)));
        await act(async () => root.render(view({ sessionId: "one" })));
        expect(title(host)).toBe("Terminal / one");
        await act(async () => root.render(view({ sessionId: "two" })));
        expect(title(host)).toBe("Terminal / two");
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("keeps Main open when the host lists it last after a start", async () => {
      mainServer(workers, true);
      const { host, root } = await renderView();
      try {
        await pickMain(host);
        await act(async () => click(openButton(host)));
        expect(title(host)).toBe("Terminal / Ada");
        expect(host.querySelector("pre")?.textContent).toBe("PS>");
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("selects a worker-first live Main on request", async () => {
      mainServer([...workers, { sessionId: "main", main: true }]);
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      const view = (paneFocus: { sessionId: string | null } | null) =>
        createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: () => {}, paneFocus }));
      try {
        await act(async () => root.render(view(null)));
        await pickPane(host, "two");
        expect(host.querySelector("pre")?.textContent).toBe("$ two");
        await act(async () => root.render(view({ sessionId: null })));
        expect(title(host)).toBe("Terminal / Ada");
        expect(host.querySelector("pre")?.textContent).toBe("PS>");
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("selects a closed Main and workers on request", async () => {
      mainServer();
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      const view = (paneFocus: { sessionId: string | null } | null) =>
        createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: () => {}, paneFocus }));
      try {
        await act(async () => root.render(view(null)));
        expect(title(host)).toBe("Terminal / one");
        await act(async () => root.render(view({ sessionId: null })));
        expect(title(host)).toBe("Terminal / Ada");
        expect(host.textContent).toContain("No active terminal");
        await act(async () => root.render(view({ sessionId: "two" })));
        expect(title(host)).toBe("Terminal / two");
        expect(host.querySelector("pre")?.textContent).toBe("$ two");
      } finally {
        await act(async () => root.unmount());
      }
    });
  });

  it("drops the worker rows when the last worker closes while Main is open", async () => {
    vi.useFakeTimers();
    const server = paneServer([{ sessionId: "one", main: false }, { sessionId: "two", main: false }]);
    const { host, root } = await renderView();
    try {
      await pickMain(host);
      server.panes = [];
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(await openList(host)).toHaveLength(0);
      expect(host.textContent).toContain("No active terminal");
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  function paneServer(initial: Array<{ sessionId: string; main: boolean }>) {
    const server = { panes: initial };
    store.api.mockImplementation(async (path: string) => {
      const id = new URLSearchParams(path.split("?")[1] ?? "").get("sessionId");
      if (id && !server.panes.some((pane) => pane.sessionId === id)) throw new Error("Unknown terminal");
      const pane = id ?? server.panes.find((candidate) => candidate.main)?.sessionId;
      return pane ? { screenText: `$ ${pane}`, panes: server.panes } : { state: "no-terminal", panes: server.panes };
    });
    return server;
  }

  it("recovers to the remaining pane when the fallback pane closes", async () => {
    vi.useFakeTimers();
    const server = paneServer([{ sessionId: "one", main: false }, { sessionId: "two", main: false }]);
    const { host, root } = await renderView();
    try {
      expect(host.querySelector("pre")?.textContent).toBe("$ one");
      server.panes = [{ sessionId: "two", main: false }];
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal?sessionId=two", ...READ);
      expect(host.querySelector("pre")?.textContent).toBe("$ two");
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the no-terminal state when the fallback pane was the last one", async () => {
    vi.useFakeTimers();
    const server = paneServer([{ sessionId: "one", main: false }]);
    const { host, root } = await renderView();
    try {
      expect(host.querySelector("pre")?.textContent).toBe("$ one");
      server.panes = [];
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(host.textContent).toContain("No active terminal");
      expect(host.querySelector("pre")).toBeNull();
      expect(host.querySelector('[role="alert"]')).toBeNull();
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal", ...READ);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("switches to a Main pane that appears after the fallback pane closes", async () => {
    vi.useFakeTimers();
    const server = paneServer([{ sessionId: "one", main: false }]);
    const { host, root } = await renderView();
    try {
      server.panes = [];
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(host.textContent).toContain("No active terminal");
      server.panes = [{ sessionId: "main", main: true }];
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal", ...READ);
      expect(host.querySelector("pre")?.textContent).toBe("$ main");
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("falls back to the main pane when the selected pane closes", async () => {
    store.api.mockImplementation(async (path: string) => {
      if (path.includes("sessionId=worker")) throw new Error("Unknown terminal");
      return {
        screenText: "$ ls",
        panes: [
          { sessionId: "main", label: null, main: true, exited: false },
          { sessionId: "worker", label: "build", main: false, exited: false },
        ],
      };
    });
    const { host, root } = await renderView();
    await pickPane(host, "build");
    await act(async () => {});
    expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal", ...READ);
    await act(async () => root.unmount());
  });

  it("keeps a draft typed for a pane that closed, and sends it nowhere until a pane is picked", async () => {
    let closed = false;
    const panes = [{ sessionId: "main", label: null, main: true, exited: false }, { sessionId: "worker", label: "build", main: false, exited: false }];
    store.api.mockImplementation(async (path: string, init?: { body?: string }) => {
      if (path.endsWith("/send")) return { screenText: "$ sent", sessionId: JSON.parse(init!.body!).sessionId, generation: 1, panes };
      if (path.includes("sessionId=worker")) {
        if (closed) throw new Error("Unknown terminal");
        return { screenText: "worker$", sessionId: "worker", generation: 1, panes };
      }
      return { screenText: "main$", sessionId: "main", generation: 1, panes: closed ? panes.slice(0, 1) : panes };
    });
    const { host, root } = await renderView();
    try {
      await pickPane(host, "build");
      await act(async () => typeLine(composer(host)!, "rm -rf build"));
      closed = true;
      await act(async () => click(button(host, "Refresh")));
      await act(async () => {});
      expect(title(host)).toBe("Terminal / Ada");
      expect(composer(host)!.value).toBe("rm -rf build");
      expect(button(host, "Send").disabled).toBe(true);
      await act(async () => { pressEnter(composer(host)!); });
      await act(async () => click(button(host, "Send")));
      expect(sends()).toHaveLength(0);
      await pickMain(host);
      expect(button(host, "Send").disabled).toBe(false);
      await act(async () => click(button(host, "Send")));
      expect(sends().map(([, init]) => JSON.parse(init.body).sessionId)).toEqual(["main"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps each pane's unsent line through a chat switch and never shows it in another pane", async () => {
    const panes = [{ sessionId: "main", label: null, main: true, exited: false }, { sessionId: "worker", label: "build", main: false, exited: false }];
    store.api.mockImplementation(async (path: string) =>
      path.includes("sessionId=worker") ? { screenText: "worker$", sessionId: "worker", generation: 1, panes } : { screenText: "main$", sessionId: "main", generation: 1, panes });
    const first = await renderView();
    await pickPane(first.host, "build");
    await act(async () => typeLine(composer(first.host)!, "git status\nnpm test"));
    await act(async () => first.root.unmount());
    const { host, root } = await renderView();
    try {
      await act(async () => {});
      expect(title(host)).toBe("Terminal / build");
      expect(composer(host)!.value).toBe("git status\nnpm test");
      await pickMain(host);
      expect(composer(host)!.value).toBe("");
      await act(async () => typeLine(composer(host)!, "ls"));
      await pickPane(host, "build");
      expect(composer(host)!.value).toBe("git status\nnpm test");
      await pickMain(host);
      expect(composer(host)!.value).toBe("ls");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps a Main draft on Main after Main restarts under a new id", async () => {
    let main = "main-1";
    const panes = () => [{ sessionId: main, label: null, main: true, exited: false }, { sessionId: "worker", label: "build", main: false, exited: false }];
    store.api.mockImplementation(async (path: string, init?: { body?: string }) => {
      if (path.endsWith("/send")) return { screenText: "$ sent", sessionId: JSON.parse(init!.body!).sessionId, generation: 1, panes: panes() };
      return { screenText: `${main}$`, sessionId: main, generation: 1, panes: panes() };
    });
    const { host, root } = await renderView();
    try {
      await act(async () => {});
      await act(async () => typeLine(composer(host)!, "npm test"));
      main = "main-2";
      await act(async () => click(button(host, "Refresh")));
      await act(async () => {});
      expect(host.querySelector("pre")?.textContent).toBe("main-2$");
      expect(composer(host)!.value).toBe("npm test");
      expect(button(host, "Send").disabled).toBe(false);
      await act(async () => click(button(host, "Send")));
      expect(sends().map(([, init]) => JSON.parse(init.body).sessionId)).toEqual(["main-2"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("reopens the remembered worker and closes to the chat only when it is gone on return", async () => {
    let panes = [{ sessionId: "main", label: null, main: true }, { sessionId: "worker", label: "build", main: false }];
    store.api.mockImplementation(async (path: string) => {
      const id = new URL(path, "http://localhost").searchParams.get("sessionId") ?? "main";
      if (!panes.some((pane) => pane.sessionId === id)) throw new Error("Unknown terminal");
      return { screenText: id, sessionId: id, generation: 1, panes };
    });
    lastViewedPanes.set("bot-1", "worker");
    const first = await renderView();
    expect(store.api).toHaveBeenCalledWith("/api/bots/bot-1/terminal?sessionId=worker", ...READ);
    expect(title(first.host)).toBe("Terminal / build");
    panes = panes.slice(0, 1);
    await act(async () => click(button(first.host, "Refresh")));
    await vi.waitFor(() => expect(title(first.host)).toBe("Terminal / Ada"));
    expect(first.onClose).not.toHaveBeenCalled();
    await act(async () => first.root.unmount());
    lastViewedPanes.set("bot-1", "worker");
    const second = await renderView();
    expect(second.onClose).toHaveBeenCalledOnce();
    expect(lastViewedPanes.get("bot-1")).toBeNull();
    await act(async () => second.root.unmount());
  });

  it("forgets a gone remembered worker even when the close unmounts the view", async () => {
    store.api.mockImplementation(async (path: string) => {
      if (path.includes("sessionId=")) throw new Error("Unknown terminal");
      return { screenText: "main", sessionId: "main", generation: 1, panes: [{ sessionId: "main", label: null, main: true }] };
    });
    lastViewedPanes.set("bot-1", "worker");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const onClose = vi.fn(() => root.unmount());
    await act(async () => root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose }))));
    expect(onClose).toHaveBeenCalledOnce();
    expect(lastViewedPanes.get("bot-1")).toBeNull();
  });

  it("opens a requested worker instead of closing when the remembered one is gone", async () => {
    const panes = [{ sessionId: "main", label: null, main: true }, { sessionId: "other", label: "Other", main: false }];
    store.api.mockImplementation(async (path: string) => {
      const id = new URL(path, "http://localhost").searchParams.get("sessionId") ?? "main";
      if (!panes.some((pane) => pane.sessionId === id)) throw new Error("Unknown terminal");
      return { screenText: id, sessionId: id, generation: 1, panes };
    });
    lastViewedPanes.set("bot-1", "worker");
    const onClose = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose, paneFocus: { sessionId: "other" } }))));
    await vi.waitFor(() => expect(title(host)).toBe("Terminal / Other"));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("sends a line with a trailing newline and replaces the snapshot", async () => {
    store.api.mockImplementation(async (path: string) =>
      path.endsWith("/send") ? { screenText: "$ ls\nREADME.md", sessionId: "s1", generation: 2 } : { screenText: "$", sessionId: "s1", generation: 2 });
    const { host, root } = await renderView();
    try {
      const input = composer(host)!;
      input.focus();
      await act(async () => typeLine(input, "ls"));
      await act(async () => click(button(host, "Send")));
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal/send", {
        method: "POST",
        body: JSON.stringify({ sessionId: "s1", generation: 2, text: "ls\n" }),
      });
      expect(host.querySelector("pre")?.textContent).toBe("$ ls\nREADME.md");
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(input.autofocus).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps Enter and Shift+Enter as newlines on a phone", async () => {
    pointer(true);
    store.api.mockImplementation(typingSnapshot);
    const { host, root } = await renderView();
    try {
      const input = composer(host)!;
      expect(input.enterKeyHint).not.toBe("send");
      await act(async () => typeLine(input, "first"));
      await act(async () => expect(pressEnter(input).defaultPrevented).toBe(false));
      await act(async () => expect(pressEnter(input, true).defaultPrevented).toBe(false));
      expect(sends()).toHaveLength(0);
      expect(input.value).toBe("first");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sends a multi-line draft as one bracketed paste on the Send tap", async () => {
    pointer(true);
    store.api.mockImplementation(typingSnapshot);
    const { host, root } = await renderView();
    try {
      await act(async () => typeLine(composer(host)!, "fix the bug\nthen run tests"));
      await act(async () => click(button(host, "Send")));
      expect(sends()).toHaveLength(1);
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal/send", {
        method: "POST",
        body: JSON.stringify({ sessionId: "s1", generation: 2, text: "fix the bug\nthen run tests", paste: true }),
      });
      expect(composer(host)!.value).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps Enter in the terminal field while a Korean syllable is being composed", async () => {
    pointer(false);
    store.api.mockImplementation(typingSnapshot);
    const { host, root } = await renderView();
    try {
      const input = composer(host)!;
      await act(async () => typeLine(input, "한"));
      const event = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, isComposing: true, bubbles: true, cancelable: true });
      await act(async () => input.dispatchEvent(event));
      expect(sends()).toHaveLength(0);
      expect(event.defaultPrevented).toBe(false);
      expect(input.value).toBe("한");
      await act(async () => { pressEnter(input); });
      expect(sends()).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sends on Enter and keeps Shift+Enter as a newline on desktop", async () => {
    pointer(false);
    store.api.mockImplementation(typingSnapshot);
    const { host, root } = await renderView();
    try {
      const input = composer(host)!;
      await act(async () => typeLine(input, "ls"));
      await act(async () => expect(pressEnter(input, true).defaultPrevented).toBe(false));
      expect(sends()).toHaveLength(0);
      await act(async () => expect(pressEnter(input).defaultPrevented).toBe(true));
      expect(sends()).toHaveLength(1);
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal/send", {
        method: "POST",
        body: JSON.stringify({ sessionId: "s1", generation: 2, text: "ls\n" }),
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("focuses the input when the view opens on a live terminal", async () => {
    pointer(false);
    store.api.mockImplementation(typingSnapshot);
    const { host, root } = await renderView();
    const view = (visible: boolean) =>
      createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible, onClose: () => {} }));
    try {
      expect(document.activeElement).toBe(composer(host));
      composer(host)!.blur();
      await act(async () => root.render(view(false)));
      await act(async () => root.render(view(true)));
      expect(document.activeElement).toBe(composer(host));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("focuses the input after picking a worker row", async () => {
    pointer(false);
    const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId: "worker", label: "Worker", main: false }];
    store.api.mockImplementation(async (path: string) => {
      const sessionId = path.includes("sessionId=worker") ? "worker" : "main";
      return { screenText: `$ ${sessionId}`, sessionId, generation: 1, panes };
    });
    const { host, root } = await renderView();
    try {
      const worker = async () => (await openList(host)).find((el) => nickOf(el) === "Worker")!;
      const row = await worker();
      row.focus();
      await act(async () => click(row));
      expect(host.querySelector("pre")?.textContent).toBe("$ worker");
      expect(document.activeElement).toBe(composer(host));
      const again = await worker();
      again.focus();
      await act(async () => click(again));
      expect(document.activeElement).toBe(composer(host));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each(["Send", "Up arrow"])("focuses the input after tapping %s", async (label) => {
    pointer(false);
    store.api.mockImplementation(typingSnapshot);
    const { host, root } = await renderView();
    try {
      composer(host)!.blur();
      await act(async () => click(button(host, label)));
      expect(sends()).toHaveLength(1);
      expect(document.activeElement).toBe(composer(host));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("focuses the input on a screen click but not on one that selected text", async () => {
    pointer(false);
    store.api.mockResolvedValue({ screenText: "$ ls\nREADME.md", sessionId: "s1", generation: 2 });
    const { host, root } = await renderView();
    try {
      const pre = host.querySelector("pre")!;
      composer(host)!.blur();
      await act(async () => click(pre));
      expect(document.activeElement).toBe(composer(host));
      composer(host)!.blur();
      document.getSelection()!.selectAllChildren(pre);
      await act(async () => click(pre));
      expect(document.activeElement).not.toBe(composer(host));
      expect(document.getSelection()!.toString()).toBe("$ ls\nREADME.md");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("never focuses the input on a coarse pointer", async () => {
    pointer(true);
    store.api.mockImplementation(typingSnapshot);
    const { host, root } = await renderView();
    try {
      expect(document.activeElement).toBe(document.body);
      await act(async () => click(button(host, "Up arrow")));
      await act(async () => click(button(host, "Send")));
      await act(async () => click(host.querySelector("pre")!));
      expect(sends()).toHaveLength(2);
      expect(document.activeElement).toBe(document.body);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("posts the clear key from the Clear line button", async () => {
    store.api.mockImplementation(typingSnapshot);
    const { host, root } = await renderView();
    try {
      expect(button(host, "Clear line").textContent).toBe("Clear line");
      await act(async () => click(button(host, "Clear line")));
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal/send", {
        method: "POST",
        body: JSON.stringify({ sessionId: "s1", generation: 2, key: "clear" }),
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("refreshes without resending on a stale generation", async () => {
    let generation = 2;
    store.api.mockImplementation(async (path: string) => {
      if (!path.endsWith("/send")) return { screenText: `$ gen ${generation}`, sessionId: "s1", generation };
      generation = 3;
      throw new Error("Terminal session is stale; take a fresh snapshot");
    });
    const { host, root } = await renderView();
    try {
      await act(async () => typeLine(composer(host)!, "pwd"));
      await act(async () => composer(host)!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      expect(store.api.mock.calls.filter(([path]) => String(path).endsWith("/send"))).toHaveLength(1);
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal", ...READ);
      expect(host.querySelector("pre")?.textContent).toBe("$ gen 3");
      expect(host.querySelector('[role="status"]')?.textContent).toBe("Not sent: Terminal session is stale; take a fresh snapshot");
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(composer(host)!.value).toBe("pwd");
      expect(button(host, "Send").disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each<["en" | "ko", string, string]>([
    ["en", "Send", "A question opened in the terminal first. Answer it, then send again."],
    ["ko", "보내기", "터미널에 질문이 먼저 떴어요. 답한 뒤 다시 보내 주세요."],
  ])("says in %s that a question opened first, and reads it at once", async (locale, label, words) => {
    localStorage.setItem("omb-locale", locale);
    let asked = false;
    store.api.mockImplementation(async (path: string) => {
      if (!path.endsWith("/send")) return { screenText: asked ? "❯ 1. Yes" : "❯", sessionId: "s1", generation: 2 };
      asked = true;
      throw new ServerError("A question opened in the terminal first");
    });
    const { host, root } = await renderView();
    try {
      const box = host.querySelector<HTMLTextAreaElement>("textarea")!;
      await act(async () => typeLine(box, "check my notes"));
      await act(async () => click(button(host, label)));
      expect(host.querySelector('[role="status"]')?.textContent).toBe(`${translate(locale, "terminal.sendFailed")}: ${words}`);
      expect(host.querySelector("pre")?.textContent).toBe("❯ 1. Yes");
      expect(store.api.mock.calls.map(([path]) => String(path).split("/").at(-1))).toEqual(["terminal", "send", "terminal"]);
      expect(box.value).toBe("check my notes");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([new TypeError("Load failed"), new ConnectionError(), Object.assign(new ConnectionError(), { name: "Error" }), new Error("terminal bridge unreachable"), new ServerError("Enter was pressed, the screen does not show yet that the program took the line")])("warns the line may have run after %s", async (failure) => {
    let ran = false;
    store.api.mockImplementation(async (path: string) => {
      if (!path.endsWith("/send")) return { screenText: ran ? "$ make deploy" : "$", sessionId: "s1", generation: 2 };
      ran = true;
      throw failure;
    });
    const { host, root } = await renderView();
    try {
      await act(async () => typeLine(composer(host)!, "make deploy"));
      await act(async () => click(button(host, "Send")));
      expect(store.api.mock.calls.filter(([path]) => String(path).endsWith("/send"))).toHaveLength(1);
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal", ...READ);
      expect(host.querySelector("pre")?.textContent).toBe("$ make deploy");
      expect(host.querySelector('[role="status"]')?.textContent).toBe("This may already have run. Check the screen before sending it again.");
      expect(composer(host)!.value).toBe("make deploy");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("warns in Korean and wraps the whole warning when the send may have run", async () => {
    localStorage.setItem("omb-locale", "ko");
    store.api.mockImplementation(async (path: string) => {
      if (path.endsWith("/send")) throw new TypeError("Load failed");
      return { screenText: "$", sessionId: "s1", generation: 2 };
    });
    const { host, root } = await renderView();
    try {
      await act(async () => typeLine(host.querySelector<HTMLTextAreaElement>("textarea")!, "make deploy"));
      await act(async () => click(button(host, "보내기")));
      const note = host.querySelector('[role="status"]')!;
      expect(note.textContent).toBe(translate("ko", "terminal.sendMayHaveRun"));
      expect(note.textContent).not.toContain(translate("en", "terminal.sendMayHaveRun"));
      expect(note.classList.contains("truncate")).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the server's reason for a rejected line", async () => {
    store.api.mockImplementation(async (path: string) => {
      if (path.endsWith("/send")) throw new Error("control characters are not allowed");
      return { screenText: "$", sessionId: "s1", generation: 2 };
    });
    const { host, root } = await renderView();
    try {
      await act(async () => typeLine(composer(host)!, "ls"));
      await act(async () => click(button(host, "Send")));
      expect(host.querySelector('[role="status"]')?.textContent).toBe("Not sent: control characters are not allowed");
      expect(store.api.mock.calls.filter(([path]) => !String(path).endsWith("/send"))).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps a line typed while the previous one was in flight", async () => {
    let resolve!: (value: { screenText: string; sessionId: string; generation: number }) => void;
    const pending = new Promise<{ screenText: string; sessionId: string; generation: number }>((done) => { resolve = done; });
    store.api.mockImplementation(async (path: string) => (path.endsWith("/send") ? pending : { screenText: "$", sessionId: "s1", generation: 2 }));
    const { host, root } = await renderView();
    try {
      await act(async () => typeLine(composer(host)!, "ls"));
      await act(async () => click(button(host, "Send")));
      await act(async () => typeLine(composer(host)!, "pwd"));
      await act(async () => resolve({ screenText: "$ ls", sessionId: "s1", generation: 2 }));
      expect(host.querySelector("pre")?.textContent).toBe("$ ls");
      expect(composer(host)!.value).toBe("pwd");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("disables Send while a line is in flight", async () => {
    let resolve!: (value: { screenText: string; sessionId: string; generation: number }) => void;
    const pending = new Promise<{ screenText: string; sessionId: string; generation: number }>((done) => { resolve = done; });
    store.api.mockImplementation(async (path: string) => (path.endsWith("/send") ? pending : { screenText: "$", sessionId: "s1", generation: 2 }));
    const { host, root } = await renderView();
    try {
      await act(async () => click(button(host, "Send")));
      expect(button(host, "Send").disabled).toBe(true);
      await act(async () => click(button(host, "Send")));
      expect(store.api.mock.calls.filter(([path]) => String(path).endsWith("/send"))).toHaveLength(1);
      await act(async () => resolve({ screenText: "$ ", sessionId: "s1", generation: 2 }));
      expect(button(host, "Send").disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("hides the composer with no terminal or an exited pane", async () => {
    store.api.mockResolvedValue({ state: "no-terminal", screenText: "", recentText: "" });
    const first = await renderView();
    expect(composer(first.host)).toBeNull();
    await act(async () => first.root.unmount());
    store.api.mockResolvedValue({ screenText: "bye", sessionId: "s1", generation: 2, exited: true, exitCode: 0 });
    const second = await renderView();
    expect(composer(second.host)).toBeNull();
    await act(async () => second.root.unmount());
  });

  it("disables input and hides the old screen until the selected pane's snapshot arrives", async () => {
    vi.useFakeTimers();
    const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId: "worker", label: "Worker", main: false }];
    const main = { screenText: "main prompt", sessionId: "main", generation: 1, panes };
    store.api.mockImplementation((path: string) => (path.includes("?sessionId=worker") ? new Promise(() => {}) : Promise.resolve(main)));
    const { host, root } = await renderView();
    try {
      await pickPane(host, "Worker");
      await act(async () => vi.advanceTimersByTime(3_000));
      expect(title(host)).toBe("Terminal / Worker");
      expect([...host.querySelectorAll("button")].some((el) => el.textContent === "Enter")).toBe(false);
      expect(host.textContent).not.toContain("main prompt");
      expect(sends()).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("ignores a late snapshot for a pane that is no longer selected (A -> B -> A)", async () => {
    vi.useFakeTimers();
    const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId: "worker", label: "Worker", main: false }];
    const main = { screenText: "main prompt", sessionId: "main", generation: 1, panes };
    let resolveWorker!: (value: unknown) => void;
    store.api.mockImplementation((path: string) =>
      path.includes("?sessionId=worker") ? new Promise((resolve) => (resolveWorker = resolve)) : Promise.resolve(main),
    );
    const { host, root } = await renderView();
    try {
      await pickPane(host, "Worker");
      await pickMain(host);
      await act(async () => resolveWorker({ screenText: "worker prompt", sessionId: "worker", generation: 5, panes }));
      expect(title(host)).toBe("Terminal / Ada");
      expect(host.textContent).not.toContain("worker prompt");
      await act(async () => vi.advanceTimersByTime(1_000));
      const enter = [...host.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent === "Enter")!;
      await act(async () => click(enter));
      expect(JSON.parse(sends()[0][1].body)).toMatchObject({ sessionId: "main", generation: 1, key: "enter" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("joins only the parts that have text", () => {
    expect(snapshotText({ screenText: "a" })).toBe("a");
    expect(snapshotText({ recentText: "b" })).toBe("b");
  });

  it("selects the requested pane and ignores missing panes", async () => {
    const panes = [
      { sessionId: "main", label: "Main", main: true },
      { sessionId: "worker", label: "Worker", main: false },
      { sessionId: "other", label: "Other", main: false },
    ];
    store.api.mockImplementation(async (path: string) => {
      const sessionId = String(path).includes("sessionId=other") ? "other" : String(path).includes("sessionId=worker") ? "worker" : "main";
      return { screenText: sessionId, sessionId, generation: 1, panes };
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const view = (paneFocus: { sessionId: string | null } | null) =>
      createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: () => {}, paneFocus }));
    try {
      await act(async () => root.render(view(null)));
      expect(title(host)).toBe("Terminal / Ada");
      await act(async () => root.render(view({ sessionId: "other" })));
      expect(title(host)).toBe("Terminal / Other");
      await act(async () => root.render(view({ sessionId: null })));
      expect(title(host)).toBe("Terminal / Ada");
      await act(async () => root.render(view({ sessionId: "missing" })));
      expect(title(host)).toBe("Terminal / Ada");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("selects the focused pane when it is listed and stays on main otherwise", async () => {
    const panes = [
      { sessionId: "main", label: "Main", main: true },
      { sessionId: "worker", label: "Worker", main: false },
    ];
    store.api.mockImplementation(async (path: string) => {
      if (String(path).includes("sessionId=missing")) throw new Error("Unknown terminal");
      const sessionId = String(path).includes("sessionId=worker") ? "worker" : "main";
      return { screenText: sessionId, sessionId, generation: 1, panes };
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const view = (paneFocus: { sessionId: string } | null) =>
      createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: () => {}, paneFocus }));
    try {
      await act(async () => root.render(view({ sessionId: "worker" })));
      expect(title(host)).toBe("Terminal / Worker");
      await act(async () => root.render(view({ sessionId: "missing" })));
      await vi.waitFor(() => expect(title(host)).toBe("Terminal / Ada"));
      expect(store.api).toHaveBeenLastCalledWith("/api/bots/bot-1/terminal", ...READ);
      await act(async () => root.render(view({ sessionId: "worker" })));
      expect(title(host)).toBe("Terminal / Worker");
      await act(async () => root.render(view({ sessionId: "main" })));
      expect(title(host)).toBe("Terminal / Ada");
      expect(app.slice(app.indexOf("<RemoteTerminalView"), app.indexOf("<RemoteTerminalView") + 240)).toContain("paneFocus={botPaneFocus}");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("reads a tapped worker first, never Main before it", async () => {
    const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId: "worker", label: "Worker", main: false }];
    store.api.mockImplementation(async (path: string) => {
      const sessionId = String(path).includes("sessionId=worker") ? "worker" : "main";
      return { screenText: `${sessionId} screen`, sessionId, generation: 1, panes };
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const shown: string[] = [];
    const watch = new MutationObserver(() => shown.push(host.querySelector("pre")?.textContent ?? ""));
    watch.observe(host, { subtree: true, childList: true, characterData: true });
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: () => {}, paneFocus: { sessionId: "worker" } }))));
      await vi.waitFor(() => expect(host.querySelector("pre")?.textContent).toBe("worker screen"));
      expect(store.api.mock.calls[0]?.[0]).toBe("/api/bots/bot-1/terminal?sessionId=worker");
      expect(shown).not.toContain("main screen");
    } finally {
      watch.disconnect();
      await act(async () => root.unmount());
    }
  });

  it.each([
    ["reopened past a hung worker", true, false],
    ["reopened past a worker that answered", true, true],
    ["left open on a hung worker", false, false],
  ])("reads only a tapped worker, %s", async (_case, reopen, answers) => {
    const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId: "w12", label: "W12", main: false }, { sessionId: "w13", label: "W13", main: false }];
    const signals: (AbortSignal | undefined)[] = [];
    store.api.mockImplementation((path: string, init?: RequestInit) => {
      const sessionId = new URL(path, "http://localhost").searchParams.get("sessionId");
      if (sessionId === "w12" && !answers) return hung(signals)(path, init);
      return Promise.resolve({ screenText: `${sessionId} screen`, sessionId, generation: 1, panes });
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const view = (visible: boolean, paneFocus: { sessionId: string }) =>
      createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible, onClose: () => {}, paneFocus }));
    const first = { sessionId: "w12" };
    try {
      await act(async () => root.render(view(true, first)));
      if (answers) await vi.waitFor(() => expect(host.querySelector("pre")?.textContent).toBe("w12 screen"));
      if (reopen) await act(async () => root.render(view(false, first)));
      store.api.mockClear();
      await act(async () => root.render(view(true, { sessionId: "w13" })));
      await vi.waitFor(() => expect(host.querySelector("pre")?.textContent).toBe("w13 screen"));
      expect(store.api.mock.calls.map(([path]) => path)).toEqual(["/api/bots/bot-1/terminal?sessionId=w13"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("selects a focused pane once a later roster lists it", async () => {
    let panes = [{ sessionId: "main", label: "Main", main: true }];
    store.api.mockImplementation(async (path: string) => {
      const asked = String(path).includes("sessionId=worker");
      return { screenText: asked ? "worker" : "main", sessionId: asked ? "worker" : "main", generation: panes.length, panes };
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const view = (paneFocus: { sessionId: string } | null) =>
      createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible: true, onClose: () => {}, paneFocus }));
    try {
      await act(async () => root.render(view({ sessionId: "worker" })));
      expect(title(host)).toBe("Terminal / Ada");
      panes = [...panes, { sessionId: "worker", label: "Worker", main: false }];
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')!.click());
      await vi.waitFor(() => expect(title(host)).toBe("Terminal / Worker"), { timeout: 2000 });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("reads a tapped worker the last roster omits, past a hung previous worker", async () => {
    const main = { sessionId: "main", label: "Main", main: true };
    const prior = { sessionId: "w12", label: "W12", main: false };
    const next = { sessionId: "w25", label: "W25", main: false };
    let previousHangs = false;
    store.api.mockImplementation((path: string, init?: RequestInit) => {
      const sessionId = new URL(path, "http://localhost").searchParams.get("sessionId");
      if (sessionId === "w12" && previousHangs) return hung([])(path, init);
      const panes = previousHangs ? [main, prior, next] : [main, prior];
      return Promise.resolve({ screenText: `${sessionId} screen`, sessionId, generation: 1, panes });
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const focus = { sessionId: "w12" };
    const view = (visible: boolean, paneFocus: { sessionId: string }) =>
      createElement(I18nProvider, null, createElement(RemoteTerminalView, { bot: { id: "bot-1", name: "Ada" }, visible, onClose: () => {}, paneFocus }));
    try {
      await act(async () => root.render(view(true, focus)));
      await vi.waitFor(() => expect(host.querySelector("pre")?.textContent).toBe("w12 screen"));
      previousHangs = true;
      await act(async () => root.render(view(false, focus)));
      store.api.mockClear();
      await act(async () => root.render(view(true, { sessionId: "w25" })));
      expect(store.api.mock.calls.map(([path]) => path)).toEqual(["/api/bots/bot-1/terminal?sessionId=w25"]);
      await vi.waitFor(() => expect(host.querySelector("pre")?.textContent).toBe("w25 screen"));
      expect(store.api.mock.calls.map(([path]) => path)).not.toContain("/api/bots/bot-1/terminal?sessionId=w12");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("offers the terminal row without the preload and picks the remote view there", () => {
    expect(app).toContain("onOpenTerminal={openMainTerminal}");
    expect(app).not.toContain("onOpenTerminal={window.ogb?.terminal ? openMainTerminal : undefined}");
    expect(app).toMatch(/window\.ogb\?\.terminal \? \(\s*<TerminalWorkspace[\s\S]*?\) : \(\s*<RemoteTerminalView/);
  });

  it.each(["follow up", "follow up\nthen test"])("notifies a successful typed worker follow-up %j", async (line) => {
    const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId: "worker", label: "Worker", main: false }];
    store.api.mockImplementation(async (path: string) => {
      if (path.endsWith("/resume")) return { resumed: true };
      const worker = path.includes("sessionId=worker") || path.endsWith("/send");
      return { screenText: "$", sessionId: worker ? "worker" : "main", generation: 1, panes };
    });
    const { host, root } = await renderView();
    try {
      await pickPane(host, "Worker");
      await act(async () => typeLine(composer(host)!, line));
      await act(async () => click(button(host, "Send")));
      const notifications = store.api.mock.calls.filter(([path]) => path.endsWith("/resume"));
      expect(notifications).toEqual([["/api/bots/bot-1/terminal/resume", {
        method: "POST", body: resumeBody("worker"),
      }]]);
      expect(sends()).toHaveLength(1);
      expect(composer(host)!.value).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("does not notify worker key buttons or typed input in the main terminal", async () => {
    const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId: "worker", label: "Worker", main: false }];
    let sessionId = "main";
    store.api.mockImplementation(async (path: string) => {
      if (!path.endsWith("/send")) sessionId = path.includes("sessionId=worker") ? "worker" : "main";
      return { screenText: "$", sessionId, generation: 1, panes };
    });
    const { host, root } = await renderView();
    try {
      await act(async () => typeLine(composer(host)!, "main command"));
      await act(async () => click(button(host, "Send")));
      await pickPane(host, "Worker");
      const keys = [...host.querySelectorAll('[role="group"] button')];
      expect(keys).toHaveLength(5);
      for (const key of keys) await act(async () => click(key));
      expect(store.api.mock.calls.filter(([path]) => path.endsWith("/resume"))).toEqual([]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("binds the phone notification to the worker row before terminal send settles", async () => {
    const sessionId = "0f3c9a1e-full";
    const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId, label: "Worker", main: false }];
    const messages: Message[] = [
      { id: "launch", at: 1, role: "bot", kind: "launch", text: `Launched WORKER\nLabel: WORKER\nSession: ${sessionId}` },
      { id: "settled", at: 2, role: "bot", kind: "note", text: "[pane 0f3c9a1e] [WORKER] from Ada (bot-1): DONE WORKER branch=x sha=y dirty=no" },
    ];
    let finish!: (snapshot: { sessionId: string; generation: number; panes: typeof panes }) => void;
    store.api.mockImplementation(async (path: string) => {
      if (path.endsWith("/send")) return new Promise((resolve) => { finish = resolve; });
      if (path.endsWith("/resume")) return { resumed: true };
      return { screenText: "$", sessionId: path.includes(`sessionId=${sessionId}`) ? sessionId : "main", generation: 1, panes };
    });
    const { host, root, onClose } = await renderView(true, messages);
    try {
      await pickPane(host, "WORKER");
      await act(async () => typeLine(composer(host)!, "follow up"));
      await act(async () => click(button(host, "Send")));
      expect(store.api.mock.calls.filter(([path]) => path.endsWith("/resume"))).toEqual([]);
      const updated = [...messages, { ...messages[1], id: "reported-again", at: 3 }];
      await act(async () => root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, {
        bot: { id: "bot-1", name: "Ada", messages: updated }, visible: true, onClose,
      }))));
      await act(async () => { finish({ sessionId, generation: 1, panes }); });
      expect(store.api.mock.calls.filter(([path]) => path.endsWith("/resume"))).toEqual([["/api/bots/bot-1/terminal/resume", {
        method: "POST", body: resumeBody(sessionId, "settled"),
      }]]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("binds the phone notification to the active branch when a fork holds a later note", async () => {
    const sessionId = "0f3c9a1e-full";
    const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId, label: "Worker", main: false }];
    const messages: Message[] = [
      { id: "launch", at: 1, role: "bot", kind: "launch", parentId: null, text: `Launched WORKER\nLabel: WORKER\nSession: ${sessionId}` },
      { id: "settled", at: 2, role: "bot", kind: "note", parentId: "launch", text: "[pane 0f3c9a1e] [WORKER] from Ada (bot-1): DONE WORKER branch=x sha=y dirty=no" },
      { id: "inactive-later", at: 3, role: "bot", kind: "note", parentId: "launch", text: "[pane 0f3c9a1e] [WORKER] from Ada (bot-1): DONE WORKER branch=x sha=z dirty=no" },
    ];
    store.api.mockImplementation(async (path: string) => {
      if (path.endsWith("/resume")) return { resumed: true };
      const worker = path.includes(`sessionId=${sessionId}`) || path.endsWith("/send");
      return { screenText: "$", sessionId: worker ? sessionId : "main", generation: 1, panes };
    });
    const onClose = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, {
          bot: { id: "bot-1", name: "Ada", messages, activeLeafId: "settled" }, visible: true, onClose,
        }))),
      );
      await pickPane(host, "WORKER");
      await act(async () => typeLine(composer(host)!, "follow up"));
      await act(async () => click(button(host, "Send")));
      expect(store.api.mock.calls.filter(([path]) => path.endsWith("/resume"))).toEqual([["/api/bots/bot-1/terminal/resume", {
        method: "POST", body: resumeBody(sessionId, "settled"),
      }]]);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

it("returns to chat without opening Main when a tapped worker disappears", async () => {
  const panes = [{ sessionId: "main", main: true }, { sessionId: "worker", main: false }];
  store.api.mockImplementation(async (path: string) => {
    if (path.includes("sessionId=worker")) throw new Error("Unknown terminal");
    return { sessionId: "main", screenText: "main", generation: 1, panes };
  });
  const onClose = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = async (visible: boolean, paneFocus?: { sessionId: string; workerOnly: boolean }) =>
    act(async () => root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, {
      bot: { id: "fern", name: "Fern", messages: [] }, visible, onClose, paneFocus,
    }))));
  try {
    await render(true);
    await render(false);
    store.api.mockClear();
    await render(true, { sessionId: "worker", workerOnly: true });
    await vi.waitFor(() => expect(onClose.mock.calls.length || store.api.mock.calls.length > 1).toBeTruthy());
    expect.soft(store.api.mock.calls.map(([path]) => path)).toEqual(["/api/bots/fern/terminal?sessionId=worker"]);
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

async function tapWorker(read: (path: string, worker: boolean) => unknown) {
  store.api.mockImplementation(async (path: string) => read(path, path.includes("sessionId=worker")));
  const onClose = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(RemoteTerminalView, {
    bot: { id: "bot-1", name: "Ada", messages: [] }, visible: true, onClose, paneFocus: { sessionId: "worker", workerOnly: true },
  }))));
  return { host, root, onClose };
}

it.each<[string, () => unknown]>([
  ["the network drops a read", () => { throw new ConnectionError(); }],
  ["the PC is too busy for a read", () => { throw new ServerError("terminal bridge unreachable"); }],
  ["an answer is cut off", () => ({})],
])("keeps a tapped worker open when %s, and shows it on the next one", async (_name, fail) => {
  const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId: "worker", label: "Fern", main: false }];
  let reads = 0;
  const { host, root, onClose } = await tapWorker((_path, worker) => (worker && reads++ === 0 ? fail() : { screenText: worker ? "fern at work" : "main", sessionId: worker ? "worker" : "main", generation: 1, panes }));
  try {
    await vi.waitFor(() => expect(onClose.mock.calls.length > 0 || host.textContent?.includes("fern at work")).toBe(true), { timeout: 5_000 });
    expect(onClose).not.toHaveBeenCalled();
    expect(title(host)).toContain("Fern");
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows an ended worker picked in the list after its tap failed", async () => {
  const panes = [{ sessionId: "main", label: "Main", main: true }, { sessionId: "worker", label: "Fern", main: false, exited: true }];
  let reads = 0;
  const { host, root, onClose } = await tapWorker((_path, worker) => {
    if (worker && reads++ === 0) throw new ConnectionError();
    return { screenText: worker ? "fern is done" : "main", sessionId: worker ? "worker" : "main", generation: 1, exited: worker, panes };
  });
  try {
    await pickMain(host);
    await pickPane(host, "Fern");
    expect(onClose).not.toHaveBeenCalled();
    expect(host.textContent).toContain("fern is done");
  } finally {
    await act(async () => root.unmount());
  }
});
