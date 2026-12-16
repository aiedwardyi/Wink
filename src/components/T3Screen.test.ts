// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { pickedMention } from "../../shared/chat-mentions";
import { BotChat } from "@/App";
import { SKIN_CHANGE_EVENT } from "@/lib/skins";
import { rainbowBoxMode, saveRainbowBox } from "@/lib/rainbow-box";
import * as scenes from "@/scenes/scene-host";
import { dropUpload, queueUpload } from "@/lib/big-upload";
import { discardReplyDraft, failedComposerSends, forgetFailedComposerSend, replyDraft, setDraftAttachments, storedDraft } from "@/lib/drafts";
import { addFolderFile } from "@/lib/folder-row-drop";
import { catalogs } from "@/lib/i18n-catalog";
import { IMPORT_OFFER } from "@/lib/import-links";
import { confirmUnconfirmedSend, unconfirmedSends } from "@/lib/unsent";
import * as localFiles from "@/lib/waiting-pictures";
import { keepPageFiles, stayInThread, themeScreen } from "@/lib/t3-screen";
import { shownCards } from "./ChatCards";
import { sceneColumn } from "@/scenes/scene-host";
import { StoreProvider, useStore, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { watchThread, type ThreadPicker } from "../../lab/t3/chat/shell-thread";
import T3Screen from "./T3Screen";
import { HelperChat } from "./HelperChat";
import { WorkerPage } from "./WorkerRows";
import { closeShow } from "@/lib/show-pane";
import { usageBoardFixture } from "@/lib/usage-board.fixture";
import { chatWorkers } from "@/lib/t3-workers";
import { shownWorkers } from "@/lib/worker-runs";

vi.hoisted(() => { document.documentElement.dataset.winkChat = "new"; });
afterAll(() => { delete document.documentElement.dataset.winkChat; });

const bot: Bot = {
  id: "one", threadId: "wink", name: "Notebook", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "codex", model: "first" }, messages: [],
};

afterEach(() => vi.unstubAllGlobals());

it("opens helper chat from a subagent, a message link and the Workers list and returns to that list", async () => {
  const messages: Message[] = [{ id: "h", at: 1, role: "bot", kind: "launch", helper: {
    title: "Designer", driver: "codex", model: null, state: "working", childThreadId: "thread:task%3Aid",
    prompt: null, progress: null, result: null,
  } }];
  const chat = await renderScreen(screenResponse, { ...bot, messages });
  const pane = document.createElement("div");
  const root = createRoot(pane);
  try {
    const doc = await loadPage(chat.frame()!);
    doc.body.insertAdjacentHTML("beforeend", '<div data-subagent-group><div data-v2-item-type="subagent"><span class="truncate">Designer</span></div></div><a data-markdown-copy href="/lab/thread%3Atask%253Aid">Designer</a>');
    await act(async () => root.render(createElement(WorkerPage, {
      threadId: bot.threadId, botId: bot.id, maximized: false, onClose: vi.fn(),
      source: { name: "Notebook", runs: shownWorkers(chatWorkers(messages), null) },
    })));
    for (const get of [
      () => doc.querySelector<HTMLElement>("[data-v2-item-type]"),
      () => doc.querySelector<HTMLElement>("a"),
      () => pane.querySelector<HTMLElement>("li button"),
    ]) {
      await act(async () => get()!.click());
      expect(pane.querySelector("iframe")?.getAttribute("src")).toBe("/api/t3/screen/one/thread%3Atask%253Aid/");
      const child = await loadPage(pane.querySelector("iframe")!, "thread:task%3Aid");
      child.body.insertAdjacentHTML("beforeend", '<div data-chat-thread-status-line><button>Un-settle</button></div><div data-thread-now-line><span data-slot="inline-button">Stop</span></div>');
      for (const control of child.querySelectorAll("textarea, [data-chat-thread-status-line], [data-slot]")) {
        expect(child.defaultView!.getComputedStyle(control).display).toBe("none");
      }
      await act(async () => pane.querySelector<HTMLElement>(".verify-watch-bar button")!.click());
      expect(pane.querySelector("[data-worker-list]")).toBeTruthy();
    }
    const launch = doc.querySelector<HTMLElement>("[data-v2-item-type]")!;
    launch.querySelector(".truncate")!.textContent = "Layout Review";
    await chat.render({ ...bot, messages: [{ ...messages[0], helper: { ...messages[0].helper!, title: "/root/layout_review" } }] });
    await act(async () => launch.click());
    expect(pane.querySelector("iframe")?.getAttribute("src")).toBe("/api/t3/screen/one/thread%3Atask%253Aid/");
    await act(async () => pane.querySelector<HTMLElement>(".verify-watch-bar button")!.click());
    launch.querySelector(".truncate")!.textContent = "Designer";
    await chat.render({ ...bot, messages });
    messages[0].helper!.state = "done";
    await act(async () => root.render(createElement(WorkerPage, {
      threadId: bot.threadId, botId: bot.id, maximized: false, onClose: vi.fn(),
      source: { name: "Notebook", runs: shownWorkers(chatWorkers([], messages), null) },
    })));
    expect(pane.querySelector("li button")).toBeNull();
    await act(async () => doc.querySelector<HTMLElement>("[data-v2-item-type]")!.click());
    expect(pane.querySelector("iframe")).toBeTruthy();
    await act(async () => pane.querySelector<HTMLElement>(".verify-watch-bar button")!.click());

    // Only one turn is expanded. An older helper used the same name.
    const earlier = { ...messages[0], id: "old", helper: { ...messages[0].helper!, childThreadId: "thread:old" } };
    doc.querySelector<HTMLElement>("[data-subagent-group]")!.dataset.timelineRowId = "turn-item:task%3Aid";
    await chat.render({ ...bot, messages: [earlier, ...messages] });
    await act(async () => doc.querySelector<HTMLElement>("[data-v2-item-type]")!.click());
    expect(pane.querySelector("iframe")?.getAttribute("src")).toBe("/api/t3/screen/one/thread%3Atask%253Aid/");
  } finally {
    await act(async () => { root.unmount(); closeShow(); });
    await chat.unmount();
  }
});

// The saved readings are from November. Their windows still have to be open.
function limits() {
  const board = structuredClone(usageBoardFixture);
  for (const { windows } of board.engines.flatMap(engine => engine.accounts)) for (const window of windows) window.resetsAt = Date.now() + 3_600_000;
  return board;
}

const screenFor = (id: string) => () => Response.json({ url: "/api/t3/screen/" + id + "/native/", threadId: "native" });
const screenResponse = screenFor("one");

async function renderScreen(fetchScreen: (path: string) => Response | Promise<Response> = screenResponse, first = bot, instances: InstanceInfo[] = [], peers: Bot[] = []) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", undefined);
  const patch = vi.fn();
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path.startsWith("/api/t3/screen?")) return fetchScreen(path);
    if (path.startsWith("/api/t3/screen/one/native/mention-files?")) {
      return Response.json(path.endsWith(encodeURIComponent("봄")) ? ["notes/봄.txt"] : []);
    }
    if (path === "/api/about-you/local") return Response.json(init?.method === "POST"
      ? { groups: [{ source: "Claude Code", facts: ["Prefers blue"] }], seen: ["one"] }
      : { sources: ["Claude Code"], notes: 1 });
    if (path.startsWith("/api/about-you?")) return Response.json({ sources: [], declined: false });
    if (path === "/api/about-you" && init?.method === "POST") return Response.json({ added: 2, source: "ChatGPT" });
    if (path.startsWith("/api/instances")) return Response.json({ instances });
    if (path.startsWith("/api/usage/board")) return Response.json(limits());
    if (path === "/api/bots/one" && init?.method === "PATCH") {
      const change = JSON.parse(String(init.body));
      patch(change);
      return Response.json({ bot: { ...first, ...change } });
    }
    return Response.json({});
  });
  let connect!: (value: boolean) => Promise<void>;
  let steps!: (showToolCalls: boolean) => Promise<void>;
  let flush!: () => Promise<void>;
  let replacePeers!: (next: Bot[]) => Promise<void>;
  let replaceAccounts!: (next: InstanceInfo[]) => Promise<void>;
  function Chat({ current, hidden }: { current: Bot; hidden: boolean }) {
    const { dispatch, flushBotPatches } = useStore();
    connect = value => act(async () => { dispatch({ type: "connected", value }); });
    steps = showToolCalls => act(async () => { dispatch({ type: "configStatus", config: { features: { showToolCalls } } as never }); });
    flush = () => flushBotPatches(current.id);
    replaceAccounts = next => act(async () => { dispatch({ type: "instances", instances: next }); });
    replacePeers = next => act(async () => {
      dispatch({ type: "hydrate", bots: [first, ...next], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    });
    useLayoutEffect(() => {
      dispatch({ type: "hydrate", bots: [first, ...peers], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
      dispatch({ type: "instances", instances });
    }, [dispatch]);
    return createElement(T3Screen, { bot: current, hidden });
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (current: Bot, hidden = false) => act(async () => root.render(createElement(StoreProvider, null, createElement(Chat, { current, hidden }))));
  await render(first);
  return { host, render, patch, connect, replacePeers, replaceAccounts, flush, steps, frame: () => host.querySelector("iframe"), unmount: () => act(async () => root.unmount()) };
}

// Give the frame a real document with the parts Wink looks for.
async function loadPage(frame: HTMLIFrameElement, thread = "native", stamped = true, ready = true, parent = document.body) {
  const page = parent.appendChild(document.createElement("iframe"));
  onTestFinished(() => page.remove());
  const doc = page.contentDocument!;
  Object.defineProperty(doc, "location", { value: new URL("/lab/" + encodeURIComponent(thread), location.href) });
  Object.defineProperty(doc.defaultView!, "frameElement", { value: page });
  Object.defineProperty(frame, "contentDocument", { value: doc, configurable: true });
  if (stamped) doc.documentElement.dataset.winkScreen = frame.getAttribute("src")!;
  doc.body.innerHTML = ready ? '<div id="root"><textarea data-testid="composer-editor"></textarea></div>' : '<div id="root"></div>';
  const fonts = Object.getOwnPropertyDescriptor(document, "fonts");
  Object.defineProperty(document, "fonts", { configurable: true, value: Object.assign(new Set(), { removeEventListener: vi.fn() }) });
  try {
    await act(async () => { frame.dispatchEvent(new Event("load")); });
    return doc;
  } finally {
    if (fonts) Object.defineProperty(document, "fonts", fonts);
    else Reflect.deleteProperty(document, "fonts");
  }
}

const emptyTimeline = '<div data-workspace-area="conversation"><div data-slot="empty"><div data-slot="empty-title">No messages yet</div></div></div><div class="chat-composer-lane"><textarea data-testid="composer-editor"></textarea></div>';
const timeline = async (doc: Document, html: string) => {
  await act(async () => { doc.getElementById("root")!.innerHTML = html; });
};

const composer = '<div data-chat-composer-main-surface><textarea data-testid="composer-editor"></textarea></div>';

it.each(["astra", "astra-dark", "glass-waves", "night-rain"])("keeps the %s backdrop from loading through the first message", async skin => {
  const original = document.documentElement.dataset.skin;
  document.documentElement.dataset.skin = skin;
  const chat = await renderScreen();
  try {
    const art = () => chat.host.querySelector(`main > [data-skin="${skin}"] > [data-mini-thread]`);
    const first = art();
    expect(first).toBeTruthy();
    expect(first?.classList.contains("before:opacity-[.68]")).toBe(skin === "astra-dark");
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, emptyTimeline);
    expect(chat.host.querySelector("[data-chat-start]")).toBeTruthy();
    expect(doc.documentElement.hasAttribute("data-chat-backdrop")).toBe(true);
    expect(art()).toBe(first);
    await timeline(doc, '<div data-message-role="user">Hello</div>' + composer);
    expect(chat.host.querySelector("[data-chat-start]")).toBeNull();
    expect(art()).toBe(first);
  } finally {
    await chat.unmount();
    if (original) document.documentElement.dataset.skin = original;
    else delete document.documentElement.dataset.skin;
  }
});

function meteredChat() {
  const claude: InstanceInfo = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true },
    models: { default: "claude-opus-5-5", options: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }] }, capabilities: { rateLimits: true } };
  return renderScreen(screenResponse, { ...bot, modelSelection: { instanceId: "claude", model: "claude-opus-5-5" } }, [claude]);
}

it("keeps the last visible answer above usage as the phone timeline scrolls", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {},
  }));
  vi.stubGlobal("visualViewport", Object.assign(new EventTarget(), { height: 320, width: 392, offsetTop: 0 }));
  const chat = await meteredChat();
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, '<div class="messages-timeline-scroll"><div data-message-role="assistant" data-message-id="a">답변</div></div>' +
      '<form data-chat-composer-form>' + composer + "</form>");
    const list = doc.querySelector(".messages-timeline-scroll")!;
    const meter = doc.querySelector<HTMLElement>("[data-usage-meter]")!;
    vi.spyOn(doc.defaultView!.frameElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 64, 392, 256));
    vi.spyOn(meter, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 156, 360, 24));
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 392, 256));
    let top = 56;
    vi.spyOn(list.firstElementChild!, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 360, 48));
    await act(async () => meter.click());
    const sheet = document.querySelector<HTMLElement>("[data-usage-quick]")!;
    expect(sheet.style.maxHeight).toBe("51px");
    top = 16;
    await act(async () => { list.dispatchEvent(new Event("scroll")); });
    expect(sheet.style.maxHeight).toBe("86px");
  } finally { await chat.unmount(); }
});

it("keeps the plan windows on the message box, with their quick view and its presses", async () => {
  const previous = document.documentElement.dataset.skin;
  document.documentElement.dataset.skin = "precision";
  const chat = await meteredChat();
  const box = '<div data-chat-canvas><div class="messages-timeline-scroll"></div></div><div data-chat-composer-overlay><form data-chat-composer-form>' + composer + "</form></div>";
  try {
    const doc = await loadPage(chat.frame()!);
    const line = () => doc.querySelector<HTMLElement>("[data-chat-composer-form] > [data-wink-usage]:first-child [data-usage-meter]")!;
    await timeline(doc, box);
    const first = line();
    expect([...first.querySelectorAll("[data-window]")].map(row => row.getAttribute("data-window"))).toEqual(["session", "week"]);
    expect([...first.querySelectorAll("[data-left]")].map(row => row.textContent)).toEqual(["34%", "59%"]);
    await timeline(doc, box);
    expect(line()).toBe(first);

    const frame = doc.defaultView!.frameElement!;
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(320, 72, 700, 600));
    vi.spyOn(first, "getBoundingClientRect").mockReturnValue(new DOMRect(60, 500, 560, 18));
    const press = (el: Element) => act(async () => {
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    const open = () => first.getAttribute("aria-expanded");
    await press(first);
    expect(open()).toBe("true");
    const view = document.querySelector<HTMLElement>("[data-usage-quick]")!;
    expect(view.style.left).toBe("376px");
    expect(view.style.bottom).toBe(window.innerHeight - 572 + 6 + "px");
    await press(first);
    expect(open()).toBe("false");
    await press(first);
    await press(doc.querySelector(".messages-timeline-scroll")!);
    expect(open()).toBe("false");
    await press(first);
    await act(async () => { first.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(open()).toBe("false");

    await act(async () => {
      document.documentElement.dataset.skin = "terminal";
      window.dispatchEvent(new Event(SKIN_CHANGE_EVENT));
    });
    expect(line()).toBeNull();
    expect(chat.host.querySelector("[data-term-status] [data-term-ticker]")?.textContent).toContain("34%");
  } finally {
    await chat.unmount();
    if (previous) document.documentElement.dataset.skin = previous;
    else delete document.documentElement.dataset.skin;
  }
});

it("starts the scene burst at the framed composer on send and settles on reply", async () => {
  const emit = vi.fn();
  const start = vi.spyOn(scenes, "startScene").mockReturnValue({ emit, running: () => false, stop: vi.fn() });
  const original = document.documentElement.dataset.skin;
  document.documentElement.dataset.skin = "night-rain";
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, composer);
    await act(async () => vi.dynamicImportSettled());
    emit.mockClear();
    const messages: Message[] = [{ id: "sent", kind: "text", role: "user", text: "hello", at: 1 }];
    await chat.render({ ...bot, messages, busy: true });
    expect(emit).toHaveBeenCalledWith({ name: "send", at: doc.querySelector("[data-chat-composer-main-surface]") });
    expect(emit).toHaveBeenCalledWith({ name: "busy" });
    await chat.render({ ...bot, messages, busy: false });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ name: "reply" }));
    expect(emit.mock.calls.filter(([event]) => event.name === "send")).toHaveLength(1);
  } finally {
    await chat.unmount();
    start.mockRestore();
    if (original) document.documentElement.dataset.skin = original;
    else delete document.documentElement.dataset.skin;
  }
});

it("keeps one chosen outline on the framed composer when its surface changes", async () => {
  const original = rainbowBoxMode();
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, composer);
    await act(async () => saveRainbowBox("rainbow"));
    const ring = () => doc.querySelector("[data-chat-composer-main-surface][data-orbit-composer-frame][data-rainbow] > [data-orbit-rainbow]");
    expect(ring()?.getAttribute("data-orbit-rainbow")).toBe("");
    await timeline(doc, composer);
    await act(async () => saveRainbowBox("theme"));
    expect(ring()?.getAttribute("data-orbit-rainbow")).toBe("theme");
    expect(doc.querySelectorAll("[data-orbit-rainbow]")).toHaveLength(1);
    await act(async () => saveRainbowBox("off"));
    expect(doc.querySelector("[data-rainbow], [data-orbit-rainbow]")).toBeNull();
  } finally {
    await chat.unmount();
    saveRainbowBox(original);
  }
});

it("updates framed corners on both pages without replacing either document", async () => {
  const root = document.documentElement;
  const original = root.dataset.shape;
  const first = await renderScreen();
  const second = await renderScreen();
  try {
    const pages = [await loadPage(first.frame()!), await loadPage(second.frame()!)];
    for (const shape of ["boxy", "soft"]) {
      await act(async () => { root.dataset.shape = shape; });
      expect(pages.map(doc => doc.documentElement.dataset.shape)).toEqual([shape, shape]);
    }
  } finally {
    await first.unmount();
    await second.unmount();
    if (original) root.dataset.shape = original;
    else delete root.dataset.shape;
  }
});

it("pauses the framed outline with the window and resumes it on return", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, composer);
    await act(async () => { document.documentElement.dataset.orbitIdle = "blur"; });
    expect(doc.documentElement.dataset.orbitIdle).toBe("blur");
    await act(async () => { delete document.documentElement.dataset.orbitIdle; });
    expect(doc.documentElement.dataset.orbitIdle).toBeUndefined();
  } finally {
    delete document.documentElement.dataset.orbitIdle;
    await chat.unmount();
  }
});

async function importField(host: HTMLElement) {
  const heading = host.querySelector<HTMLButtonElement>("[data-import-card] button[aria-expanded]")!;
  if (heading.getAttribute("aria-expanded") === "false") await act(async () => heading.click());
  return host.querySelector<HTMLTextAreaElement>("[data-import-card] textarea")!;
}

async function typeImport(box: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("keeps typed and pasted drafts separate across bot switches and a chat reload", async () => {
  const open = async (id: string) => {
    const chat = await renderScreen(screenFor(id), { ...bot, id, threadId: "thread-" + id });
    await timeline(await loadPage(chat.frame()!), emptyTimeline);
    return chat;
  };
  const text = "  My notes\n지난 봄  ";
  const paste = "다른 봇의 메모";
  const first = await open("type");
  try {
    await typeImport(await importField(first.host), text);
    await act(async () => first.host.querySelectorAll<HTMLElement>("[data-import-card] [role=radio]")[1].click());
  } finally { await first.unmount(); }
  const other = await open("clipboard");
  try {
    const box = await importField(other.host);
    expect(box.value).toBe("");
    const read = vi.spyOn(navigator.clipboard, "readText").mockResolvedValue(paste);
    onTestFinished(() => { read.mockRestore(); });
    const button = [...other.host.querySelectorAll("button")].find(el => el.textContent === "Paste")!;
    await act(async () => button.click());
    expect(box.value).toBe(paste);
  } finally { await other.unmount(); }
  const back = await open("type");
  try {
    expect((await importField(back.host)).value).toBe(text);
    expect(back.host.querySelector('[data-import-card] [aria-checked=true]')?.textContent).toBe("Only this bot");
    await timeline(await loadPage(back.frame()!), emptyTimeline);
    expect((await importField(back.host)).value).toBe(text);
  } finally { await back.unmount(); }
  const again = await open("clipboard");
  try {
    expect((await importField(again.host)).value).toBe(paste);
  } finally { await again.unmount(); }
});

it("shows saved local notes beside an unfinished import even if memory is now populated", async () => {
  const chat = await renderScreen(screenFor("local"), { ...bot, id: "local" });
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, emptyTimeline);
    const box = await importField(chat.host);
    const local = chat.host.querySelector("[data-local-notes]")!;
    await act(async () => local.querySelector("button")!.click());
    await typeImport(box, "한 줄 더\nStill writing");
    await act(async () => [...local.querySelectorAll("button")].find(el => el.textContent === "Add to Memory")!.click());
    expect(chat.host.querySelector("[data-import-saved]")?.textContent).toContain("Claude Code");
    expect(chat.host.querySelector("[data-import-card] textarea") === box).toBe(true);
    expect(box.value).toBe("한 줄 더\nStill writing");
    const original = fetch;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => path.startsWith("/api/about-you?")
      ? Response.json({ sources: [{ source: "Claude Code" }] }) : original(path, init));
    await timeline(await loadPage(chat.frame()!), emptyTimeline);
    expect((await importField(chat.host)).value).toBe(box.value);
    await act(async () => [...chat.host.querySelectorAll("button")].find(el => el.textContent === "Add to memory")!.click());
    expect(chat.host.querySelector("[data-import-saved]")?.textContent).toContain("2 facts");
    await timeline(await loadPage(chat.frame()!), emptyTimeline);
    expect(chat.host.querySelector("[data-import-card]")).toBeNull();
  } finally { await chat.unmount(); }
});

it("reviews local notes before importing from the same row", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, emptyTimeline);
    await act(async () => chat.host.querySelector<HTMLButtonElement>("[data-import-card] button[aria-expanded]")?.click());
    const local = chat.host.querySelector("[data-local-notes]");
    expect(local?.textContent).toContain("Claude Code");
    await act(async () => local!.querySelector("button")!.click());
    expect(local!.querySelector("li")?.textContent).toBe("Prefers blue");
    await act(async () => [...local!.querySelectorAll("button")].find(el => el.textContent === "Add to Memory")!.click());
    expect(chat.host.querySelector("[data-import-saved]")?.textContent).toContain("Claude Code");
  } finally { await chat.unmount(); }
});

it("waits for a confirmed empty timeline, ignores a retired quiz and dismisses into the renameable intro", async () => {
  const quiz: Message = { id: "quiz", role: "bot", kind: "options", at: 1, card: { title: "Old quiz", subtitle: "", options: ["Work"] } };
  const chat = await renderScreen(screenResponse, { ...bot, description: "Plans trips", messages: [quiz] });
  try {
    const doc = await loadPage(chat.frame()!);
    expect(chat.host.querySelector("[data-import-card]")).toBeNull();
    await timeline(doc, emptyTimeline);
    expect(chat.host.querySelector("[data-import-card]")?.textContent).toContain("Bring your memory");
    expect(chat.host.textContent).not.toContain("Old quiz");
    expect(readFileSync("src/components/T3Screen.css", "utf8")).toContain('[data-slot="empty-title"]');
    await act(async () => chat.host.querySelector<HTMLButtonElement>("[data-import-card] button[aria-label]")!.click());
    const intro = chat.host.querySelector<HTMLElement>("[data-chat-start]")!;
    expect(intro.textContent).toContain("Plans trips");
    await act(async () => intro.querySelector<HTMLElement>('[role="button"]')!.click());
    expect(intro.querySelector("input")?.value).toBe(bot.name);
  } finally { await chat.unmount(); }
});

it("imports a paste from the start screen and removes the screen at the first native message", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, emptyTimeline);
    const card = chat.host.querySelector("[data-import-card]");
    expect(card).toBeTruthy();
    await act(async () => card!.querySelector<HTMLButtonElement>("[aria-expanded]")!.click());
    const box = card!.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "- Loves hiking\n- Uses a bike\nSource: ChatGPT");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...card!.querySelectorAll("button")].find(el => el.textContent === "Add to memory")!.click());
    expect(chat.host.querySelector("[data-import-saved]")?.textContent).toContain("2 facts");
    await timeline(doc, '<div data-message-role="user">Hello</div>' + emptyTimeline);
    expect(chat.host.querySelector("[data-chat-start]")).toBeNull();
    await timeline(doc, emptyTimeline);
    expect(chat.host.querySelector("[data-chat-start]")).toBeNull();
  } finally { await chat.unmount(); }
});

it("keeps saved chats clear of the start screen during loading and displays a fresh bot note", async () => {
  const message: Message = { id: "hello", role: "user", kind: "text", text: "Hello", at: 1 };
  const chat = await renderScreen(screenResponse, { ...bot, messages: [message] });
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, emptyTimeline);
    expect(chat.host.querySelector("[data-chat-start]")).toBeNull();
    await chat.render({ ...bot, messages: [{ ...message, role: "bot", kind: "note", text: "Morning brief", takenHome: true }] });
    expect(chat.host.textContent).toContain("Morning brief");
    expect(chat.host.querySelector("[data-import-card]")).toBeNull();
  } finally { await chat.unmount(); }
});

it("leaves an already open menu accessible as the empty timeline arrives", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, emptyTimeline + '<div role="menu"></div>');
    expect(chat.host.querySelector<HTMLElement>("[data-chat-start]")?.hidden).toBe(true);
    await act(async () => doc.querySelector("[role=menu]")!.remove());
    expect(chat.host.querySelector<HTMLElement>("[data-chat-start]")?.hidden).toBe(false);
  } finally { await chat.unmount(); }
});

it("clears the empty chat on switching to a saved thread, even while the new page loads", async () => {
  const load = vi.fn(() => Response.json({ url: "/api/t3/screen/two/native/", threadId: "native" }));
  const chat = await renderScreen(load.mockImplementationOnce(screenResponse));
  try {
    await timeline(await loadPage(chat.frame()!), emptyTimeline);
    expect(chat.host.querySelector("[data-chat-start]")).toBeTruthy();
    await chat.render({ ...bot, id: "two", threadId: "saved", messages: [
      { id: "earlier", at: 1, role: "user", kind: "text", text: "Earlier message" },
    ] });
    expect(chat.host.querySelector("[data-chat-start]")).toBeNull();
    const frame = chat.host.querySelector<HTMLIFrameElement>('[data-t3-screen="two"]')!;
    await timeline(await loadPage(frame), emptyTimeline);
    expect(chat.host.querySelector("[data-chat-start]")).toBeNull();
  } finally { await chat.unmount(); }
});


it("gives the chat preview one Back step and closes it when the chat is hidden", async () => {
  const chat = await renderScreen();
  const layers: WindowEventMap["orbit:back-layer"]["detail"][] = [];
  const record = (event: WindowEventMap["orbit:back-layer"]) => layers.push(event.detail);
  window.addEventListener("orbit:back-layer", record);
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, '<div data-message-role="user"></div>' + composer);
    await act(async () => { doc.body.insertAdjacentHTML("beforeend", '<div role="dialog" data-open><button></button></div>'); });
    expect(layers).toHaveLength(0);
    const open = async (media: string) => {
      const portal = doc.createElement("div");
      portal.innerHTML = `<div role="dialog" data-open class="[--media-width:92vw]">
        <h2></h2><button></button><div><${media}></${media}></div></div>`;
      portal.querySelector("button")!.onclick = () => portal.remove();
      await act(async () => { doc.body.append(portal); });
      expect(layers.at(-1)?.close).toBeTypeOf("function");
      return portal;
    };
    const picture = await open("img");
    await act(async () => layers.at(-1)!.close!());
    expect(picture.isConnected).toBe(false);
    expect(layers[1]).toEqual({ key: layers[0].key });
    const clip = await open("video");
    await act(async () => clip.querySelector("button")!.click());
    expect(layers[3]).toEqual({ key: layers[2].key });
    const last = await open("img");
    await chat.render(bot, true);
    expect(last.isConnected).toBe(false);
    await chat.render(bot);
    expect(layers).toHaveLength(6);
    expect(layers[5]).toEqual({ key: layers[4].key });
  } finally {
    window.removeEventListener("orbit:back-layer", record);
    await chat.unmount();
  }
});

it("ignores closed mobile menus, but clears the frame for an open menu", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, emptyTimeline);
    await act(async () => { doc.body.insertAdjacentHTML("beforeend", '<div role="dialog" hidden></div>'); });
    const start = chat.host.querySelector<HTMLElement>("[data-chat-start]")!;
    expect(start.hidden).toBe(false);
    await act(async () => { doc.body.insertAdjacentHTML("beforeend", '<div role="menu" data-open></div>'); });
    expect(start.hidden).toBe(true);
    await act(async () => doc.querySelector("[role=menu]")!.remove());
    expect(start.hidden).toBe(false);
  } finally { await chat.unmount(); }
});

it("keeps the saved limit and its reset time in its own row across the next message", async () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone === "UTC" ? "Asia/Seoul" : "UTC";
  const messages: Message[] = [
    { id: "first", at: 1, role: "user", kind: "text", text: "Hello" },
    { id: "limit", parentId: "first", at: Date.UTC(2025, 0, 15), role: "bot", kind: "activity",
      tool: { ok: false, name: `error: You've hit your session limit · resets 3am (${zone})`, usageLimit: { resetsAt: null } } },
  ];
  const chat = await renderScreen(screenResponse, { ...bot, messages });
  try {
    const doc = await loadPage(chat.frame()!);
    // The editor can mount before there are any measured messages.
    expect(chat.frame()!.classList.contains("invisible")).toBe(true);
    expect(chat.host.querySelector("[data-usage-wait]")).toBeTruthy();
    const row = '<div data-timeline-row-kind="message" data-timeline-row-id="saved-limit"><div data-message-role="assistant" data-message-id="saved-limit"></div></div>';
    doc.winkRows = new Map([["saved-limit", { card: messages[1] }]]);
    await timeline(doc, row + composer);
    expect(chat.frame()!.classList.contains("invisible")).toBe(false);
    expect(doc.querySelectorAll("[data-wink-card]")).toHaveLength(1);
    expect(chat.host.querySelector("[data-chat-cards]")).toBeNull();
    const details = () => doc.querySelector("[data-wink-card] [data-engine-details-body]")?.textContent;
    expect(details()).toContain("session limit");
    expect(details()).toContain("Jan");
    await chat.render({ ...bot, messages: [...messages, { id: "next", parentId: "limit", at: 3, role: "user", kind: "text", text: "Again" }] });
    expect(details()).toContain("Jan");
    await timeline(doc, composer);
    expect(details()).toBeUndefined();
    await timeline(doc, row + composer);
    expect(details()).toContain("Jan");
  } finally { await chat.unmount(); }
});

it("shows the Agentic Mode pause line with its date instead of inviting a new import", async () => {
  const line = "Agentic Mode paused: two tries made no progress";
  const chat = await renderScreen(screenResponse, { ...bot, messages: [
    { id: "pause", role: "bot", kind: "activity", at: 1, tool: { ok: false, name: "error: " + line } },
  ] });
  try {
    await timeline(await loadPage(chat.frame()!), emptyTimeline);
    expect(chat.host.textContent).toContain(line);
    expect(chat.host.querySelector("[data-day-separator]")).toBeTruthy();
    expect(chat.host.querySelector("[data-import-card]")).toBeNull();
  } finally { await chat.unmount(); }
});

it("keeps the verified first reply's import links separate from the empty chat", async () => {
  const text = IMPORT_OFFER.en.join("\n") + "\n\n```text\n" + catalogs.en["aboutYou.prompt"] + "\n```";
  const messages: Message[] = [
    { id: "first", parentId: null, at: 1, role: "user", kind: "text", text: "Hi" },
    { id: "offer", parentId: "first", at: 2, role: "bot", kind: "text", text, importOffer: true },
  ];
  const chat = await renderScreen(screenResponse, { ...bot, messages });
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, '<div data-message-role="assistant" data-message-id="saved-offer">Offer</div>' + composer);
    expect(chat.host.querySelector("[data-chat-cards]")).toBeNull();
    expect(doc.querySelector("[data-wink-card]")?.textContent).toContain("ChatGPT");
    expect(chat.host.querySelector("[data-chat-start]")).toBeNull();
    await chat.render({ ...bot, messages: [messages[0], { ...messages[1], text: "Other" }] });
    expect(doc.querySelector("[data-wink-card]")).toBeNull();
    expect(chat.host.querySelector("[data-chat-cards]")).toBeNull();
  } finally { await chat.unmount(); }
});

it("reports page errors once through the outer window and stops on unmount", async () => {
  const captureErrorReport = vi.fn();
  vi.stubGlobal("ogb", { captureErrorReport });
  const chat = await renderScreen();
  const page = (await loadPage(chat.frame()!)).defaultView!;
  const fail = () => page.dispatchEvent(new page.ErrorEvent("error", { error: new page.Error("sample") }));
  fail();
  await chat.unmount();
  fail();
  expect(captureErrorReport).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ name: "Error", message: "sample" }));
});

it("puts the turn rail over only the active long transcript and leaves its reading position alone", async () => {
  const other = () => Response.json({ url: "/api/t3/screen/two/other/", threadId: "other" });
  const chat = await renderScreen(vi.fn(other).mockImplementationOnce(screenResponse));
  try {
    const doc = await loadPage(chat.frame()!);
    const list = doc.createElement("div");
    list.className = "messages-timeline-scroll";
    Object.defineProperties(list, {
      clientHeight: { value: 400 }, scrollHeight: { value: 1200 },
      offsetWidth: { value: 360 }, clientWidth: { value: 352 },
    });
    list.scrollTop = 175;
    await act(async () => { doc.body.append(list); });
    const strip = () => chat.host.querySelector<HTMLElement>("[data-turn-rail-strip]");
    expect(strip()).toBeNull();
    expect(list.hasAttribute("data-rail-bar")).toBe(false);
    await chat.render({ ...bot, hasMore: true });
    expect(strip()).toBeTruthy();
    expect(list.hasAttribute("data-rail-bar")).toBe(true);
    expect(strip()!.closest("[hidden]")).toBeNull();
    expect(doc.querySelector("[data-turn-rail-strip]")).toBeNull();
    await chat.render({ ...bot, hasMore: true }, true);
    expect(strip()).toBeNull();
    expect(list.hasAttribute("data-rail-bar")).toBe(true);
    await chat.render({ ...bot, hasMore: true });
    expect(strip()).toBeTruthy();
    expect(list.scrollTop).toBe(175);
    await chat.render({ ...bot, id: "two", threadId: "other" });
    expect(chat.host.querySelectorAll("iframe")).toHaveLength(2);
    await loadPage(chat.host.querySelector<HTMLIFrameElement>('[data-t3-screen="two"]')!, "other");
    expect(strip()).toBeNull();
    expect(list.hasAttribute("data-rail-bar")).toBe(false);
    await chat.render({ ...bot, hasMore: true });
    expect(strip()).toBeTruthy();
    expect(list.scrollTop).toBe(175);
    const replacement = doc.createElement("div");
    replacement.className = list.className;
    Object.defineProperties(replacement, { clientHeight: { value: 400 }, scrollHeight: { value: 1201 } });
    await act(async () => { list.replaceWith(replacement); });
    await chat.render(bot);
    expect(strip()).toBeTruthy();
    expect(list.hasAttribute("data-rail-bar")).toBe(false);
    expect(replacement.hasAttribute("data-rail-bar")).toBe(true);
    expect(strip()!.closest("[hidden]")).toBeNull();
  } finally { await chat.unmount(); }
});

it("offers other connected engines and profiles even after the page loads, and saves a pick on the bot", async () => {
  const engine = (instanceId: string, driverKind: string, model: string): InstanceInfo => ({
    instanceId, driverKind, displayName: instanceId, snapshot: { state: "available", authenticated: true },
    models: { default: model, options: [{ id: model, label: model }] }, capabilities: {},
  });
  const instances = [engine("codex", "codex", "first"), engine("work", "codex", "gpt-6.2-sol"), engine("claude", "claudeAgent", "claude-opus-5-5")];
  const chat = await renderScreen(screenResponse, bot, instances);
  try {
    const frame = chat.frame()!;
    await loadPage(frame);
    expect(chat.frame()).toBe(frame);
    await act(async () => chat.host.querySelector<HTMLElement>("header [data-model-label]")!.click());
    const pick = () => document.querySelector<HTMLButtonElement>('[data-model-row="claude"]')!;
    expect(document.querySelector('[data-model-row="work"]')).toBeTruthy();
    expect(pick()).toBeTruthy();
    await act(async () => pick().click());
    await act(async () => pick().click());
    expect(chat.patch).toHaveBeenCalledWith({ modelSelection: expect.objectContaining({ instanceId: "claude", model: "claude-opus-5-5" }) });
  } finally { await chat.unmount(); }
});

it("types just the live answer and shows it all when switched to Paragraphs", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    const highlights = new Map<string, { range: Range }>();
    const view = doc.defaultView!;
    Object.defineProperty(view, "CSS", { value: { ...view.CSS, highlights } });
    Object.defineProperty(view, "Highlight", { value: class { constructor(readonly range: Range) {} } });
    const style = (value: string) => act(async () => {
      localStorage.setItem("omb-reply-style", value);
      window.dispatchEvent(new Event("storage"));
    });
    await style("paragraphs");
    await style("live");
    const reply = (id: string) => `<div data-message-role="assistant" data-message-id="${id}"><div data-assistant-citation-source>One <b>${"word ".repeat(100)}</b></div></div>`;
    await timeline(doc, reply("old") + '<div data-timeline-row-kind="working"></div>' + composer);
    expect(highlights.size).toBe(0);
    doc.getElementById("root")!.insertAdjacentHTML("beforeend", reply("new"));
    await vi.waitFor(() => {
      const tail = highlights.get("wink-typing")?.range;
      expect(tail?.startContainer.parentElement?.closest("[data-message-id]")?.getAttribute("data-message-id")).toBe("new");
    });
    await act(async () => { await vi.waitFor(() => expect(highlights.size).toBe(0), { timeout: 2000 }); });
    const body = doc.querySelector('[data-message-id="new"] [data-assistant-citation-source]')!;
    // Wrapping existing paragraphs must leave the whole last word visible.
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
    try {
      body.insertBefore(doc.createTextNode("\n\n"), body.lastChild);
      body.append("last ".repeat(20));
      await Promise.resolve();
      expect.soft(highlights.get("wink-typing")?.range.toString()).toBe("last ".repeat(20));
      // A reconnect can replace the element without changing the message.
      body.replaceWith(body.cloneNode(true));
      await Promise.resolve();
      expect(highlights.get("wink-typing")?.range.toString()).toBe("last ".repeat(20));
    } finally { clock.mockRestore(); }
    await style("paragraphs");
    expect(highlights.size).toBe(0);
  } finally {
    localStorage.removeItem("omb-reply-style");
    await chat.unmount();
  }
});

it("uses the same reaction art for native and saved messages as rows are recycled", async () => {
  const id = createHash("sha256").update(JSON.stringify(["native", "typed"])).digest("hex");
  const user: Message = { id, role: "user", at: 1, kind: "text", text: "Good news", reactions: [{ by: bot.id, emoji: "👍" }] };
  const saved: Message = { ...user, id: "older", reactions: [{ by: bot.id, emoji: "🎉" }] };
  const chat = await renderScreen(screenResponse, { ...bot, messages: [user, saved] });
  try {
    const doc = await loadPage(chat.frame()!);
    const row = (key: string) => `<div data-message-role="user" data-message-id="${key}"><div><div data-user-message-bubble>Good news</div></div></div>`;
    const list = doc.body.appendChild(doc.createElement("section"));
    const art = () => [...list.querySelectorAll<HTMLElement>("[data-wink-reactions] img")].map(el => el.dataset.emoji);
    list.innerHTML = row("typed") + row("saved-older");
    await vi.waitFor(() => expect(art()).toEqual(["👍", "🎉"]));
    expect(list.querySelector("[data-user-message-bubble] img")).toBeNull();
    list.innerHTML = row("saved-older") + row("typed");
    await vi.waitFor(() => expect(art()).toEqual(["🎉", "👍"]));
    await chat.render({ ...bot, messages: [{ ...user, reactions: undefined }, saved] });
    await vi.waitFor(() => expect(art()).toEqual(["🎉"]));
    await chat.render({ ...bot, messages: [{ ...user, reactions: undefined }] });
    expect(list.querySelector("[data-wink-reactions]")).toBeNull();
  } finally { await chat.unmount(); }
});

it("recognizes a file restored after reconnect without hiding a namesake in another folder", async () => {
  const chat = await renderScreen(screenResponse, { ...bot, cwd: "C:\\Menus\\" });
  const main = document.body.appendChild(document.createElement("main"));
  try {
    const doc = await loadPage(chat.frame()!, "native", true, true, main);
    const insertContentAt = vi.fn(() => true);
    const selection = { from: 7, $from: { parent: { textBetween: () => "Review" } } };
    const mentions = ["C:/Menus/notes.txt", "Archive/notes.txt"].map(path => ({ type: { name: "composer-mention" }, attrs: { path } }));
    const content = { descendants: mentions.forEach.bind(mentions) };
    Object.assign(doc.querySelector("textarea")!, { editor: { state: { selection, doc: content }, commands: { insertContentAt } } });
    const add = (path: string) => addFolderFile(bot.id, { path, entry: { name: "notes.txt", dir: false, modified: 1 } });
    expect(add("notes.txt")).toBe(true);
    expect(add("Archive/notes.txt")).toBe(true);
    expect(insertContentAt).not.toHaveBeenCalled();
    expect(add("Summer/notes.txt")).toBe(true);
    expect(insertContentAt).toHaveBeenCalledWith({ from: 7, to: 7 }, [
      { type: "text", text: " " },
      { type: "composer-mention", attrs: { path: "Summer/notes.txt", source: "[notes.txt](./Summer/notes.txt)" } },
      { type: "text", text: " " },
    ]);
    insertContentAt.mockReturnValueOnce(false);
    expect(add("Winter/notes.txt")).toBe(false);
  } finally {
    await chat.unmount();
    main.remove();
  }
});

it("gives the matching bot row its own face above files and excludes hidden and other sections", async () => {
  const peer = { ...bot, id: "two", name: "봄 날", threadId: "other" };
  const chat = await renderScreen(screenResponse, bot, [], [
    peer, { ...peer, id: "three", hidden: true }, { ...peer, id: "four", section: "Elsewhere" },
    { ...peer, id: "five", name: "Other" },
    { ...peer, id: "six", name: "봄비", mascotStyle: "squircle" },
  ]);
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, '<textarea data-testid="composer-editor"></textarea>');
    const insertContentAt = vi.fn();
    const box = doc.querySelector("textarea")!;
    Object.assign(box, { editor: { state: { selection: { from: 3, $from: { parent: { textBetween: () => "@봄" } } } }, commands: { insertContentAt } } });
    await timelineMenu(doc);
    await vi.waitFor(() => expect(doc.querySelector('[data-composer-item-id] img[alt="봄 날 avatar"]')).toBeTruthy());
    expect(Array.from(doc.querySelectorAll("[data-composer-item-id]"), row => row.lastElementChild?.textContent)).toEqual(["봄 날", "봄비", "notes/봄.txt"]);
    const eyes = doc.querySelector("[data-bot-face] .mascot-idle")!;
    doc.head.appendChild(doc.createElement("style")).textContent = readFileSync("src/components/ScreenComposer.css", "utf8");
    expect(doc.defaultView!.getComputedStyle(eyes).position).toBe("absolute");
    doc.querySelector<HTMLElement>("[data-bot-face]")!.click();
    expect(insertContentAt).toHaveBeenCalledWith({ from: 1, to: 3 }, [
      { type: "composer-mention", attrs: { source: "[\u2063@봄 날](./%E2%81%A3bot/two/%E2%81%A3@%EB%B4%84%20%EB%82%A0)", path: "\u2063@봄 날" } }, { type: "text", text: " " },
    ]);
  } finally { await chat.unmount(); }
});

it("carries the chosen ID in the chip source when the two faces share a name", async () => {
  const peers = ["first", "second"].map(id => ({ ...bot, id, name: "봄", threadId: id }));
  const chat = await renderScreen(screenResponse, bot, [], peers);
  try {
    const doc = await loadPage(chat.frame()!);
    const insertContentAt = vi.fn();
    Object.assign(doc.querySelector("textarea")!, { editor: {
      state: { selection: { from: 3, $from: { parent: { textBetween: () => "@봄" } } } }, commands: { insertContentAt },
    } });
    await timelineMenu(doc);
    doc.querySelectorAll<HTMLElement>("[data-bot-face]")[1]!.click();
    expect(insertContentAt.mock.calls[0]![1][0].attrs).toEqual({
      path: "\u2063@봄", source: "[\u2063@봄](./%E2%81%A3bot/second/%E2%81%A3@%EB%B4%84)",
    });
  } finally { await chat.unmount(); }
});

async function timelineMenu(doc: Document) {
  await act(async () => { doc.body.appendChild(doc.createElement("div")).dataset.composerCommandDrawer = "true"; });
}

it("links the editor to the visible mention selection and restores the page on dismissal", async () => {
  const peers = ["봄이", "봄날"].map(name => ({ ...bot, name, id: name, threadId: name }));
  const chat = await renderScreen(screenResponse, bot, [], peers);
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, `<form><div role="status" aria-atomic="true" class="sr-only">No matches</div>
      <textarea data-testid="composer-editor" aria-controls="projects" aria-activedescendant="project"></textarea></form>`);
    const box = doc.querySelector("textarea")!;
    const status = doc.querySelector('[role="status"]')!;
    Object.assign(box, { editor: { state: { selection: { from: 3, $from: { parent: { textBetween: () => "@봄" } } } } } });
    await timelineMenu(doc);
    const drawer = doc.querySelector("[data-composer-command-drawer]")!;
    const list = doc.querySelector("[data-wink-mentions]")!;
    const linked = (attribute: string) => doc.getElementById(box.getAttribute(attribute)!);
    expect(linked("aria-controls")).toBe(list);
    expect(status.getAttribute("aria-hidden")).toBe("true");
    expect(linked("aria-activedescendant")).toBe(list.children[0]);
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(linked("aria-activedescendant")).toBe(list.children[1]);
    expect(linked("aria-activedescendant")?.getAttribute("aria-selected")).toBe("true");
    await act(async () => { box.setAttribute("aria-activedescendant", "next-project"); });
    expect(linked("aria-activedescendant")).toBe(list.children[1]);
    await act(async () => drawer.remove());
    expect(box.getAttribute("aria-controls")).toBe("projects");
    expect(box.getAttribute("aria-activedescendant")).toBe("next-project");
    expect(status.hasAttribute("aria-hidden")).toBe(false);
  } finally { await chat.unmount(); }
});

it("dismisses a filtered project before letting the editor handle its original key", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    const box = doc.querySelector("textarea")!;
    Object.assign(box, { editor: { state: { selection: { from: 10, $from: { parent: { textBetween: () => "@marigold" } } } } } });
    doc.head.appendChild(doc.createElement("style")).textContent = readFileSync("src/components/ScreenComposer.css", "utf8");
    await timelineMenu(doc);
    const drawer = doc.querySelector("[data-composer-command-drawer]")!;
    const option = drawer.appendChild(doc.createElement("button"));
    option.dataset.composerItemId = "project:e:p";
    option.setAttribute("aria-selected", "true");
    expect(doc.defaultView!.getComputedStyle(option).display).toBe("none");
    let active = true;
    const handled: string[] = [];
    box.addEventListener("keydown", event => {
      if (event.key === "Escape") { active = false; event.preventDefault(); }
      else if (active) { handled.push("project"); event.preventDefault(); }
      else handled.push(event.key);
    });
    for (const key of ["Enter", "Tab", "ArrowDown", "ArrowUp"]) {
      active = true;
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      box.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(handled.at(-1)).toBe(key);
    }
  } finally { await chat.unmount(); }
});

it.each([
  ["Enter", "@봄", 2], ["Tab", "@봄", 2], ["Enter", "@", 2], ["Tab", "@", 2], ["Enter", "@", 0],
] as const)("picks the last remaining bot with %s for %s when option %i disappears", async (key, query, index) => {
  const peers = ["봄날", "봄비", "봄꽃"].map(name => ({ ...bot, name, id: name, threadId: name }));
  const chat = await renderScreen(screenResponse, bot, [], peers);
  try {
    const doc = await loadPage(chat.frame()!);
    const box = doc.querySelector("textarea")!;
    const pick = vi.fn();
    Object.assign(box, { editor: { state: { selection: { from: 1 + query.length, $from: { parent: { textBetween: () => query } } } }, commands: { insertContentAt: pick } } });
    await timelineMenu(doc);
    const press = (key: string) => act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    const selected = () => doc.querySelector('[data-wink-mentions] [aria-selected=true]')?.lastElementChild?.textContent;
    for (let i = 0; i < index; i++) await press("ArrowDown");
    expect(selected()).toBe(peers[index].name);
    const remaining = peers.filter((_, i) => i !== index);
    await chat.replacePeers(remaining);
    const name = remaining.at(-1)!.name;
    expect(selected()).toBe(name);
    await press(key);
    expect(pick).toHaveBeenCalledExactlyOnceWith({ from: 1, to: 1 + query.length }, [
      { type: "composer-mention", attrs: { source: pickedMention(remaining.at(-1)!), path: "\u2063@" + name } }, { type: "text", text: " " },
    ]);
  } finally { await chat.unmount(); }
});

it("follows the caret inside a mention without consuming keys for an old query", async () => {
  const peers = ["봄이", "봄날"].map(name => ({ ...bot, name, id: name, threadId: name }));
  const chat = await renderScreen(screenResponse, bot, [], peers);
  try {
    const doc = await loadPage(chat.frame()!);
    const box = doc.querySelector("textarea")!;
    const pick = vi.fn();
    const selection = { from: 4, $from: { parent: { textBetween: () => "@봄날".slice(0, selection.from - 1) } } };
    Object.assign(box, { editor: { state: { selection }, commands: { insertContentAt: pick } } });
    await timelineMenu(doc);
    expect(doc.querySelectorAll("[data-bot-face]")).toHaveLength(1);
    selection.from--;
    const space = () => new InputEvent("beforeinput", { bubbles: true, cancelable: true, data: " ", inputType: "insertText" });
    const key = (key: string) => new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    for (const event of [space(), key("Enter"), key("Tab")]) {
      expect.soft(box.dispatchEvent(event)).toBe(true);
    }
    expect(pick).not.toHaveBeenCalled();
    await act(async () => { doc.dispatchEvent(new Event("selectionchange")); });
    expect(doc.querySelectorAll("[data-bot-face]")).toHaveLength(2);
    expect(box.dispatchEvent(space())).toBe(true);
    expect(box.dispatchEvent(key("Tab"))).toBe(false);
    expect(pick).toHaveBeenCalledWith({ from: 1, to: 3 }, expect.any(Array));
  } finally { await chat.unmount(); }
});

it("completes a hand-typed bot name on space without taking a prefix or an IME edit", async () => {
  const chat = await renderScreen(screenResponse, bot, [], [{ ...bot, name: "봄", id: "two", threadId: "other" }]);
  try {
    const doc = await loadPage(chat.frame()!);
    const box = doc.querySelector("textarea")!;
    const pick = vi.fn();
    let text = "Ask @봄날";
    Object.assign(box, { editor: { state: { selection: { from: 7, $from: { parent: { textBetween: () => text } } } }, commands: { insertContentAt: pick } } });
    await timelineMenu(doc);
    const space = (isComposing = false) => new InputEvent("beforeinput", {
      bubbles: true, cancelable: true, data: " ", inputType: "insertText", isComposing,
    });
    box.dispatchEvent(space());
    text = "Ask @봄";
    await act(async () => { box.dispatchEvent(new Event("input", { bubbles: true })); });
    box.dispatchEvent(space(true));
    expect(pick).not.toHaveBeenCalled();
    box.dispatchEvent(space());
    expect(pick).toHaveBeenCalledOnce();
    const { path, source } = pick.mock.calls[0]![1][0].attrs;
    expect(source).toBe("[\u2063@봄](./%E2%81%A3@%EB%B4%84)");
    const restored = decodeURIComponent(source.slice(source.indexOf("](./") + 4, -1));
    expect(restored).toBe(path);
    const chip = doc.body.appendChild(doc.createElement("button"));
    chip.dataset.composerMentionChip = "true";
    chip.textContent = restored;
    expect(chip.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))).toBe(false);
  } finally { await chat.unmount(); }
});

it.each(["click", "Enter", "Tab"])("opens the header model picker via /model with %s and consumes the command", async action => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    const editor = doc.querySelector("textarea")!;
    editor.value = "/model";
    const deleteRange = vi.fn();
    Object.assign(editor, { editor: { state: { selection: { from: 7, $from: { parentOffset: 6, parent: { textBetween: () => "/model" } } } }, commands: { deleteRange } } });
    editor.focus();
    const option = doc.body.appendChild(doc.createElement("div"));
    option.dataset.composerItemId = "slash:model";
    option.setAttribute("aria-selected", "true");
    const native = vi.fn();
    option.addEventListener("click", native);
    editor.addEventListener("keydown", native);
    await act(async () => {
      if (action === "click") option.click();
      else editor.dispatchEvent(new KeyboardEvent("keydown", { key: action, bubbles: true, cancelable: true }));
    });
    expect(native).not.toHaveBeenCalled();
    expect(deleteRange).toHaveBeenCalledWith({ from: 1, to: 7 });
    expect(document.querySelector("[data-model-picker-content]")).toBeTruthy();
  } finally { await chat.unmount(); }
});

it("bot chips do not open a file preview, and ordinary file chips still work", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    const chip = doc.body.appendChild(doc.createElement("button"));
    chip.dataset.composerMentionChip = "true";
    chip.textContent = "\u2063@봄 날";
    const preview = vi.fn();
    chip.addEventListener("click", preview);
    chip.click();
    expect(preview).not.toHaveBeenCalled();
    chip.textContent = "index.ts";
    chip.click();
    expect(preview).toHaveBeenCalledOnce();
  } finally { await chat.unmount(); }
});

it.each([
  ["en", "Ask anything. @ files, $ skills, / commands", "Ask anything..."],
  ["ko", "무엇이든 물어보세요. @ 파일, $ 스킬, / 명령", "무엇이든 물어보세요..."],
])("uses the bot hint only for an empty ordinary composer on a page in %s", async (_, pageHint, pagePrompt) => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    const box = doc.querySelector("textarea")!;
    box.setAttribute("aria-placeholder", pageHint);
    const hint = doc.querySelector("#root")!.appendChild(doc.createElement("div"));
    hint.className = "text-placeholder";
    hint.textContent = pageHint;
    await vi.waitFor(() => expect(hint.textContent).toBe("Message Notebook, or @ a bot for help"));
    expect(box.getAttribute("aria-placeholder")).toBe(hint.textContent);
    const collapsed = doc.body.appendChild(doc.createElement("button"));
    collapsed.dataset.chatComposerTransitionPrompt = "true";
    collapsed.className = "text-placeholder";
    collapsed.textContent = pagePrompt;
    await vi.waitFor(() => expect(collapsed.textContent).toBe(hint.textContent));
    expect(catalogs.ko["composer.placeholderAt"]).toBe("{name}에게 메시지 보내기, 또는 @로 봇에게 도움 요청");
    hint.textContent = "Choose an option above";
    await act(async () => {});
    expect(hint.textContent).toBe("Choose an option above");
  } finally { await chat.unmount(); }
});

it("opens the normal model menu with Alt+M from the message box", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    const key = new KeyboardEvent("keydown", { key: "m", code: "KeyM", altKey: true, bubbles: true, cancelable: true });
    await act(async () => { doc.querySelector("textarea")!.dispatchEvent(key); });
    expect(key.defaultPrevented).toBe(true);
    expect(document.querySelector("[data-model-picker-content]")).toBeTruthy();
  } finally { await chat.unmount(); }
});

it("keeps zoom-dependent engine logos off the root of the conversation", async () => {
  const instance: InstanceInfo = { instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available", authenticated: true },
    models: { default: "grok-4.7", options: [{ id: "grok-4.7", label: "Grok 4.7" }] }, capabilities: {} };
  const chat = await renderScreen(screenResponse, { ...bot, modelSelection: { instanceId: "grok", model: "grok-4.7" } }, [instance]);
  try {
    const doc = await loadPage(chat.frame()!);
    expect(doc.documentElement.style.getPropertyValue("--logo-claudeAgent")).toBe("");
    const sheet = doc.querySelector<HTMLStyleElement>("style[data-engine-logos]")!.sheet!;
    const { style } = sheet.cssRules[0] as CSSStyleRule;
    expect((sheet.cssRules[0] as CSSStyleRule).selectorText.split(",")).not.toContain("svg");
    const logo = (kind: string) => decodeURIComponent(style.getPropertyValue("--logo-" + kind));
    expect(logo("claudeAgent").match(/<rect/g)).toHaveLength(12);
    expect(logo("grokAgent")).toContain("M9.27 15.29");
    expect(logo("antigravityAgent")).toContain("linearGradient");
    expect(style.getPropertyValue("--bot-logo")).toBe("var(--logo-grokAgent)");
  } finally { await chat.unmount(); }
});

it("rejects Wink at the exact chat route and waits for the replacement page to be ready", async () => {
  const chat = await renderScreen();
  try {
    const frame = chat.frame()!;
    const reload = vi.spyOn(frame, "src", "set").mockImplementation(() => {});
    await loadPage(frame);
    const shell = await loadPage(frame, "native", false, false);
    expect(reload).toHaveBeenCalledWith("/api/t3/screen/one/native/");
    expect(shell.querySelector("[data-wink-inner]")).toBeNull();
    expect(frame.classList.contains("invisible")).toBe(true);
    const next = await loadPage(frame, "native", true, false);
    expect(next.documentElement.inert).toBe(true);
    await timeline(next, composer);
    expect(next.documentElement.inert).toBe(false);
    expect(frame.classList.contains("invisible")).toBe(false);
  } finally { await chat.unmount(); }
});

it("recovers the helper twice, resets on success and offers a fresh attempt after repeated failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(HelperChat, {
      botId: bot.id, threadId: bot.threadId, child: "child", title: "Design", children: null,
    })));
    const frame = host.querySelector("iframe")!;
    const reload = vi.spyOn(frame, "src", "set").mockImplementation(() => {});
    const shell = await loadPage(frame, "child", false);
    expect(shell.querySelector("[data-wink-inner]")).toBeNull();
    await loadPage(frame, "child", false);
    const page = await loadPage(frame, "child");
    expect(page.querySelector("[data-wink-inner]")).toBeTruthy();
    for (let i = 0; i < 3; i++) await loadPage(frame, "child", false);
    expect(reload.mock.calls).toEqual(Array(4).fill(["/api/t3/screen/one/child/"]));
    expect(host.querySelector("iframe")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("[role=alert] button")!.click());
    expect(host.querySelector("iframe")?.getAttribute("src")).toBe("/api/t3/screen/one/child/");
  } finally { await act(async () => root.unmount()); }
});

it.each([false, true])("recovers a stalled shell at 30 seconds only if still unready (ready %s)", async ready => {
  const chat = await renderScreen();
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frame = chat.frame()!;
    const doc = await loadPage(frame, "native", true, false);
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(chat.frame()).toBe(frame);
    if (ready) await act(async () => {
      doc.body.appendChild(doc.createElement("textarea")).dataset.testid = "composer-editor";
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    if (ready) {
      expect(chat.frame()).toBe(frame);
      expect(chat.host.querySelector("[role=alert] button")).toBeNull();
    } else {
      expect(chat.frame()).toBeNull();
      expect(chat.host.querySelector("textarea")).toBeTruthy();
      await act(async () => chat.host.querySelector<HTMLButtonElement>("[role=alert] button")!.click());
      expect(chat.frame()?.getAttribute("src")).toBe("/api/t3/screen/one/native/");
    }
  } finally { vi.useRealTimers(); await chat.unmount(); }
});

it("opens the saved chat with a retry button after two failed recoveries", async () => {
  const chat = await renderScreen(() => Response.json({ url: "/api/t3/screen/one/other/", threadId: "other" }));
  try {
    const reload = vi.spyOn(chat.frame()!, "src", "set").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) {
      expect(chat.frame()?.getAttribute("src")).toBe("/api/t3/screen/one/other/");
      await loadPage(chat.frame()!);
    }
    expect(reload.mock.calls).toEqual(Array(2).fill(["/api/t3/screen/one/other/"]));
    expect(chat.frame()).toBeNull();
    expect(chat.host.querySelector("textarea")).toBeTruthy();
    await act(async () => chat.host.querySelector<HTMLButtonElement>("[role=alert] button")!.click());
    expect(chat.frame()?.getAttribute("src")).toBe("/api/t3/screen/one/other/");
  } finally { await chat.unmount(); }
});

it("keeps the loaded frame through a failed model refresh", async () => {
  const fetchScreen = vi.fn(screenResponse).mockImplementationOnce(screenResponse)
    .mockImplementationOnce(() => Response.json({ error: "Busy" }, { status: 409 }));
  const chat = await renderScreen(fetchScreen);
  try {
    const before = chat.frame();
    expect(before).toBeTruthy();
    await chat.render({ ...bot, modelSelection: { instanceId: "codex", model: "second" } });
    expect(fetchScreen).toHaveBeenCalledTimes(2);
    expect(chat.frame()).toBe(before);
  } finally { await chat.unmount(); }
});

it("retries a failed first load when work finishes and leaves a healthy page alone", async () => {
  const fetchScreen = vi.fn(screenResponse).mockImplementationOnce(() => Response.json({ error: "Busy" }, { status: 409 }));
  const chat = await renderScreen(fetchScreen, { ...bot, busy: true });
  try {
    expect(chat.host.querySelector("textarea")).toBeTruthy();
    expect(fetchScreen).toHaveBeenCalledOnce();
    await chat.render({ ...bot, busy: false });
    expect(chat.frame()).toBeTruthy();
    await chat.render({ ...bot, busy: true });
    await chat.render({ ...bot, busy: false });
    expect(fetchScreen).toHaveBeenCalledTimes(2);
  } finally { await chat.unmount(); }
});

it("requests the page again when the bot folder changes", async () => {
  const fetchScreen = vi.fn(screenResponse);
  const chat = await renderScreen(fetchScreen, { ...bot, cwd: "/first" });
  try {
    const before = chat.frame();
    await chat.render({ ...bot, cwd: "/second" });
    expect(fetchScreen).toHaveBeenCalledTimes(2);
    expect(chat.frame()).toBe(before);
  } finally { await chat.unmount(); }
});

it("opens a new folder's page in a new frame, once the bot is done in the old one", async () => {
  // An open page refuses to leave its frame, so the same frame would stay blank.
  const next = "/api/t3/screen/one/next/";
  const fetchScreen = vi.fn(() => Response.json({ url: next, threadId: "next" })).mockImplementationOnce(screenResponse)
    .mockImplementationOnce(() => Response.json({ error: "Chat changed" }, { status: 409 }));
  const chat = await renderScreen(fetchScreen, { ...bot, cwd: "/first", busy: true });
  try {
    const before = chat.frame();
    await chat.render({ ...bot, cwd: "/second", busy: true });
    expect(chat.frame()).toBe(before);
    await chat.render({ ...bot, cwd: "/second", busy: false });
    expect(chat.frame()?.getAttribute("src")).toBe(next);
    expect(chat.frame()).not.toBe(before);
  } finally { await chat.unmount(); }
});

it("retries the changed folder when its refusal arrives after work ends", async () => {
  let refuse!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { refuse = resolve; });
  const next = "/api/t3/screen/one/next/";
  const fetchScreen = vi.fn(async () => Response.json({ url: next, threadId: "next" }))
    .mockImplementationOnce(async () => screenResponse())
    .mockImplementationOnce(() => pending);
  const chat = await renderScreen(fetchScreen, { ...bot, cwd: "/first", busy: true });
  try {
    const original = chat.frame();
    await chat.render({ ...bot, cwd: "/second", busy: true });
    expect(fetchScreen).toHaveBeenCalledTimes(2);
    expect(chat.frame()).toBe(original);
    await chat.render({ ...bot, cwd: "/second", busy: false });
    await act(async () => refuse(Response.json({ error: "Chat changed" }, { status: 409 })));
    expect(fetchScreen).toHaveBeenCalledTimes(3);
    expect(chat.frame()?.getAttribute("src")).toBe(next);
  } finally { await chat.unmount(); }
});

it("recovers when the busy response arrives after the bot finishes", async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const fetchScreen = vi.fn(async () => screenResponse()).mockImplementationOnce(() => pending);
  const chat = await renderScreen(fetchScreen, { ...bot, busy: true });
  try {
    await chat.render({ ...bot, busy: false });
    await act(async () => finish(Response.json({ error: "Busy" }, { status: 409 })));
    expect(chat.frame()).toBeTruthy();
    expect(fetchScreen).toHaveBeenCalledTimes(2);
  } finally { await chat.unmount(); }
});

it("permits downloads in the chat frame", async () => {
  const chat = await renderScreen();
  try {
    expect(chat.frame()?.getAttribute("sandbox")?.split(" ")).toContain("allow-downloads");
  } finally { await chat.unmount(); }
});

it("tracks the active background across light, dark and plain themes in the same frame", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const sheet = document.head.appendChild(document.createElement("style"));
  sheet.textContent = `@scope ([data-skin="astra"]) { [data-orbit-message] { color: red } }
    @scope ([data-shape="boxy"]) { [data-orbit-message] { border-radius: 0 } }`;
  const root = document.documentElement;
  const original = root.dataset.skin;
  try {
    const doc = frame.contentDocument!;
    for (const skin of ["astra", "astra-dark", "lagoon", "messenger", "wink"]) {
      root.dataset.skin = skin;
      const backdrop = skin === "lagoon" || skin === "messenger";
      themeScreen(doc, backdrop);
      expect(doc.documentElement.dataset.skin).toBe(skin);
      expect(doc.documentElement.hasAttribute("data-chat-backdrop")).toBe(backdrop);
      const css = doc.querySelector("style[data-chat-look]")!.textContent;
      expect(css.includes("color: red")).toBe(skin === "astra");
      expect(css).toContain("data-shape");
    }
  } finally {
    if (original) root.dataset.skin = original;
    else delete root.dataset.skin;
    sheet.remove();
    frame.remove();
  }
});

const PLAYWRIGHT = process.env.PLAYWRIGHT;
it("follows Work Steps in an open chat, with terminal themes always expanded", async () => {
  const previous = document.documentElement.dataset.skin;
  document.documentElement.dataset.skin = "precision";
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    const quiet = () => doc.documentElement.hasAttribute("data-hide-work-steps");
    expect(quiet()).toBe(true);
    await chat.steps(true);
    expect(quiet()).toBe(false);
    await chat.steps(false);
    expect(quiet()).toBe(true);
    for (const skin of ["terminal", "terminal-dracula", "precision"]) {
      await act(async () => {
        document.documentElement.dataset.skin = skin;
        window.dispatchEvent(new Event(SKIN_CHANGE_EVENT));
      });
      expect(quiet()).toBe(skin === "precision");
      expect(chat.frame()?.contentDocument).toBe(doc);
    }
  } finally {
    await chat.unmount();
    if (previous) document.documentElement.dataset.skin = previous;
    else delete document.documentElement.dataset.skin;
  }
});

it.skipIf(!PLAYWRIGHT)("collapses work including padding while keeping messages, controls and notices", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    const css = readFileSync("src/components/T3Screen.css", "utf8");
    const hidden = ["thinking", "work", "work-live", "work-toggle", "turn-fold", "attempt-fold"];
    const important = ["error", "approval_request", "user_input_request", "notification", "system_notice"];
    const shown = ["message", "working", "context-compaction", "sent-message", "viewed-images", "html-render", "proposed-plan"];
    const row = (kind: string, item = "") => `<div data-timeline-row-kind="${kind}"><div data-v2-item-type="${item}">${item || kind}</div></div>`;
    await page.setContent(`<html data-hide-work-steps><style>${css}
      [data-timeline-row-kind] { padding-bottom: 16px }
      </style><body class="messages-timeline-scroll">` +
      [...hidden, ...shown].map(kind => row(kind)).join("") +
      ["error", "approval_request", "subagent", "system_notice", "run_interrupt_result"].map(item => row("event", item)).join("") +
      important.map(item => row("work", item)).join("") + row("work", "todo_list") + row("work-live", "approval_request"));
    const visible = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-timeline-row-kind]")]
      .filter(el => el.offsetHeight || el.firstElementChild!.getClientRects().length).map(el => el.textContent));
    const kept = [...shown, "error", "approval_request", "subagent", "system_notice", "run_interrupt_result", ...important, "approval_request"];
    expect(await visible()).toEqual(kept);
    await page.evaluate(() => document.documentElement.removeAttribute("data-hide-work-steps"));
    expect(await visible()).toEqual([...hidden, ...kept.slice(0, -1), "todo_list", "approval_request"]);
    const helper = page.locator('[data-v2-item-type="subagent"]');
    await helper.evaluate((row: HTMLElement) => {
      row.innerHTML = '<span><span><span class="truncate">Review</span></span><span class="block text-2xs leading-relaxed">Long result</span></span>';
    });
    expect(await helper.innerText()).toBe("Review");
  } finally { await browser.close(); }
});

it.skipIf(!PLAYWRIGHT)("reloads the chat entry point when the page's error button reloads its internal route", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    const url = "/api/t3/screen/one/native%3Aone/";
    const client = readFileSync("server/t3/screen-client.mjs", "utf8");
    const requests: string[] = [];
    type Route = { request(): { url(): string }; fulfill(response: { contentType: string; body: string }): Promise<void> };
    await page.route("**/*", (route: Route) => {
      const path = new URL(route.request().url()).pathname;
      requests.push(path);
      const body = path === "/" ? `<iframe src="${url}" sandbox="allow-scripts allow-same-origin"></iframe>`
        : path === url ? `<script type="module">${client}\nconnectScreen("/lab/native%3Aone")</script>
          <div id="root"><button onclick="location.reload()">Reload</button></div>`
        : '<div id="root">App shell</div>';
      return route.fulfill({ contentType: "text/html", body });
    });
    await page.goto("http://localhost/");
    const frame = page.frames()[1];
    await Promise.all([frame.waitForNavigation(), frame.getByText("Reload").click()]);
    expect(requests).toEqual(["/", url, url]);
    expect(frame.url()).toBe("http://localhost/lab/native%3Aone");
    expect(await frame.locator("html").getAttribute("data-wink-screen")).toBe(url);
  } finally { await browser.close(); }
});

it.skipIf(!PLAYWRIGHT)("applies corners and motion to the page without changing its controls", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
    const css = ["RainbowRing", "ChatFrame"].map(name => readFileSync(`src/components/${name}.css`, "utf8")).join("\n");
    await page.setContent(`<style>[data-sample] { border-radius: 17px; } ${css}</style>
      <div data-wink-inner style="--primary: red">
        <div data-sample data-user-message-bubble></div><div data-sample data-assistant-citation-source></div>
        <button data-sample></button><pre data-sample></pre><img data-sample>
        <div data-sample data-orbit-composer-frame data-rainbow data-chat-composer-main-surface>
          <span data-orbit-rainbow="theme"><span></span></span><textarea></textarea>
        </div>
      </div><div data-sample role="menu"></div>`);
    await page.locator("textarea").focus();
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished)));
    const check = (shape: string, idle = false) => page.evaluate(({ shape, idle }: { shape: string; idle: boolean }) => {
      document.documentElement.dataset.shape = shape;
      document.documentElement.toggleAttribute("data-orbit-idle", idle);
      const ring = getComputedStyle(document.querySelector("[data-orbit-rainbow] > span")!);
      return {
        corners: Array.from(document.querySelectorAll("[data-sample]"), el => getComputedStyle(el).borderTopLeftRadius),
        running: document.getAnimations().filter(a => a.playState === "running").length,
        fill: ring.backgroundImage,
      };
    }, { shape, idle });
    expect(await check("boxy")).toMatchObject({ corners: Array(7).fill("0px"), running: 1, fill: expect.stringContaining("gradient") });
    expect(await check("soft", true)).toMatchObject({ corners: Array(7).fill("17px"), running: 0 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect((await check("soft")).running).toBe(0);
  } finally { await browser.close(); }
});

it("hides the letter mark and leaves a plain icon where a useful row keeps its words", () => {
  const css = readFileSync("src/components/T3Screen.css", "utf8");
  expect(css).toContain('svg[viewBox^="15.5309 37 94."]');
  expect(css).toContain("radial-gradient(circle, var(--muted-foreground, CanvasText)");
  expect(css).toContain('path[d^="m50.228 170.321"]');
});

it.skipIf(!PLAYWRIGHT)("keeps the silk outside the scroll area and gives status labels a halo without a box", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    const css = readFileSync("src/components/T3Screen.css", "utf8");
    await page.setContent(`<style>${css}</style><main data-slot="sidebar-inset"><div class="bg-background">
      <div data-chat-canvas><div data-workspace-area="conversation"><div data-assistant-citation-viewport>
      <div class="messages-timeline-scroll">
        <div data-timeline-row-kind="turn-fold"><button>Worked for 1s</button></div>
        <div data-timeline-row-kind="work"><div data-work-entry-id>Memory saved</div></div>
        <div data-timeline-row-kind="work"><div data-work-entry-id data-v2-item-type="system_notice">Note</div></div>
        <div data-timeline-row-kind="event"><span data-v2-item-type="subagent">Helper</span></div>
        <div data-timeline-row-kind="event"><div data-v2-item-type="approval_request">Approval</div></div>
        <div data-message-role="assistant"><div class="text-xs tabular-nums">Time<svg></svg></div></div>
      </div></div></div></div></div></main><aside><div data-mini-thread></div></aside>`);
    await page.addStyleTag({ content: readFileSync("src/styles.css", "utf8") });
    for (const skin of ["astra", "astra-dark", "wink"]) {
      const result = await page.evaluate((id: string) => {
        document.querySelector("aside")!.dataset.skin = id;
        document.documentElement.dataset.skin = id;
        document.documentElement.toggleAttribute("data-chat-backdrop", id !== "wink");
        document.documentElement.style.setProperty("--background", "#101010");
        const silk = getComputedStyle(document.querySelector("[data-mini-thread]")!, id === "astra-dark" ? "::before" : null);
        const labels = document.querySelectorAll('button, [data-work-entry-id], [data-v2-item-type="subagent"], .tabular-nums');
        return {
          image: silk.backgroundImage,
          transparent: [...document.querySelectorAll("html,body,main,.bg-background,[data-workspace-area]")].every(
            el => getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)"),
          approval: getComputedStyle(document.querySelector('[data-v2-item-type="approval_request"]')!).textShadow,
          halo: [...labels].every(el => getComputedStyle(el).textShadow !== "none"),
          clear: [...labels].every(el => getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)"),
          icons: getComputedStyle(document.querySelector("svg")!).filter.includes("drop-shadow"),
        };
      }, skin);
      const astra = skin !== "wink";
      expect(result.image.includes("dial-silk.jpg")).toBe(astra);
      expect(result.transparent).toBe(astra);
      if (astra) expect(result.clear).toBe(true);
      expect(result.halo).toBe(astra);
      expect(result.icons).toBe(astra);
      expect(result.approval).toBe("none");
    }
  } finally { await browser.close(); }
});

it.skipIf(!PLAYWRIGHT)("leaves an engine's status to Wink's sign-in card and still shows a chat error", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>${readFileSync("src/components/T3Screen.css", "utf8")}</style><div class="chat-banner-lane">
      <div class="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3"><div role="alert">Engine status</div></div>
      <div class="pointer-events-auto mx-auto w-fit max-w-[min(48rem,calc(100%-2rem))] pt-3"><div role="alert">Chat error</div></div></div>`);
    expect(await page.evaluate(() => document.body.innerText.trim())).toBe("Chat error");
  } finally { await browser.close(); }
});

it.skipIf(!PLAYWRIGHT)("shows no bubble for a wake, and every bubble with words or a picture", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    const css = readFileSync("src/components/T3Screen.css", "utf8");
    const body = (text: string) => `<div><div>${text && `<div data-user-message-body="true">${text}</div>`}</div></div>`;
    const row = (id: string, inside: string) => `<div id="${id}" data-message-role="user" style="padding-bottom: 16px"><hr>
      <div class="group"><div data-user-message-bubble="" style="padding: 12px"><h3>You</h3>${inside}</div><div><p>8:34 PM</p></div></div></div>`;
    await page.setContent(`<style>${css}</style>` + row("wake", `<div>${body("")}</div>`) + row("words", `<div>${body("hello")}</div>`) +
      row("picture", `<div><div class="grid"><button>photo</button></div>${body("")}</div>`) +
      row("grouped", `<div><div class="grid"><button>photo</button></div>${body("")}</div><div class="absolute"><div><p>8:34 PM</p><div></div></div></div>`));
    const shown = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>("[data-message-role]")]
      .map(el => [el.id, [el.offsetHeight > 0, el.querySelector<HTMLElement>("[data-user-message-bubble]")!.offsetHeight > 0]])));
    expect(shown).toEqual({ wake: [true, false], words: [true, true], picture: [true, true], grouped: [true, true] });
  } finally { await browser.close(); }
});

it.skipIf(!PLAYWRIGHT)("shows Wink's logo for each engine and leaves Auto and Ask to Bot details", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    const logos = doc.querySelector("style[data-engine-logos]")!.textContent;
    const page = await browser.newPage();
    const css = readFileSync("src/components/T3Screen.css", "utf8");
    const missing = '<span class="icon"><svg class="filter"></svg><svg data-slot="acp-icon-fallback"></svg></span>';
    const engine = (id: string, inside: string, color = "") =>
      `<span id="${id}" style="position: relative; display: inline-flex"${color && ` data-provider-accent-color="${color}"`}>${inside}</span>`;
    await page.setContent(`<style>.icon { width: 14px; height: 14px; opacity: .6 }</style><style>${css}</style><style id="logos">${logos}</style>` +
      engine("claude", '<svg class="icon" viewBox="0 0 256 257"><path d="m50.228 170.321 50.357-28.257"></path></svg>') +
      engine("codex", '<svg class="icon" viewBox="0 0 256 260"><path d="M239.184 106.203"></path></svg>') +
      engine("grok", missing + "<span>GR</span>", "#8b929c") + engine("gemini", missing + "<span>GE</span>", "#aa7bfa") + engine("starting", missing) +
      '<div id="access" data-resting-block="mode"><button>Full access</button></div><div id="more" data-resting-controls-overflow><button>More</button></div>');
    const shown = await page.evaluate(() => {
      const sheet = document.querySelector<HTMLStyleElement>("#logos")!.sheet!;
      const { style } = sheet.cssRules[0] as CSSStyleRule;
      for (const kind of ["claudeAgent", "grokAgent", "antigravityAgent"]) style.setProperty("--logo-" + kind, `url("data:${kind}")`);
      style.setProperty("--bot-logo", "var(--logo-grokAgent)");
      const logo = (id: string) => {
        const icon = document.querySelector("#" + id + " > .icon")!, { backgroundImage, opacity } = getComputedStyle(icon);
        return [backgroundImage.match(/data:(\w+)/)?.[1], opacity, getComputedStyle(icon.lastElementChild!).visibility, document.getElementById(id)!.offsetWidth, document.getElementById(id)!.innerText];
      };
      return { ...Object.fromEntries(["claude", "codex", "grok", "gemini", "starting"].map(id => [id, logo(id)])),
        access: document.getElementById("access")!.offsetHeight, more: document.getElementById("more")!.offsetHeight };
    });
    expect(shown).toEqual({
      claude: ["claudeAgent", "1", "hidden", 14, ""], codex: [undefined, "0.6", "visible", 14, ""],
      grok: ["grokAgent", "1", "hidden", 14, ""], gemini: ["antigravityAgent", "1", "hidden", 14, ""], starting: ["grokAgent", "1", "hidden", 14, ""],
      access: 0, more: 0,
    });
  } finally {
    await browser.close();
    await chat.unmount();
  }
});

it.skipIf(!PLAYWRIGHT)("keeps panel offsets and the scrollbar measurement out of message rows", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    const css = readFileSync("src/components/T3Screen.css", "utf8");
    await page.setContent(`<style>${css}</style><div data-wink-inner>
      <div data-chat-canvas style="--chat-lane-inset-start:256px;--chat-lane-inset-end:192px;--chat-timeline-gutter:6px">
        <div class="messages-timeline-scroll"><div><p>Reply</p></div></div>
      </div></div>`);
    expect(await page.evaluate(() => {
      const scroller = getComputedStyle(document.querySelector(".messages-timeline-scroll")!);
      const row = getComputedStyle(document.querySelector("p")!);
      return [scroller.getPropertyValue("--chat-timeline-gutter"), row.getPropertyValue("--chat-timeline-gutter"),
        row.getPropertyValue("--chat-lane-inset-start"), row.getPropertyValue("--chat-lane-inset-end")];
    })).toEqual(["6px", "0px", "0px", "0px"]);
  } finally { await browser.close(); }
});

it.skipIf(!PLAYWRIGHT)("pauses chat animations without matching every message while a dialog is open", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    const css = readFileSync("src/components/ChatFrame.css", "utf8");
    await page.setContent(`<style>${css}</style><p>Reply</p><span class="motion-safe:animate-spin"></span>
      <div data-orbit-rainbow><span></span></div><div class="live-tool-shine"></div>`);
    expect(await page.evaluate(() => {
      document.documentElement.dataset.orbitIdle = "hidden";
      return [...document.querySelectorAll("p, span, .live-tool-shine")].map(el => getComputedStyle(el).animationPlayState);
    })).toEqual(["running", "paused", "paused", "paused"]);
  } finally { await browser.close(); }
});

it.skipIf(!PLAYWRIGHT)("resizes only the visible chat when the pane opens", async () => {
  const other = { ...bot, id: "two", threadId: "second", name: "Studio" };
  const chat = await renderScreen(path => screenFor(new URLSearchParams(path.split("?")[1]).get("botId")!)(), bot, [], [other]);
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    await loadPage(chat.frame()!);
    await chat.render(other);
    await loadPage(chat.host.querySelector<HTMLIFrameElement>('[data-t3-screen="two"]')!);
    const main = chat.host.querySelector("main")!.cloneNode(true) as HTMLElement;
    for (const frame of main.querySelectorAll("iframe")) frame.removeAttribute("src");
    const page = await browser.newPage();
    await page.setContent(`<style>main { width: 900px } iframe { width: 100% } .invisible { visibility: hidden }</style>${main.outerHTML}`);
    const resized = await page.evaluate(async () => {
      const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await next();
      const seen = new Set<string>();
      for (const frame of document.querySelectorAll("iframe")) {
        frame.contentWindow!.addEventListener("resize", () => seen.add(frame.dataset.t3Screen!));
      }
      document.querySelector("main")!.style.width = "600px";
      await next();
      await next();
      return [...seen];
    });
    expect(resized).toEqual(["two"]);
  } finally {
    await browser.close();
    await chat.unmount();
  }
});

it("keeps the assigned clients mounted and leaves the transcript and composer to them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", undefined);
  const other = { ...bot, id: "two", threadId: "second", name: "Studio" };
  function Chat({ selected }: { selected: Bot }) {
    const { dispatch } = useStore();
    useLayoutEffect(() => {
      dispatch({ type: "hydrate", bots: [bot, other], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    }, [dispatch]);
    return createElement(BotChat, { bot: selected });
  }
  const fetch = vi.fn(async (path: string) => {
    const id = path.split("/api/t3/screen?botId=")[1]?.split("&")[0];
    return Response.json(id ? { url: `/api/t3/screen/${id}/native%3A${id}/`, threadId: "native:" + id } : {});
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  const root = createRoot(host);
  const original = document.documentElement.dataset.skin;
  const changeSkin = (skin: string) => act(async () => {
    document.documentElement.dataset.skin = skin;
    window.dispatchEvent(new Event(SKIN_CHANGE_EVENT));
  });
  try {
    const select = (selected: Bot) => act(async () => root.render(createElement(StoreProvider, null, createElement(Chat, { selected }))));
    await select(bot);
    await act(async () => vi.dynamicImportSettled());
    const frame = host.querySelector("iframe");
    expect(frame?.getAttribute("src")).toBe("/api/t3/screen/one/native%3Aone/");
    await loadPage(frame!, "native:one");
    expect(host.querySelector("[data-orbit-transcript], [data-orbit-composer], [role=log], textarea")).toBeNull();
    await changeSkin("messenger");
    expect(host.querySelector("[data-arcade-backdrop] [data-prompt-banner]")).toBeTruthy();
    await changeSkin("snow-night");
    expect(host.querySelector("[data-arcade-backdrop]")).toBeNull();
    expect(host.querySelector('main[data-scene="snow"] > [data-chat-scene]')).toBeTruthy();
    expect(sceneColumn(host.querySelector("main"))?.hasAttribute("data-scene-column")).toBe(true);
    expect(host.querySelector("[data-orbit-transcript]")).toBeNull();
    await changeSkin("astra");
    expect(host.querySelector("[data-chat-scene]")).toBeNull();
    expect(sceneColumn(host.querySelector("main"))).toBeNull();
    expect(host.querySelector("iframe")).toBe(frame);
    await select(other);
    expect(frame!.parentElement!.style.contentVisibility).toBe("hidden");
    expect(host.querySelector("iframe:not([inert])")?.getAttribute("src")).toBe("/api/t3/screen/two/native%3Atwo/");
    await select(bot);
    expect(host.querySelector("iframe:not([inert])")).toBe(frame);
    expect(frame!.parentElement!.style.contentVisibility).toBe("");
    expect(fetch.mock.calls.filter(([path]) => path.startsWith("/api/t3/screen"))).toHaveLength(2);
    expect(fetch.mock.calls.some(([path]) => path.startsWith("/api/t3/bots"))).toBe(false);
  } finally {
    await act(async () => root.unmount());
    if (original) document.documentElement.dataset.skin = original;
    else delete document.documentElement.dataset.skin;
  }
});

const interrupted: Bot = { ...bot, tasks: [{ threadId: "wink", title: "Work", createdAt: 1, taskState: {
  v: 1, threadId: "wink", botId: "one", goal: "Finish the draft", instructionId: "last", plan: [],
  completed: [], evidence: [], artifacts: [], blockers: [], nextAction: "Finish the draft",
  updatedAt: 1, updatedBy: "harness", flushReason: "shutdown", turnsAtWrite: 0,
} }] };

it.each(["late", "replaced"])("reserves recovery space in a %s composer lane and restores the old padding", async timing => {
  const chat = await renderScreen(screenResponse, interrupted);
  try {
    const doc = await loadPage(chat.frame()!);
    const card = [...chat.host.querySelectorAll("button")].find(el => el.textContent === "Resume")!.closest<HTMLElement>(".col-start-1")!;
    Object.defineProperty(card, "offsetHeight", { value: 64 });
    const lane = () => {
      const el = doc.createElement("div");
      el.className = "chat-composer-lane";
      el.style.paddingTop = "7px";
      Object.defineProperty(el, "offsetHeight", { value: 154 });
      return el;
    };
    const old = lane();
    const root = doc.getElementById("root")!;
    await act(async () => {
      if (timing === "replaced") root.append(old);
      root.appendChild(doc.createElement("div")).dataset.messageRole = "assistant";
    });
    if (timing === "replaced") expect(old.style.paddingTop).toBe("64px");
    const next = lane();
    await act(async () => {
      if (timing === "late") root.append(next);
      else old.replaceWith(next);
    });
    expect(next.style.paddingTop).toBe("64px");
    expect(old.style.paddingTop).toBe("7px");
    expect(card.style.marginBottom).toBe("90px");
    await chat.render(bot);
    expect(next.style.paddingTop).toBe("7px");
  } finally { await chat.unmount(); }
});

it("offers Resume for the interrupted task above the new chat and sends it to that task", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", undefined);
  const fetch = vi.fn(async (path: string) => Response.json(path.startsWith("/api/t3/screen?")
    ? { url: "/api/t3/screen/one/native/", threadId: "native" } : {}));
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StoreProvider, null, createElement(BotChat, { bot: interrupted }))));
    await act(async () => vi.dynamicImportSettled());
    expect(host.querySelector("iframe")).toBeTruthy();
    const resume = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Resume");
    expect(resume).toBeTruthy();
    await act(async () => resume!.click());
    expect(fetch.mock.calls.filter(([path]) => path === "/api/bots/one/tasks/wink/resume")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps the saved chat usable while the page request and frame load, then hands over the draft", async () => {
  let finish!: (page: Response) => void;
  const opening = new Promise<Response>(resolve => { finish = resolve; });
  const messages: Message[] = [{ id: "old", at: 1, role: "bot", kind: "text", text: "Saved answer" }];
  const chat = await renderScreen(() => opening, { ...bot, messages });
  try {
    const input = chat.host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]");
    expect(chat.host.textContent).toContain("Saved answer");
    expect(input).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Draft");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => finish(screenResponse()));
    expect(chat.host.querySelector("[data-orbit-composer]")).toBe(input);
    const doc = await loadPage(chat.frame()!, "native", true, false);
    expect(chat.host.textContent).toContain("Saved answer");
    expect(chat.host.querySelector("[data-orbit-composer]")).toBe(input);
    const { box } = draftBox(doc);
    await act(async () => { doc.getElementById("root")!.replaceChildren(box); });
    expect(box.textContent).toBe("Draft");
    expect(chat.host.querySelector("[data-orbit-composer]")).toBeNull();
    expect(chat.frame()!.classList.contains("invisible")).toBe(false);
  } finally {
    await chat.unmount();
    localStorage.removeItem("omb-drafts");
  }
});

it("gives a page its 30 seconds only while the window is shown", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const chat = await renderScreen();
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frame = chat.frame()!;
    await loadPage(frame, "native", true, false);
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(chat.frame()).toBe(frame);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(chat.frame()).toBe(frame);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.frame()).toBeNull();
  } finally {
    hidden.mockRestore();
    await chat.unmount();
  }
});

it("remembers the model on screen for an Enter that just ended a syllable", async () => {
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    const editor = doc.querySelector("textarea")!;
    const enter = () => act(async () => { editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await enter();
    const picked = { instanceId: "codex", model: "gpt-5.4" };
    await chat.render({ ...bot, modelSelection: picked });
    for (const type of ["compositionstart", "compositionend"]) editor.dispatchEvent(new Event(type, { bubbles: true }));
    await enter();
    expect(doc.winkSendModel).toEqual(picked);
  } finally { await chat.unmount(); }
});

it("keeps the saved rows visible while the page measures a transparent timeline", async () => {
  const chat = await renderScreen(undefined, { ...bot, messages: [{ id: "earlier", role: "bot", kind: "text", at: 1, text: "Here" }] });
  try {
    const doc = await loadPage(chat.frame()!, "native", true, false);
    const list = doc.createElement("div");
    list.style.opacity = "0";
    list.innerHTML = '<div data-message-role="assistant">Here</div>';
    const { box } = draftBox(doc);
    await act(async () => { doc.getElementById("root")!.replaceChildren(list, box); });
    expect(chat.host.querySelector("[data-orbit-transcript]")).toBeTruthy();
    expect(chat.frame()!.classList.contains("invisible")).toBe(true);
    await act(async () => { list.style.opacity = "1"; });
    expect(chat.host.querySelector("[data-orbit-transcript]")).toBeNull();
    expect(chat.frame()!.classList.contains("invisible")).toBe(false);
  } finally { await chat.unmount(); }
});

it("keeps the saved conversation under an open menu and while reading older messages", async () => {
  const chat = await renderScreen(undefined, { ...bot, messages: [{ id: "earlier", role: "bot", kind: "text", at: 1, text: "Here" }] });
  document.body.append(chat.host);
  const menu = document.body.appendChild(document.createElement("div"));
  menu.dataset.messageMenu = "";
  try {
    const transcript = chat.host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    await loadPage(chat.frame()!, "native");
    expect(chat.host.contains(transcript)).toBe(true);
    Object.defineProperties(transcript, { scrollHeight: { value: 900 }, clientHeight: { value: 400 } });
    transcript.scrollTop = 75;
    await act(async () => menu.remove());
    expect(chat.host.contains(transcript)).toBe(true);
    expect(transcript.scrollTop).toBe(75);
    await act(async () => {
      transcript.scrollTop = 500;
      transcript.dispatchEvent(new Event("scroll"));
    });
    expect(chat.host.contains(transcript)).toBe(false);
    expect(chat.frame()!.classList.contains("invisible")).toBe(false);
  } finally {
    menu.remove();
    await chat.unmount();
    chat.host.remove();
  }
});

it.each([true, false])("keeps the focused page through reconnect only on phones (%s)", async phone => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {},
  }));
  const chat = await renderScreen();
  document.body.append(chat.host);
  try {
    const doc = await loadPage(chat.frame()!);
    const box = doc.querySelector("textarea")!;
    await act(async () => box.focus());
    expect(doc.activeElement).toBe(box);
    vi.useFakeTimers();
    await chat.connect(true);
    await chat.connect(false);
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(doc.documentElement.inert).toBe(!phone);
    await chat.connect(true);
    expect(doc.documentElement.inert).toBe(false);
    if (phone) expect(doc.activeElement).toBe(box);
  } finally {
    vi.useRealTimers();
    await chat.unmount();
    chat.host.remove();
  }
});

it.each([true, false])("continues typing in the phone editor only when the saved box had focus (%s)", async typing => {
  const chat = await renderScreen();
  document.body.append(chat.host);
  try {
    const input = chat.host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
    const doc = await loadPage(chat.frame()!, "native", true, false);
    if (typing) await act(async () => input.focus());
    expect(document.activeElement === input).toBe(typing);
    const root = doc.getElementById("root")!;
    await act(async () => { root.appendChild(doc.createElement("div")).dataset.messageRole = "assistant"; });
    if (typing) expect(document.activeElement).toBe(input);
    const expand = doc.createElement("button");
    expand.dataset.chatComposerTransitionPrompt = "true";
    const open = vi.fn();
    expand.onclick = open;
    const { box } = draftBox(doc);
    box.tabIndex = 0;
    await act(async () => { root.append(expand, box); });
    expect(open).toHaveBeenCalledTimes(typing ? 1 : 0);
    expect(doc.activeElement === box).toBe(typing);
  } finally {
    await chat.unmount();
    chat.host.remove();
  }
});

it.each(["engine", "page"])("shows the saved chat and its message box when the %s cannot open", async failure => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", undefined);
  const saved = { ...bot, messages: [{ id: "old", role: "bot", kind: "text", text: "Saved answer", at: 1 } as Message] };
  function Chat() {
    const { dispatch } = useStore();
    useLayoutEffect(() => {
      dispatch({ type: "hydrate", bots: [saved], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    }, [dispatch]);
    return createElement(BotChat, { bot: saved });
  }
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (!path.startsWith("/api/t3/screen?")) return Response.json({});
    return failure === "engine" ? Response.json({ error: "Chat engine unavailable" }, { status: 502 })
      : Response.json({ url: "/api/t3/screen/one/native%3Aone/", threadId: "native:one" });
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Chat))));
    await act(async () => vi.dynamicImportSettled());
    // The window shows a refusal page, which has none of the chat's own elements.
    if (failure === "page") {
      const frame = host.querySelector("iframe")!;
      vi.spyOn(frame, "src", "set").mockImplementation(() => {});
      for (let i = 0; i < 3; i++) await act(async () => { frame.dispatchEvent(new Event("load")); });
    }
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.textContent).toContain("Saved answer");
    expect(host.querySelector("textarea")).toBeTruthy();
    // Pages kept open behind this chat fill the third row and would push it below them.
    expect(host.querySelector("textarea")!.closest(".row-span-3")?.classList.contains("row-start-1")).toBe(true);
    if (failure === "page") expect(host.querySelector("[role=alert] button")?.textContent).toBe("Reload");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("opens a video link from the reply in the chat viewer", async () => {
  const desktop = vi.fn(async () => {});
  vi.stubGlobal("ogb", { openFile: desktop });
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!);
    await timeline(doc, '<a href="C:/work/clip.mp4">Video</a>');
    await act(async () => doc.querySelector("a")!.click());
    expect(document.querySelector("video")?.getAttribute("src")).toBe("/api/threads/wink/linked-file?path=C%3A%2Fwork%2Fclip.mp4");
    expect(desktop).not.toHaveBeenCalled();
  } finally { await chat.unmount(); }
});

it("keeps links, new windows and client-side routing in the assigned thread", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    const navigation = new EventTarget();
    Object.defineProperty(doc.defaultView, "navigation", { value: navigation });
    const open = vi.fn();
    vi.stubGlobal("open", open);
    stayInThread(doc, "wink");
    doc.body.innerHTML = '<a href="https://example.com/page"><b>Site</b></a><a href="file:///C:/work/notes.docx"><i>File</i></a>' +
      '<a href="/other" target="_blank"><span>Other thread</span></a>';
    const site = (button: number, type = "click") => doc.querySelector("b")!
      .dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button }));
    expect(site(0)).toBe(false);
    expect(open.mock.calls).toEqual([["https://example.com/page", "_blank", "noopener,noreferrer"]]);
    site(2, "auxclick");
    expect(open).toHaveBeenCalledTimes(1);
    const desktop = vi.fn(async () => {});
    vi.stubGlobal("ogb", { openFile: desktop });
    doc.querySelector("i")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(desktop).toHaveBeenCalledWith("C:/work/notes.docx");
    for (const type of ["click", "auxclick"]) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true });
      expect(doc.querySelector("span")!.dispatchEvent(event)).toBe(false);
    }
    const navigate = (url: string) => navigation.dispatchEvent(Object.assign(new Event("navigate", { cancelable: true }),
      { destination: { url } }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(navigate("/settings")).toBe(false);
    expect(navigate("/lab/other")).toBe(false);
    expect(navigate(doc.location.href)).toBe(true);
  } finally {
    frame.remove();
  }
});

it("shows what the bot posted since the last message, and keeps an unanswered question until it is answered", () => {
  // SAFETY: the list reads only the fields each row sets.
  const row = (id: string, rest: object) => ({ id, at: 1, role: "bot", kind: "text", ...rest }) as Message;
  const ask = (id: string, card = {}) => row(id, { kind: "options", card: { title: "", subtitle: "Ship it?", options: ["Yes"], askUser: true, ...card } });
  const key = row("key", { kind: "secret", secret: { requestKey: "k" } });
  const picture = (id: string) => row(id, { kind: "screen", image: "a.png" });
  const ids = (rows: Message[]) => shownCards(rows).map(item => item.id);
  expect(ids([picture("old"), key, row("me", { role: "user", text: "next" }), picture("new"), ask("question")])).toEqual(["key", "question"]);
  expect(ids([ask("done", { answered: "Yes" }), row("me", { role: "user", text: "Yes" })])).toEqual([]);
});

it("routes a new access pick to the bot setting only for an authorized thread and clears stale picks", async () => {
  const target = { environmentId: "lab", threadId: "native" };
  let authorized = true;
  let runtimeMode: string | null = "full-access";
  let change = () => {};
  const store = {
    getComposerDraft: () => ({ runtimeMode, prompt: "keep this" }),
    setRuntimeMode: (_: typeof target, mode: string | null) => { runtimeMode = mode; change(); },
  };
  const modules = {
    bw: { get: (atom: unknown) => atom, subscribe: () => () => {} },
    Di: { configValueAtom: () => ({}) }, Ai: { sessionStateAtom: () => "session" }, Pi: () => authorized,
    Fo: { getState: () => store, subscribe: (fn: () => void) => { change = fn; return () => {}; } },
    KS: { threadShellAtom: () => ({ id: "native" }) },
    XS: { setModelSelection: { label: "environment-data:commands:thread:set-model-selection" } },
  };
  const setAuto = vi.fn();
  const off = await watchThread(target, document.location.href, () => {},
    { document, load: async () => modules, setAuto });
  try {
    expect(runtimeMode).toBeNull();
    expect(setAuto).not.toHaveBeenCalled();
    store.setRuntimeMode(target, "full-access");
    store.setRuntimeMode(target, "approval-required");
    store.setRuntimeMode(target, "auto");
    expect(setAuto.mock.calls).toEqual([[true], [false]]);
    authorized = false;
    store.setRuntimeMode(target, "full-access");
    expect(setAuto).toHaveBeenCalledTimes(2);
    expect(runtimeMode).toBeNull();
  } finally {
    off();
  }
});

it("mirrors an explicit draft, applies a header pick to this thread, and follows later native changes", async () => {
  const target = { environmentId: "lab", threadId: "native" };
  const instanceId = "codex";
  const selection = (model: string) => ({ instanceId, model });
  const thread = { id: target.threadId, modelSelection: selection("first") };
  const config = { providers: [{ instanceId, driver: "codex", enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: ["first", "second"].map(slug => ({ slug, name: slug, isCustom: false, capabilities: {} })) }] };
  let draft: ReturnType<typeof selection> | undefined = selection("second");
  const changed = new Set<() => void>();
  const notify = () => changed.forEach(callback => callback());
  function subscribe(callback: () => void) {
    changed.add(callback);
    callback();
    return () => changed.delete(callback);
  }
  const store = {
    getComposerDraft: () => draft && { modelSelectionExplicit: true, activeProvider: instanceId, modelSelectionByProvider: { codex: draft } },
    setModelSelection: (_: typeof target, pick: typeof thread.modelSelection) => { draft = pick; notify(); },
    releaseModelSelection: (_: typeof target, pick: typeof thread.modelSelection) => {
      if (pick === draft) draft = undefined;
      notify();
    },
  };
  const command = { label: "environment-data:commands:thread:set-model-selection" };
  const run = vi.fn(async (_registry, _command, { input }) => { thread.modelSelection = input.modelSelection; notify(); });
  type Atom = typeof config | typeof thread | "session";
  const modules = {
    bw: { get: (atom: Atom) => atom, subscribe: (_atom: Atom, callback: () => void) => subscribe(callback) },
    Di: { configValueAtom: () => config }, Ai: { sessionStateAtom: () => "session" }, Pi: () => true,
    Fo: { getState: () => store, subscribe }, wE: run,
    KS: { threadShellAtom: () => thread }, XS: { setModelSelection: command },
  };
  const shown: (ThreadPicker | undefined)[] = [];
  const off = await watchThread(target, document.location.href, picker => shown.push(picker),
    { document, load: async () => modules });
  expect(shown.at(-1)?.selection).toEqual(selection("second"));
  await shown.at(-1)!.choose(selection("first"));
  expect(run).toHaveBeenCalledWith(modules.bw, command, { environmentId: "lab", input: {
    threadId: "native", modelSelection: selection("first"),
  } });
  expect(shown.at(-1)?.selection).toEqual(thread.modelSelection);
  thread.modelSelection = selection("second");
  notify();
  expect(shown.at(-1)?.selection).toEqual(thread.modelSelection);
  off();
  expect(changed.size).toBe(0);
});

it.each(["", "Newer draft"])("opens an old unsent draft once with %j in the new composer", async current => {
  const saved = "Unsent <check> — 내일 확인";
  const id = "bot:one:wink";
  const other = { "bot:one:other": "elsewhere" };
  const original = { [id]: saved, ...other };
  localStorage.setItem("omb-drafts", JSON.stringify(original));
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!, "native", true, false);
    const box = doc.createElement("div");
    box.dataset.testid = "composer-editor";
    box.textContent = current;
    const insertContentAt = vi.fn((_range, nodes) => {
      box.textContent = nodes[0].text;
      return true;
    });
    Object.assign(box, { editor: {
      get isEmpty() { return !box.textContent; },
      commands: { insertContentAt },
    } });
    await act(async () => { doc.getElementById("root")!.replaceChildren(box); });
    expect(box.textContent).toBe(current || saved);
    // The page saves its box in its own words, so a copy kept here would come back after it was sent.
    expect(JSON.parse(localStorage.getItem("omb-drafts")!)).toEqual(current ? original : other);
    if (!current) expect(insertContentAt).toHaveBeenCalledWith({ from: 1, to: 1 }, [{ type: "text", text: saved }]);

    await act(async () => { box.textContent = ""; });
    expect(insertContentAt).toHaveBeenCalledTimes(current ? 0 : 1);
    expect(JSON.parse(localStorage.getItem("omb-drafts")!)).toEqual(current ? original : other);
  } finally {
    await chat.unmount();
    localStorage.removeItem("omb-drafts");
  }
});

it("moves the half-typed line into the replacement box after a rewind", async () => {
  let thread = "native";
  const chat = await renderScreen(() => Response.json({ url: "/api/t3/screen/one/" + thread + "/", threadId: thread }));
  try {
    const doc = await loadPage(chat.frame()!, thread, true, false);
    const text = "Still typing\nthis part";
    const { box } = draftBox(doc, text);
    Object.assign(box, { editor: { isEmpty: false, getText: () => box.textContent,
      commands: { clearContent: () => { box.textContent = ""; return true; } } } });
    await act(async () => { doc.getElementById("root")!.replaceChildren(box); });
    const first = chat.frame();
    thread = "edited";
    await act(async () => { doc.dispatchEvent(new Event("wink:rewind")); });
    expect(chat.frame()).not.toBe(first);
    const next = await loadPage(chat.frame()!, thread, true, false);
    const replacement = draftBox(next);
    await act(async () => { next.getElementById("root")!.replaceChildren(replacement.box); });
    expect(replacement.box.textContent).toBe(text);
    expect(replacement.insertContentAt).toHaveBeenCalledOnce();
    expect(storedDraft("bot:one:wink")).toBe("");
  } finally {
    await chat.unmount();
    localStorage.removeItem("omb-drafts");
  }
});

it.each([
  { box: "a box with a picture moves along", attachments: [{ id: "shot", name: "shot.png" }], moved: true },
  { box: "another window's plain text stays", attachments: [], moved: false },
])("after an edit elsewhere $box, before the new page starts", async ({ attachments, moved }) => {
  let thread = "native";
  const chat = await renderScreen(() => Response.json({ url: "/api/t3/screen/one/" + thread + "/", threadId: thread }));
  const boxes = "t3code:composer-drafts:v1", address = "wink:page-draft:bot:one:wink";
  try {
    const doc = await loadPage(chat.frame()!, thread, true, false);
    const from = localStorage.getItem(address)!, to = from.replace(thread, "edited");
    const save = (prompt: string) => localStorage.setItem(boxes, JSON.stringify({ version: 9, state: { draftsByThreadKey: { [from]: { prompt, attachments }, "other:chat": {} } } }));
    save("Look at");
    doc.defaultView!.addEventListener("beforeunload", () => save("Look at this"));
    thread = "edited";
    await act(async () => { doc.dispatchEvent(new Event("wink:rewind")); });
    expect(chat.frame()!.src).toContain("/edited/");
    expect(JSON.parse(localStorage.getItem(boxes)!).state.draftsByThreadKey).toEqual({ [moved ? to : from]: { prompt: "Look at this", attachments }, "other:chat": {} });
  } finally {
    await chat.unmount();
    localStorage.removeItem(boxes);
    localStorage.removeItem(address);
  }
});

it("restores only missing phone photos and drops the saved copy when the last pick is removed", async () => {
  const first = new File(["small"], "small.png");
  const second = new File(["large"], "large.png");
  let draft = { prompt: "caption", images: [{ id: "small", file: first }], files: [] };
  const addImages = vi.fn();
  const store = { getComposerDraft: () => draft, setPrompt: vi.fn(), addImages, clearComposerContent: vi.fn() };
  const doc = document.implementation.createHTMLDocument();
  Object.defineProperty(doc, "location", { value: new URL("/lab/native", location.href) });
  let changed!: () => void;
  doc.winkComposer = { getState: () => store, subscribe(save) { changed = save; return vi.fn(); } };
  const saved = vi.spyOn(localFiles, "pictures").mockResolvedValue([
    { id: "small", file: first, inline: true }, { id: "large", file: second, inline: true },
  ]);
  const drop = vi.spyOn(localFiles, "forgetPictures").mockImplementation(() => {});
  const preview = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:photo");
  const stop = keepPageFiles(doc, vi.fn());
  try {
    await Promise.resolve();
    expect(addImages).toHaveBeenCalledWith("lab:native", [expect.objectContaining({ id: "large", file: second })], { allowDuplicates: true });
    expect(store.setPrompt).toHaveBeenCalledWith("lab:native", "![large.png](t3-context://v1/image/image_large) caption");
    draft = { ...draft, prompt: draft.prompt + "!" };
    changed();
    expect(saved).toHaveBeenCalledTimes(1);
    draft = { ...draft, images: [] };
    changed();
    expect(drop).toHaveBeenCalledWith("draft:lab:native");
  } finally {
    stop?.();
    saved.mockRestore();
    drop.mockRestore();
    preview.mockRestore();
  }
});

it.each(["photo.png", "file.pdf"])("keeps a phone attachment until the offline send is saved once (%s)", async name => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {},
  }));
  const chat = await renderScreen();
  const file = new File(["bytes"], name);
  const pick = { id: "pick", file };
  const image = name.endsWith(".png");
  const draft = { prompt: "caption", images: image ? [pick] : [], files: image ? [] : [pick] };
  const clear = vi.fn();
  let finish!: () => void;
  const save = vi.spyOn(localFiles, "pictures").mockImplementation(id => id.startsWith("draft:") ? Promise.resolve([]) : new Promise(resolve => { finish = () => resolve([]); }));
  try {
    const doc = await loadPage(chat.frame()!, "native", true, false);
    const form = doc.createElement("form");
    form.dataset.chatComposerForm = "";
    form.onsubmit = event => event.preventDefault();
    const { box } = draftBox(doc, draft.prompt);
    Object.assign(box, { editor: { isEmpty: false, getText: () => draft.prompt, commands: { clearContent: vi.fn() } } });
    const button = doc.createElement("button");
    button.type = "submit";
    form.append(box, button);
    const store = { getComposerDraft: () => draft, clearComposerContent: clear };
    Object.assign(doc, { winkComposer: { getState: () => store, subscribe: () => () => {} } });
    doc.documentElement.dataset.winkDisconnected = "true";
    await act(async () => {
      doc.dispatchEvent(new Event("wink:connection"));
      doc.getElementById("root")!.append(form);
    });
    save.mockClear();
    await act(async () => { button.click(); button.click(); });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][1]?.[0].file).toBe(file);
    expect(clear).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(clear).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledWith("lab:native");
    expect(unconfirmedSends().map(({ send }) => send.text)).toEqual(["caption"]);
  } finally {
    await chat.unmount();
    save.mockRestore();
    for (const { draftId, send } of unconfirmedSends()) confirmUnconfirmedSend(draftId, send.sendId);
  }
});

function draftBox(doc: Document, text = "") {
  const box = doc.createElement("div");
  box.dataset.testid = "composer-editor";
  box.textContent = text;
  const pasted: File[] = [];
  box.addEventListener("paste", event => {
    event.preventDefault();
    pasted.push(...event.clipboardData!.files);
  });
  const insertContentAt = vi.fn((_range, nodes: { text?: string }[]) => {
    box.textContent = nodes.map(node => node.text ?? "").join("");
    return true;
  });
  Object.assign(box, { editor: { get isEmpty() { return !box.textContent; }, commands: { insertContentAt } } });
  return { box, pasted, insertContentAt };
}

it.each(["before", "after"])("leaves an unsent message with a picked name and a long paste in the older box when picked %s opening", async when => {
  const texts = { "bot:one:wink": { text: "@Two look", mentionIds: ["two"] } };
  const attached = { "bot:one:wink": [{ kind: "paste", id: "c", text: "line one", size: 8, lines: 1 }] };
  const plain = { "bot:one:wink": texts["bot:one:wink"].text };
  localStorage.setItem("omb-drafts", JSON.stringify(when === "before" ? texts : plain));
  localStorage.setItem("omb-draft-attachments", JSON.stringify(attached));
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!, "native", true, false);
    if (when === "after") localStorage.setItem("omb-drafts", JSON.stringify(texts));
    const { box, insertContentAt } = draftBox(doc);
    await act(async () => { doc.getElementById("root")!.replaceChildren(box); });
    expect(insertContentAt).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("omb-drafts")!)).toEqual(texts);
    expect(JSON.parse(localStorage.getItem("omb-draft-attachments")!)).toEqual(attached);
  } finally {
    await chat.unmount();
    localStorage.removeItem("omb-drafts");
    localStorage.removeItem("omb-draft-attachments");
  }
});

const leftover = { id: "f", sendId: "lost", text: "Never went out", requestText: "Never went out", threadId: "wink" };
it.each([
  { name: "a quote before typing", keys: { "omb-reply-drafts": { wink: "asked" } }, box: "> Which one, A or B?\n\n" },
  { name: "a reply with its quote", keys: { "omb-drafts": { "bot:one:wink": "Do that one" }, "omb-reply-drafts": { wink: "asked" } },
    box: "> Which one, A or B?\n\nDo that one" },
  { name: "a reply with a long paste", keys: { "omb-drafts": { "bot:one:wink": "Do that one" }, "omb-reply-drafts": { wink: "asked" },
    "omb-draft-attachments": { "bot:one:wink": [{ kind: "paste", id: "c", text: "line one", size: 8, lines: 1 }] } },
    box: "> Which one, A or B?\n\nDo that one\n\nline one" },
  { name: "a picked name", keys: { "omb-drafts": { "bot:one:wink": { text: "@Two look", mentionIds: ["two"] } } }, box: "@Two look" },
  { name: "a message that failed to send", keys: { "omb-drafts": { "bot:one:wink": "Try again" }, "omb-draft-send-ids": { "bot:one:wink": "lost" } }, box: "Try again" },
  { name: "a message that arrived after all", keys: { "omb-drafts": { "bot:one:wink": "Got there" }, "omb-draft-send-ids": { "bot:one:wink": "landed" } }, box: "" },
  { name: "a failed message above newer words", keys: { "omb-drafts": { "bot:one:wink": "And this" },
    "omb-failed-sends": { "bot:one:wink": [leftover, { ...leftover, id: "g", sendId: "landed" }] } }, box: "Never went out\n\nAnd this" },
  { name: "a failed message with a tag among its words", keys: { "omb-failed-sends": { "bot:one:wink": [
    { ...leftover, text: 'What is <attached-file path="a.md" />?', requestText: 'What is <attached-file path="a.md" />?' }] } }, box: 'What is <attached-file path="a.md" />?' },
  { name: "a failed message with its long paste", keys: { "omb-failed-sends": { "bot:one:wink": [
    { ...leftover, requestText: 'Never went out\n\n<pasted-text index="1">\nline one\n</pasted-text>' }] } }, box: "Never went out\n\nline one" },
  { name: "a failed reply with its quote", keys: { "omb-failed-sends": { "bot:one:wink": [{ ...leftover, replyToId: "asked" }] } },
    box: "> Which one, A or B?\n\nNever went out" },
])("moves $name from an older version into the box", async ({ keys, box: words }) => {
  for (const [key, value] of Object.entries(keys)) localStorage.setItem(key, JSON.stringify(value));
  const messages: Message[] = [
    { id: "asked", at: 1, role: "bot", kind: "text", text: "Which one, A or B?\nA is faster." },
    { id: "sent", at: 2, role: "user", kind: "text", text: "Got there", sendId: "landed" },
  ];
  const chat = await renderScreen(screenResponse, { ...bot, messages });
  try {
    const doc = await loadPage(chat.frame()!, "native", true, false);
    const { box } = draftBox(doc);
    await act(async () => { doc.getElementById("root")!.replaceChildren(box); });
    expect(box.textContent).toBe(words);
    if (!words) return;
    expect(storedDraft("bot:one:wink")).toBe("");
    expect(replyDraft("wink")).toBeUndefined();
    expect(failedComposerSends("bot:one:wink").map(send => send.id)).not.toContain("f");
  } finally {
    await chat.unmount();
    discardReplyDraft("bot:one:wink", "wink");
    for (const send of failedComposerSends("bot:one:wink")) forgetFailedComposerSend("bot:one:wink", send.id);
    for (const key of Object.keys(keys)) localStorage.removeItem(key);
  }
});

it.each(["", "Newer draft"])("brings a message typed while signed out, with its attachments, along after signing in to a box with %j", async current => {
  const id = "bot:one:wink";
  const picture = { kind: "image", id: "a", path: "C:\\home\\attachments\\shot-1.png", name: "shot.png", size: 2, mime: "image/png" } as const;
  const lost = { ...picture, id: "b", path: "C:\\home\\attachments\\gone-1.png", name: "gone.png" };
  const paste = { kind: "paste", id: "c", text: "line one\nline two\n", size: 18, lines: 2, at: 6 } as const;
  const file = { kind: "file", id: "d", path: "C:\\Work files\\plan (1).md", name: "plan (1).md", size: 4 } as const;
  const upload = { kind: "upload", id: "e", name: "film.mp4", size: 9, type: "video/mp4", lastModified: 1, sent: 0, state: "repick" };
  const texts = { [id]: "Check this", "bot:one:other": "elsewhere" };
  const attached = { [id]: [picture, lost, paste, file, upload] };
  localStorage.setItem("omb-drafts", JSON.stringify(texts));
  localStorage.setItem("omb-draft-attachments", JSON.stringify(attached));
  const account = (authenticated: boolean): InstanceInfo => ({ instanceId: "codex", driverKind: "codex", displayName: "Codex",
    snapshot: { state: "available", authenticated }, models: { default: "first", options: [] }, capabilities: {} });
  let signedIn = false;
  const chat = await renderScreen(() => signedIn ? screenResponse() : Response.json({ unavailable: true }), bot, [account(false)]);
  const answer = fetch;
  let answered!: () => void;
  const lastPicture = new Promise<void>(resolve => { answered = resolve; });
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/attachments/shot-1.png") return new Response("ok");
    if (path !== "/api/attachments/gone-1.png") return answer(path, init);
    answered();
    return new Response(null, { status: 404 });
  });
  try {
    await act(async () => vi.dynamicImportSettled());
    expect(chat.host.querySelector("textarea")?.value).toBe("Check this");
    signedIn = true;
    await chat.replaceAccounts([account(true)]);
    const doc = await loadPage(chat.frame()!, "native", true, false);
    const { box, pasted, insertContentAt } = draftBox(doc, current);
    await act(async () => { doc.getElementById("root")!.replaceChildren(box); });
    const stored = (key: string) => JSON.parse(localStorage.getItem(key)!);
    expect(insertContentAt).not.toHaveBeenCalled();
    expect([stored("omb-drafts"), stored("omb-draft-attachments")]).toEqual([texts, attached]);
    // A file needing reselection holds the whole draft until explicitly removed.
    const ready = [picture, lost, paste, file];
    await act(async () => { setDraftAttachments(localStorage, id, ready); });
    await act(() => lastPicture);
    if (current) {
      expect(box.textContent).toBe(current);
      expect(pasted).toEqual([]);
      expect([stored("omb-drafts"), stored("omb-draft-attachments")]).toEqual([texts, { [id]: ready }]);
      return;
    }
    const chip = (path: string, source: string) => [{ type: "composer-mention", attrs: { path, source } }, { type: "text", text: " " }];
    expect(insertContentAt.mock.calls).toEqual([[{ from: 1, to: 1 }, [
      { type: "text", text: "Check line one\nline two\nthis " },
      ...chip(lost.path, "[gone.png](C:%5Chome%5Cattachments%5Cgone-1.png)"),
      ...chip(file.path, "[plan (1).md](C:%5CWork%20files%5Cplan%20%281%29.md)"),
    ]]]);
    expect(pasted.map(({ name, type }) => [name, type])).toEqual([["shot.png", "image/png"]]);
    expect([stored("omb-drafts"), stored("omb-draft-attachments")]).toEqual([{ "bot:one:other": "elsewhere" }, {}]);
  } finally {
    await chat.unmount();
    localStorage.removeItem("omb-drafts");
    localStorage.removeItem("omb-draft-attachments");
  }
});

it("brings refused messages back with their picture, paste and files, above the words typed since", async () => {
  const id = "bot:one:wink";
  const files = ['<attached-image path="C:\\home\\attachments\\shot-1.png" />', '<attached-file path="C:\\Work files\\plan.md" name="plan.md" size="4" />'];
  const typedTag = 'What is <attached-file path="a.md" />?';
  localStorage.setItem("omb-failed-sends", JSON.stringify({ [id]: [
    { ...leftover, requestText: [leftover.text, ...files].join("\n\n") },
    { ...leftover, id: "g", sendId: "second", text: typedTag, requestText: typedTag },
    { ...leftover, id: "h", sendId: "third", text: "The log", requestText: 'The log\n\n<pasted-text index="1">\nline one\n</pasted-text>\n\n' + files[1].replaceAll("plan", "log") },
  ] }));
  localStorage.setItem("omb-drafts", JSON.stringify({ [id]: "And this" }));
  const chat = await renderScreen();
  const answer = fetch;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => path === "/api/attachments/shot-1.png"
    ? new Response("ok", { headers: { "content-type": "image/png" } }) : answer(path, init));
  try {
    const doc = await loadPage(chat.frame()!, "native", true, false);
    const { box, pasted, insertContentAt } = draftBox(doc);
    await act(async () => { doc.getElementById("root")!.replaceChildren(box); });
    await vi.waitFor(() => expect(insertContentAt).toHaveBeenCalledOnce());
    expect(insertContentAt.mock.calls[0][1]).toEqual([
      { type: "text", text: "Never went out\n\n" + typedTag + "\n\nThe log\n\nline one\n\nAnd this " },
      { type: "composer-mention", attrs: { path: "C:\\Work files\\plan.md", source: "[plan.md](C:%5CWork%20files%5Cplan.md)" } }, { type: "text", text: " " },
      { type: "composer-mention", attrs: { path: "C:\\Work files\\log.md", source: "[log.md](C:%5CWork%20files%5Clog.md)" } }, { type: "text", text: " " },
    ]);
    expect(pasted.map(({ name, type }) => [name, type])).toEqual([["shot-1.png", "image/png"]]);
    expect(failedComposerSends(id)).toEqual([]);
    expect(storedDraft(id)).toBe("");
  } finally {
    await chat.unmount();
    for (const send of failedComposerSends(id)) forgetFailedComposerSend(id, send.id);
    localStorage.removeItem("omb-drafts");
  }
});

it("waits for a file that is still uploading, then moves it along with its words", async () => {
  const id = "bot:one:wink";
  const file = { kind: "file", id: "film", path: "C:\\Work files\\film.mp4", name: "film.mp4", size: 4 };
  const upload = { kind: "upload", id: "film", name: "film.mp4", size: 4, type: "video/mp4", lastModified: 1, sent: 0, state: "uploading" };
  localStorage.setItem("omb-drafts", JSON.stringify({ [id]: "Review the file" }));
  localStorage.setItem("omb-draft-attachments", JSON.stringify({ [id]: [upload] }));
  let finish!: (done: { path: string; name: string; size: number; type: string }) => void;
  const sent = new Promise<Parameters<typeof finish>[0]>(resolve => { finish = resolve; });
  queueUpload("film", new File(["film"], "film.mp4"), undefined,
    () => localStorage.setItem("omb-draft-attachments", JSON.stringify({ [id]: [file] })), false, () => sent);
  const chat = await renderScreen();
  try {
    const doc = await loadPage(chat.frame()!, "native", true, false);
    const { box, insertContentAt } = draftBox(doc);
    await act(async () => { doc.getElementById("root")!.replaceChildren(box); });
    expect(insertContentAt).not.toHaveBeenCalled();
    expect(storedDraft(id)).toBe("Review the file");

    await act(async () => finish({ path: file.path, name: file.name, size: 4, type: "video/mp4" }));
    await vi.waitFor(() => expect(insertContentAt).toHaveBeenCalledOnce());
    expect(box.textContent).toBe("Review the file  ");
    expect(localStorage.getItem("omb-draft-attachments")).toBe("{}");
  } finally {
    dropUpload("film");
    await chat.unmount();
    localStorage.removeItem("omb-drafts");
    localStorage.removeItem("omb-draft-attachments");
  }
});

it("leaves out a picture another window removed while the draft moved", async () => {
  const id = "bot:one:wink";
  const picture = { kind: "image", id: "a", path: "C:\\home\\attachments\\shot-1.png", name: "shot.png", size: 2, mime: "image/png" };
  localStorage.setItem("omb-draft-attachments", JSON.stringify({ [id]: [picture] }));
  const chat = await renderScreen();
  const answer = fetch;
  let read!: (response: Response) => void;
  const reading = new Promise<Response>(resolve => { read = resolve; });
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => path === "/api/attachments/shot-1.png" ? reading : answer(path, init));
  try {
    const doc = await loadPage(chat.frame()!, "native", true, false);
    const { box, pasted } = draftBox(doc);
    await act(async () => { doc.getElementById("root")!.replaceChildren(box); });
    localStorage.setItem("omb-draft-attachments", "{}");
    await act(async () => read(new Response("ok")));
    expect(pasted).toEqual([]);
  } finally {
    await chat.unmount();
    localStorage.removeItem("omb-draft-attachments");
  }
});

it("opens a chat by itself once its engine passes another check, with the saved chat on screen until then", async () => {
  const saved = { ...bot, messages: [{ id: "old", role: "bot", kind: "text", text: "Saved answer", at: 1 } as Message] };
  let finish!: (page: Response) => void;
  const checked = new Promise<Response>(resolve => { finish = resolve; });
  const asked: string[] = [];
  const chat = await renderScreen(path => {
    asked.push(path);
    return path.endsWith("&recheck=1") ? checked : Response.json({ unavailable: true });
  }, saved);
  try {
    expect(chat.frame()).toBeNull();
    expect(chat.host.textContent).toContain("Saved answer");
    await act(async () => finish(screenResponse()));
    expect(chat.frame()).toBeTruthy();
    expect(asked).toEqual(["/api/t3/screen?botId=one&chatId=wink", "/api/t3/screen?botId=one&chatId=wink&recheck=1"]);
  } finally { await chat.unmount(); }
});

it.each([
  ["that has not answered yet", { state: "unavailable", reason: "The version check timed out.", cliMissing: false }, true],
  ["that answered after the engine's check", { state: "available", authenticated: true }, true],
  ["that is signed out", { state: "available", authenticated: false }, false],
  ["that is not installed", { state: "unavailable", reason: "`codex` was not found", cliMissing: true }, false],
] as const)("decides in the saved chat whether a message to an app %s can go out", async (_, snapshot, goes) => {
  const account: InstanceInfo = { instanceId: "codex", driverKind: "codex", displayName: "Codex", snapshot: { ...snapshot },
    models: { default: "first", options: [] }, capabilities: {} };
  const chat = await renderScreen(path => path.endsWith("&recheck=1") ? new Promise(() => {}) : Response.json({ unavailable: true }), bot, [account]);
  const posts: string[] = [];
  const answer = fetch;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init?.method === "POST" && path.endsWith("/messages")) posts.push(JSON.parse(String(init.body)).text);
    return answer(path, init);
  });
  try {
    await act(async () => vi.dynamicImportSettled());
    const input = chat.host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Hello");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(posts).toEqual(goes ? ["Hello"] : []);
    expect(input.value).toBe(goes ? "" : "Hello");
    expect(chat.host.textContent!.includes("Sign in again in Settings > Connections")).toBe(!goes);
  } finally { await chat.unmount(); }
});

it("keeps the page a check opened when an older request says there is none", async () => {
  const busy = { ...bot, busy: true };
  let late!: (page: Response) => void, opened!: (page: Response) => void, firsts = 0, checks = 0;
  const chat = await renderScreen(path => {
    if (path.endsWith("&recheck=1")) return ++checks === 1 ? new Promise(() => {}) : new Promise(resolve => { opened = resolve; });
    return ++firsts === 1 ? Response.json({ unavailable: true }) : new Promise(resolve => { late = resolve; });
  }, busy);
  try {
    await chat.render({ ...busy, busy: false });
    expect([firsts, checks]).toEqual([2, 2]);
    await act(async () => opened(screenResponse()));
    expect(chat.frame()).toBeTruthy();
    await act(async () => late(Response.json({ unavailable: true })));
    expect(chat.frame()).toBeTruthy();
  } finally { await chat.unmount(); }
});

it("has the engine checked again each time the chat is opened, and never behind another chat", async () => {
  const peer = { ...bot, id: "two", threadId: "second", name: "Studio" };
  let checks = 0, ready = false;
  const chat = await renderScreen(path => {
    if (path.includes("botId=two")) return Response.json({ url: "/api/t3/screen/two/native/", threadId: "native" });
    if (path.endsWith("&recheck=1")) checks++;
    return ready ? screenResponse() : Response.json({ unavailable: true });
  }, bot, [], [peer]);
  try {
    expect(checks).toBe(1);
    await chat.render(peer);
    expect(checks).toBe(1);
    ready = true;
    await chat.render(bot);
    expect(checks).toBe(2);
    expect(chat.host.querySelector("iframe:not([inert])")?.getAttribute("src")).toBe("/api/t3/screen/one/native/");
  } finally { await chat.unmount(); }
});

it.each(["codex", "claude"])("opens a %s chat again as soon as an account it can use is signed in", async engine => {
  const account = (instanceId: string, authenticated: boolean): InstanceInfo => ({ instanceId, driverKind: engine, displayName: instanceId,
    accountOf: engine, accountMain: instanceId === engine, snapshot: { state: "available", authenticated },
    models: { default: "first", options: [] }, capabilities: {} });
  // Codex answers only from Main. Claude can use another account.
  const codex = engine === "codex";
  let ready = false;
  const chat = await renderScreen(() => ready ? screenResponse() : Response.json({ unavailable: true }),
    { ...bot, modelSelection: { instanceId: engine, model: "first" } }, [account(engine, false), account("second", codex)]);
  try {
    expect(chat.frame()).toBeNull();
    ready = true;
    await chat.replaceAccounts([account(engine, codex), account("second", true)]);
    expect(chat.frame()).toBeTruthy();
  } finally { await chat.unmount(); }
});

it("starts loading the rest of a long chat only when its page is usable", async () => {
  const chat = await renderScreen(screenResponse, { ...bot, hasMore: true });
  const sent = vi.spyOn(globalThis, "fetch");
  const starts = () => sent.mock.calls.filter(([url]) => String(url).includes("/prewarm?history="));
  try {
    const doc = await loadPage(chat.frame()!, "native", true, false);
    expect(starts()).toHaveLength(0);
    await timeline(doc, composer);
    expect(starts()).toHaveLength(1);
    expect(starts()[0][0]).toBe(`/api/t3/bots/one/prewarm?history=${encodeURIComponent(bot.threadId)}`);
    await timeline(doc, emptyTimeline);
    expect(starts()).toHaveLength(1);
  } finally {
    sent.mockRestore();
    await chat.unmount();
  }
});
