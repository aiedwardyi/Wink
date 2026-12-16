// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot, type Message } from "@/state/store";
import { createHash } from "node:crypto";
import { frameTransform, toHostPoint } from "./select-handles";
import T3Screen from "./T3Screen";
import { HOLD_MS, QUICK_REACTIONS, contextClickKind, clampPoint } from "./MessageMenu";

vi.hoisted(() => { document.documentElement.dataset.winkChat = "new"; });
afterAll(() => { delete document.documentElement.dataset.winkChat; });

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const baseBot: Bot = {
  id: "bot-1",
  threadId: "thread-1",
  name: "Notebook",
  title: "",
  description: "",
  notifications: false,
  color: "blue",
  unread: false,
  modelSelection: { instanceId: "codex", model: "first" },
  messages: [],
};

const savedUser: Message = { id: "u1", at: 1, role: "user", kind: "text", text: "Can you check Monday hours?" };
const savedReply: Message = { id: "b1", at: 2, role: "bot", kind: "text", text: "Closed on Mondays." };

const liveThreadId = "native:thread-1";
const liveUserDomId = "live-user-msg-1";
const liveBotDomId = "live-bot-msg-1";
const savedId = (id: string) => createHash("sha256").update(JSON.stringify([liveThreadId, id])).digest("hex");
const liveUserWinkId = savedId(liveUserDomId);
const liveBotWinkId = savedId(liveBotDomId);

const liveUser: Message = { id: liveUserWinkId, at: 3, role: "user", kind: "text", text: "What about Tuesday?" };
const liveReply: Message = { id: liveBotWinkId, at: 4, role: "bot", kind: "text", text: "Open 8 to 4." };

function botWith(messages: Message[], extra: Partial<Bot> = {}): Bot {
  return { ...baseBot, messages, ...extra };
}

function stubClipboard() {
  const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return writeText;
}

function stubTouchScreen(coarse = true) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: coarse && query === "(pointer: coarse)",
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
}

function makeFrameHtml(options: {
  separateMeta?: boolean;
  includeStreaming?: boolean;
} = {}) {
  const botMeta = (copyLabel = "Copy message", reply = true) => `
    <div class="meta">
      <button type="button" aria-label="${copyLabel}"><svg class="lucide-copy"></svg></button>
      ${reply ? '<button type="button" aria-label="Reply to this response"><svg class="lucide-reply"></svg></button>' : ""}
      <p>9:00 PM</p>
    </div>`;
  const assistantRow = (id: string, text: string, opts: { separateMeta?: boolean; streaming?: boolean } = {}) => `
    <div data-timeline-row-kind="message" data-message-id="${id}" data-message-role="assistant">
      <div class="relative">
        <h3 class="sr-only">Assistant</h3>
        <div data-thread-find-text="true">
          <div data-assistant-citation-source="${id}">
            <p>${text}</p>
            <pre><button type="button" aria-label="Copy code"><svg class="lucide-copy"></svg></button><code>const x = 1;</code></pre>
            <a href="https://example.com/docs">Docs</a>
            <span data-file-link="C:/work/notes.txt"><span>notes.txt</span></span>
            <img src="/photo.png" alt="photo" />
          </div>
        </div>
        ${!opts.separateMeta && !opts.streaming ? botMeta() : ""}
      </div>
    </div>
    ${opts.separateMeta && !opts.streaming ? `<div data-timeline-row-kind="assistant-meta" data-message-id="${id}">${botMeta()}</div>` : ""}`;
  const userRow = (id: string, text: string) => `
    <div data-timeline-row-kind="message" data-message-id="${id}" data-message-role="user">
      <div class="group flex flex-col items-end">
        <div data-user-message-bubble="">
          <h3 class="sr-only">You</h3>
          <div><div data-user-message-body="true"><p>${text}</p></div></div>
        </div>
        <div class="actions">
          <p>8:59 PM</p>
          <button type="button" aria-label="Copy message"><svg class="lucide-copy"></svg></button>
          <button type="button" aria-label="Copy prompt link"><svg class="lucide-link"></svg></button>
        </div>
      </div>
    </div>`;

  return `
    <div id="root">
      <div class="messages-timeline-scroll">
        ${userRow("saved-u1", savedUser.text!)}
        ${assistantRow("saved-b1", savedReply.text!, { separateMeta: options.separateMeta })}
        ${userRow(liveUserDomId, liveUser.text!)}
        ${assistantRow(liveBotDomId, liveReply.text!)}
        ${options.includeStreaming ? assistantRow("streaming-1", "Still typing...", { streaming: true }) : ""}
      </div>
      <div data-chat-composer-main-surface="">
        <div data-testid="composer-editor" contenteditable="true" tabindex="0"></div>
        <input type="text" value="search" />
        <textarea>draft</textarea>
        <select><option>one</option></select>
      </div>
    </div>`;
}

type Harness = {
  host: HTMLDivElement;
  doc: Document;
  frame: HTMLIFrameElement;
  patches: Pick<Bot, "pinnedMessageId">[];
  reactions: { threadId: string; messageId: string; emoji: string }[];
  flush: () => Promise<void>;
  render: (next: Bot, extra?: { bots?: Bot[]; hidden?: boolean }) => Promise<void>;
  unmount: () => Promise<void>;
  botState: () => Bot | undefined;
};

let activeHarness: Harness | null = null;

afterEach(async () => {
  await activeHarness?.unmount();
  activeHarness = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountFrame(options: {
  bot?: Bot;
  extraBots?: Bot[];
  html?: string;
  frameRect?: Partial<DOMRect>;
  hidden?: boolean;
} = {}): Promise<Harness> {
  const initialBot = options.bot ?? botWith([savedUser, savedReply, liveUser, liveReply]);
  const allBots = [initialBot, ...(options.extraBots ?? [])];
  const patches: Pick<Bot, "pinnedMessageId">[] = [];
  const reactions: { threadId: string; messageId: string; emoji: string }[] = [];
  let latestBots: Bot[] = allBots;
  let flush!: () => Promise<void>;

  vi.stubGlobal("EventSource", undefined);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path.startsWith("/api/t3/screen?botId=")) {
      const id = decodeURIComponent(path.split("/api/t3/screen?botId=")[1]!);
      const tId = id === initialBot.id ? liveThreadId : `native:${id}`;
      return Response.json({ url: `/api/t3/screen/${encodeURIComponent(id)}/${encodeURIComponent(tId)}/`, threadId: tId });
    }
    if (path === `/api/threads/${initialBot.threadId}/turns`) {
      return Response.json({ ids: ["u1", liveUser.id], at: [1, 2], words: ["Monday", "Tuesday"], media: [0, 0], first: "u1" });
    }
    if (path === `/api/bots/${initialBot.id}` && init?.method === "PATCH") {
      const change = JSON.parse(String(init.body));
      patches.push(change);
      return Response.json({ bot: { ...initialBot, ...change } });
    }
    if (path.includes("/calls?before=")) return Response.json([]);
    const reactMatch = /^\/api\/threads\/([^/]+)\/messages\/([^/]+)\/reactions$/.exec(path);
    if (reactMatch && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      reactions.push({ threadId: reactMatch[1]!, messageId: reactMatch[2]!, emoji: body.emoji });
      return Response.json({ message: { id: reactMatch[2], role: "bot", kind: "text", at: 2, text: "", reactions: [{ emoji: body.emoji, by: "user" }] } });
    }
    return Response.json({});
  }));

  function Probe() {
    const { state, flushBotPatches } = useStore();
    flush = () => flushBotPatches(initialBot.id);
    latestBots = state.bots;
    return null;
  }

  function Shell({ current, hydrated, hidden }: { current: Bot; hydrated: Bot[]; hidden?: boolean }) {
    const { state, dispatch } = useStore();
    const live = state.bots.find((b) => b.id === current.id) ?? current;
    useLayoutEffect(() => {
      dispatch({ type: "hydrate", bots: hydrated, groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    }, [dispatch]);
    return createElement(T3Screen, { bot: live, hidden });
  }

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  const draw = (current: Bot, hydrated = allBots, hidden = options.hidden) =>
    createElement(
      I18nProvider,
      null,
      createElement(StoreProvider, null, createElement(Shell, { current, hydrated, hidden }), createElement(Probe)),
    );

  await act(async () => { root.render(draw(initialBot)); });
  const frame = host.querySelector<HTMLIFrameElement>(`iframe[data-t3-screen="${initialBot.id}"]`)!;
  expect(frame).toBeTruthy();

  // Give the frame a real cross-realm Document (different Window / Element constructor).
  const backing = document.body.appendChild(document.createElement("iframe"));
  const doc = backing.contentDocument!;
  Object.defineProperty(doc, "location", { value: new URL(`/lab/${encodeURIComponent(liveThreadId)}`, location.href) });
  doc.documentElement.dataset.winkScreen = frame.getAttribute("src")!;
  Object.defineProperty(doc.defaultView!, "frameElement", { value: frame });
  Object.defineProperty(frame, "contentDocument", { value: doc });
  if (options.frameRect) {
    const rect = DOMRect.fromRect({ x: 0, y: 0, width: 800, height: 600, ...options.frameRect });
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(rect);
    Object.defineProperty(frame, "clientWidth", { configurable: true, value: rect.width });
    Object.defineProperty(frame, "clientHeight", { configurable: true, value: rect.height });
  }

  doc.body.innerHTML = options.html ?? makeFrameHtml();

  const fonts = Object.getOwnPropertyDescriptor(document, "fonts");
  Object.defineProperty(document, "fonts", { configurable: true, value: new Set() });
  try {
    await act(async () => { frame.dispatchEvent(new Event("load")); });
  } finally {
    if (fonts) Object.defineProperty(document, "fonts", fonts);
    else Reflect.deleteProperty(document, "fonts");
  }

  const harness: Harness = {
    host,
    doc,
    frame,
    flush: () => act(async () => { await flush(); }),
    patches,
    reactions,
    botState: () => latestBots.find((b) => b.id === initialBot.id),
    render: async (next, extra) => {
      await act(async () => {
        root.render(draw(next, extra?.bots ?? allBots, extra?.hidden ?? options.hidden));
      });
    },
    unmount: async () => {
      await act(async () => { root.unmount(); });
      backing.remove();
      host.remove();
    },
  };
  activeHarness = harness;
  return harness;
}

const rightClick = async (el: Element, x = 120, y = 140) => {
  const win = el.ownerDocument.defaultView!;
  const event = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y });
  await act(async () => { el.dispatchEvent(event); });
  return event;
};

const menu = () => document.querySelector<HTMLElement>("[data-message-menu]");
const selectionMenu = () => document.querySelector<HTMLElement>("[data-selection-menu]");
const menuItemLabels = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-message-menu] [role="menuitem"]:not([data-menu-expand]):not([data-menu-collapse])'))
    .map((el) => el.textContent?.trim());

function expectFork(messageId: string) {
  expect(fetch).toHaveBeenCalledWith(`/api/bots/${baseBot.id}/branches`, expect.objectContaining({
    method: "POST", body: JSON.stringify({ threadId: baseBot.threadId, action: "fork", messageId }),
  }));
}

describe("message hover actions", () => {
  const actions = "[data-message-hover-actions]";
  const fixture = () => makeFrameHtml({ separateMeta: true, includeStreaming: true })
    .replaceAll('class="meta"', 'class="flex tabular-nums transition-opacity"')
    .replaceAll('class="actions">', 'class="flex tabular-nums transition-opacity"><button aria-label="Edit from here"><svg class="lucide-pencil"></svg></button>')
    .replaceAll('class="sr-only">Assistant', 'class="sr-only" title="T3 Code">T3 Code')
    .replace("Closed on Mondays.", "Closed on Mondays. T3 Code")
    .replace('<div data-user-message-bubble', '<p data-user-message-attribution="t3code">Sent by T3 Code</p><div data-user-message-bubble');
  const enter = async (row: HTMLElement) => {
    await act(async () => { row.dispatchEvent(new row.ownerDocument.defaultView!.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
    return row.querySelector<HTMLElement>(actions);
  };
  const labels = (el: HTMLElement | null) => Array.from(el?.querySelectorAll("button") ?? [], button => button.title);

  it.each([
    ["text", "Check the opening time"],
    ["picture", '<attached-image path="C:/files/plan.png" />'],
    ["file", '<attached-file path="C:/files/plan.txt" name="plan.txt" size="23" />'],
  ])("quotes my %s from the menu and hover row without replacing the draft", async (_, text) => {
    const { doc } = await mountFrame({ bot: botWith([{ ...savedUser, text }]) });
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    row.querySelector(".actions")!.remove();
    const box = doc.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
    const insertContentAt = vi.fn(() => true);
    Object.assign(box, { editor: { commands: { insertContentAt } } });
    await rightClick(row);
    expect(menuItemLabels()).toEqual(["Pin message", "Reply", "Copy"]);
    await act(async () => document.querySelector<HTMLButtonElement>("[data-menu-reply]")!.click());
    const bar = await enter(row);
    expect(labels(bar)).toEqual(["Edit message", "Copy message", "Reply to message"]);
    await act(async () => bar!.querySelector<HTMLButtonElement>("[title='Reply to message']")!.click());
    expect(insertContentAt).toHaveBeenCalledTimes(2);
    expect(insertContentAt).toHaveBeenCalledWith({ from: 1, to: 1 }, [{ type: "text", text: "> " +
      (text.includes("attached-") ? text.includes("image") ? "plan.png" : "plan.txt" : text) + "\n\n" }]);
  });

  it("opens the other version even when only the selected prompt is loaded", async () => {
    const { doc } = await mountFrame();
    doc.winkRows = new Map([["saved-u1", { versions: ["original", "u1"] }]]);
    await act(async () => { doc.dispatchEvent(new Event("wink:rows")); });
    const controls = doc.querySelector<HTMLElement>("[data-message-versions]")!;
    expect(controls.textContent).toBe("2/2");
    const [previous, next] = controls.querySelectorAll("button");
    expect(next.disabled).toBe(true);
    await act(async () => previous.click());
    expect(fetch).toHaveBeenCalledWith(`/api/bots/${baseBot.id}/active-branch`, expect.objectContaining({
      body: JSON.stringify({ messageId: "original" }),
    }));
  });

  it("edits a saved prompt in place when the page has no edit button", async () => {
    const { doc } = await mountFrame();
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    const edit = (await enter(row))!.querySelector<HTMLButtonElement>("[title='Edit message']");
    expect(edit).toBeTruthy();
    await act(async () => edit!.click());
    expect(row.querySelector("textarea")?.value).toBe(savedUser.text);
    const send = Array.from(row.querySelectorAll("button")).find(button => button.textContent === "Send")!;
    await act(async () => send.click());
    expect(fetch).toHaveBeenCalledWith(`/api/bots/${baseBot.id}/messages/u1/edit`, expect.objectContaining({
      body: JSON.stringify({ text: savedUser.text }),
    }));
  });

  it("offers regeneration only for the last reply with a prompt while idle", async () => {
    const { doc } = await mountFrame();
    const old = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    expect(labels(await enter(old))).not.toContain("Regenerate response");
    const row = doc.querySelector<HTMLElement>(`[data-message-id="${liveBotDomId}"]`)!;
    expect(labels(await enter(row))).toEqual(["More reactions", "Copy message", "Regenerate response", "Reply to message"]);
    await act(async () => row.querySelector<HTMLButtonElement>("[title='Regenerate response']")!.click());
    expect(fetch).toHaveBeenCalledWith(`/api/bots/${baseBot.id}/messages/${liveUser.id}/edit`, expect.objectContaining({
      body: JSON.stringify({ text: liveUser.text }),
    }));
  });

  it.each(["loaded", "live"])("uses the saved id for reactions, pin, jump and fork on a %s automatic reply", async when => {
    const { doc, reactions, patches, flush } = await mountFrame();
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const key = "message:provider:answer:text:0";
    row.dataset.messageId = key;
    if (when === "live") expect(labels(await enter(row))).not.toContain("More reactions");
    doc.winkRows = new Map([[key, { id: savedReply.id }]]);
    await act(async () => { doc.dispatchEvent(new Event("wink:rows")); });
    expect(labels(await enter(row))).toContain("More reactions");
    await rightClick(row.querySelector("code")!);
    expect(menuItemLabels()).toEqual(["Pin message", "Reply", "Fork from here", "Copy"]);
    await act(async () => document.querySelector<HTMLButtonElement>("[data-menu-reaction]")!.click());
    expect(reactions[0].messageId).toBe(savedReply.id);
    expect(row.querySelector("[data-message-reactions]")).toBeTruthy();
    await rightClick(row);
    await act(async () => document.querySelector<HTMLButtonElement>("[data-menu-pin]")!.click());
    await flush();
    expect(patches).toEqual([{ pinnedMessageId: savedReply.id }]);
    row.scrollIntoView = vi.fn();
    await act(async () => Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes(savedReply.text!))!.click());
    expect(row.scrollIntoView).toHaveBeenCalled();
    await rightClick(row);
    await act(async () => Array.from(menu()!.querySelectorAll("button")).find(button => button.textContent === "Fork from here")!.click());
    expectFork(savedReply.id);
  });

  it("treats a teammate's incoming prompt as theirs", async () => {
    const from = { botId: "other", name: "Teammate", color: baseBot.color };
    const { doc } = await mountFrame({ bot: botWith([{ ...savedUser, from }]) });
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    expect(labels(await enter(row))).toEqual(["More reactions", "Copy message", "Reply to message"]);
    await rightClick(row);
    expect(menuItemLabels()).toEqual(["Pin message", "Reply", "Copy"]);
    expect(menu()!.querySelectorAll("[data-menu-reaction]")).toHaveLength(6);
  });

  it("keeps an ambiguous peer quote copyable without reacting to its question", async () => {
    const html = makeFrameHtml().replace('<div class="messages-timeline-scroll">', `<div class="messages-timeline-scroll">
      <div data-timeline-row-kind="sent-message" data-timeline-row-id="ask"><div><div data-assistant-citation-source="ask">
        <p>Second?</p><blockquote><p>ok</p></blockquote>
      </div><button aria-label="Reply to this response"></button></div></div>`);
    const ask: Message = { ...savedReply, id: "question", kind: "activity", text: "Second?" };
    const write = stubClipboard();
    const { doc } = await mountFrame({ html, bot: botWith([ask]) });
    Object.assign(doc, { winkRows: new Map([["ask", { id: ask.id, peer: true }]]) });
    await act(async () => { doc.dispatchEvent(new Event("wink:rows")); });
    const quote = doc.querySelector<HTMLElement>('[data-timeline-row-id="ask"] blockquote p')!;
    await enter(quote);
    expect(labels(doc.querySelector(actions))).toEqual(["Copy message"]);
    expect((await rightClick(quote)).defaultPrevented).toBe(true);
    expect(menuItemLabels()).toEqual(["Copy"]);
    expect(document.querySelector("[data-menu-reaction]")).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-message-menu] [role="menuitem"]')!.click());
    expect(write).toHaveBeenCalledWith("ok");
  });

  it("keeps sent asks and quoted answers separate and leaves pictures and work alone", async () => {
    const html = makeFrameHtml().replace('<div class="messages-timeline-scroll">', `<div class="messages-timeline-scroll">
      <div data-timeline-row-kind="sent-message" data-timeline-row-id="ask"><div><div data-assistant-citation-source="ask">
        <p><strong>@Teammate</strong> Which day?</p><blockquote><p>Friday</p></blockquote>
      </div></div></div>
      <div data-timeline-row-kind="sent-message" data-timeline-row-id="picture"><div><div data-assistant-citation-source="picture">Photo</div></div></div>
      <div data-timeline-row-kind="work" data-timeline-row-id="step"><div>Reading</div></div>`);
    const ask: Message = { ...savedReply, id: "question", kind: "activity", text: "Which day?" };
    const answer: Message = { ...ask, id: "answer", text: "Friday" };
    const { doc, reactions } = await mountFrame({ html, bot: botWith([ask, answer]) });
    Object.assign(doc, { winkRows: new Map([["ask", { id: ask.id, peer: true, reply: answer.id }]]) });
    await act(async () => { doc.dispatchEvent(new Event("wink:rows")); });
    for (const [selector, message] of [["p", ask], ["blockquote p", answer]] as const) {
      const el = doc.querySelector<HTMLElement>('[data-timeline-row-id="ask"] ' + selector)!;
      await enter(el);
      expect(labels(doc.querySelector(actions))).toEqual(["More reactions", "Copy message"]);
      expect((await rightClick(el)).defaultPrevented).toBe(true);
      expect(menuItemLabels()).toEqual(["Copy"]);
      await act(async () => document.querySelector<HTMLButtonElement>("[data-menu-reaction]")!.click());
      expect(reactions.at(-1)?.messageId).toBe(message.id);
    }
    for (const key of ["picture", "step"]) {
      expect((await rightClick(doc.querySelector(`[data-timeline-row-id="${key}"]`)!)).defaultPrevented).toBe(false);
    }
  });

  it("tracks Reply in a late, replaced, disabled or unmounted footer without moving the pointer", async () => {
    const { doc } = await mountFrame({ html: fixture() });
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const footer = doc.querySelector<HTMLElement>('[data-timeline-row-kind="assistant-meta"]')!;
    const original = footer.querySelector<HTMLButtonElement>('[aria-label^="Reply"]')!;
    const oldClick = vi.fn(), newClick = vi.fn();
    original.onclick = oldClick;
    footer.remove();
    const reply = () => row.querySelector<HTMLButtonElement>('[title="Reply to message"]');
    await enter(row);
    expect(reply()).toBeNull();
    await act(async () => { row.after(footer); });
    await vi.waitFor(() => expect(reply()).toBeTruthy());
    const replacement = doc.createElement("button");
    replacement.setAttribute("aria-label", original.getAttribute("aria-label")!);
    replacement.onclick = newClick;
    await act(async () => {
      original.replaceWith(replacement);
      reply()!.click();
    });
    expect(newClick).toHaveBeenCalledOnce();
    expect(oldClick).not.toHaveBeenCalled();
    await act(async () => { replacement.disabled = true; });
    await vi.waitFor(() => expect(reply()).toBeNull());
    await act(async () => { replacement.disabled = false; });
    await vi.waitFor(() => expect(reply()).toBeTruthy());
    await act(async () => { footer.remove(); });
    await vi.waitFor(() => expect(reply()).toBeNull());
  });

  it("uses the original icons and order, omitting unsupported actions and edits during work", async () => {
    const { doc } = await mountFrame({ html: fixture() });
    const user = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    const reply = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const rail = await enter(reply);
    expect(rail?.querySelectorAll('svg[width="14"][height="14"]')).toHaveLength(3);
    expect(rail?.querySelector("button:first-child svg, [data-reaction-bar] svg")?.classList.contains("lucide-smile-plus")).toBe(true);
    expect(rail?.querySelector(".lucide-message-square-reply")).toBeTruthy();
    expect(labels(await enter(user))).toEqual(["Edit message", "Copy message", "Reply to message"]);
    expect(labels(rail)).toEqual(["More reactions", "Copy message", "Reply to message"]);
  });

  it("waits until the bot is idle before offering Edit", async () => {
    const { doc } = await mountFrame({ html: fixture(), bot: botWith([savedUser, savedReply], { busy: true }) });
    const user = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    expect(labels(await enter(user))).toEqual(["Copy message", "Reply to message"]);
  });

  it("copies only the requested text, calls the page edit and separate reply, and persists the chosen mark", async () => {
    const write = stubClipboard();
    const { doc, reactions } = await mountFrame({ html: fixture() });
    const user = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    const reply = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const edit = vi.fn(), quote = vi.fn();
    user.querySelector("button")!.onclick = edit;
    Object.defineProperty(doc.defaultView!.navigator, "clipboard", { configurable: true, value: { writeText: write } });
    user.querySelector<HTMLButtonElement>('[aria-label="Copy message"]')!.onclick = () => { void write(savedUser.text!); };
    doc.querySelector<HTMLButtonElement>('[data-timeline-row-kind="assistant-meta"] [aria-label^="Reply"]')!.onclick = quote;
    const userBar = await enter(user);
    expect(userBar).toBeTruthy();
    await act(async () => { userBar!.querySelectorAll("button").forEach(button => button.click()); });
    expect(edit).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(savedUser.text);
    const rail = await enter(reply);
    await act(async () => { rail!.querySelectorAll("button")[2].click(); });
    expect(quote).toHaveBeenCalledOnce();
    await act(async () => { rail!.querySelector("button")!.click(); });
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-reaction-picker] button")!.click(); });
    expect(reactions).toEqual([expect.objectContaining({ messageId: "b1", threadId: baseBot.threadId })]);
    expect(reply.querySelector("[data-message-reactions]")).toBeTruthy();
  });

  it("keeps help links inside messages when the page adds them", async () => {
    const { doc } = await mountFrame({ html: fixture() });
    const targets = ["[data-user-message-body]", "[data-assistant-citation-source]"];
    await act(async () => {
      for (const target of targets) {
        doc.querySelector(target)!.insertAdjacentHTML("beforeend", '<a href="https://t3.codes/help">Help</a>');
      }
    });
    expect(doc.querySelectorAll('a[href="https://t3.codes/help"]')).toHaveLength(2);
  });

  it("shows a copy check only after a clipboard method succeeds", async () => {
    const write = stubClipboard();
    const { doc } = await mountFrame({ html: fixture() });
    doc.querySelector('[data-timeline-row-kind="assistant-meta"] [aria-label="Copy message"]')!.remove();
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const button = (await enter(row))!.querySelector<HTMLButtonElement>('[title="Copy message"]')!;
    const fallback = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const original = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });
    try {
      write.mockRejectedValue(new Error("denied"));
      await act(async () => button.click());
      expect(fallback).toHaveBeenCalledWith("copy");
      expect(button.querySelector(".text-success")).toBeNull();
      await act(async () => button.click());
      expect(button.querySelector(".text-success")).toBeTruthy();
    } finally {
      if (original) Object.defineProperty(document, "execCommand", original);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("waits for the page to confirm a delegated copy", async () => {
    const { doc } = await mountFrame({ html: fixture() });
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    Object.defineProperty(doc.defaultView!.navigator, "clipboard", { configurable: true, value: { writeText: vi.fn() } });
    const native = row.querySelector<HTMLButtonElement>('[aria-label="Copy message"]')!;
    const click = vi.fn();
    native.onclick = click;
    const button = (await enter(row))!.querySelector<HTMLButtonElement>('[title="Copy message"]')!;
    await act(async () => button.click());
    expect(click).toHaveBeenCalledOnce();
    expect(button.querySelector(".text-success")).toBeNull();
    await act(async () => {
      native.disabled = true;
      native.innerHTML = '<svg class="lucide-check"></svg>';
    });
    expect(button.querySelector(".text-success")).toBeTruthy();
  });

  it("retires the native rows including detached, floating and automation controls without disabling code copy", async () => {
    const { doc } = await mountFrame({ html: fixture() });
    const bubble = doc.querySelector("[data-user-message-bubble]")!;
    await act(async () => {
      bubble.insertAdjacentHTML("beforeend", '<div class="absolute tabular-nums"><button aria-label="Copy prompt link"></button></div>');
      bubble.insertAdjacentHTML("beforeend", '<a href="https://app.t3.codes/new?prompt=test">Share</a>');
      bubble.parentElement!.insertAdjacentHTML("beforeend", '<div class="flex tabular-nums"><span>10:00</span><button aria-label="Copy prompt link"></button></div>');
    });
    for (const button of doc.querySelectorAll("button")) {
      if (button.closest("pre")) continue;
      expect(button.closest('[inert][aria-hidden="true"]')?.hasAttribute("hidden"), button.parentElement!.outerHTML).toBe(true);
    expect(bubble.querySelector("a[href]")).toBeNull();
    expect(doc.querySelector('a[href="https://example.com/docs"]')).toBeTruthy();
    }
    expect(doc.querySelector("pre button")!.closest("[inert]")).toBeNull();
  });

  it("gives the message a single short clock with the full date on focus", async () => {
    const { doc } = await mountFrame({ html: fixture() });
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    await enter(row);
    const clocks = row.querySelectorAll<HTMLButtonElement>("button.tabular-nums");
    expect(clocks).toHaveLength(1);
    expect(clocks[0].textContent).toMatch(/\d+:\d\d/);
    await act(async () => clocks[0].focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("1970");
  });

  it("names the bot in headings, attribution and tooltips without rewriting quoted words", async () => {
    const { doc } = await mountFrame({ html: fixture() });
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    expect(row.querySelector("h3")!.textContent).toBe("Notebook");
    expect(row.querySelector("h3")!.title).toBe("Notebook");
    expect(doc.querySelector("[data-user-message-attribution]")!.textContent).toBe("Sent by Notebook");
    expect(row.querySelector("[data-assistant-citation-source]")!.textContent).toContain("T3 Code");
    await act(async () => doc.body.insertAdjacentHTML("beforeend", '<div role="tooltip"><span>Sent by T3 Code</span></div>'));
    expect(doc.querySelector('[role="tooltip"]')!.textContent).toBe("Sent by Notebook");
  });

  it("provides a tab stop, returns focus from the picker and leaves touch to long press", async () => {
    stubTouchScreen(false);
    const { doc } = await mountFrame({ html: fixture(), frameRect: { x: 220, y: 70, width: 800, height: 600 } });
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const target = row.querySelector<HTMLElement>('[tabindex="0"]');
    expect(target).toBeTruthy();
    expect(target?.hasAttribute("data-workspace-keyboard-focus")).toBe(true);
    await act(async () => target!.focus());
    const trigger = row.querySelector<HTMLButtonElement>("[data-reaction-bar] button")!;
    await act(async () => { trigger.focus(); trigger.click(); });
    expect(document.querySelector("[data-reaction-picker]")).toBeTruthy();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(doc.activeElement).toBe(trigger);
  });

  it("keeps the focused action mounted when the mouse crosses another message", async () => {
    stubTouchScreen(false);
    const { doc } = await mountFrame({ html: fixture() });
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const next = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    await act(async () => row.querySelector<HTMLElement>('[tabindex="0"]')!.focus());
    const button = row.querySelector<HTMLButtonElement>(actions + " button")!;
    await act(async () => button.focus());
    expect(await enter(next)).toBeNull();
    expect(button.isConnected).toBe(true);
    expect(doc.activeElement).toBe(button);
    await act(async () => next.querySelector<HTMLElement>('[tabindex="0"]')!.focus());
    expect(next.querySelector(actions)).toBeTruthy();
  });

  it("keeps touch-only chats free of both action rows", async () => {
    stubTouchScreen();
    const { doc } = await mountFrame({ html: fixture() });
    const user = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    expect(await enter(user)).toBeNull();
    expect(user.querySelector("button")!.closest("[inert]")).toBeTruthy();
  });

  it("keeps the user's controls while the streaming answer adds rows", async () => {
    const html = fixture().replace('data-message-role="user">', 'data-message-role="user"><span aria-hidden="true"></span>');
    const { doc } = await mountFrame({ html });
    const user = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    const strip = await enter(user);
    expect(strip).toBeTruthy();
    const streaming = doc.querySelector('[data-message-id="streaming-1"]')!;
    await act(async () => {
      streaming.insertAdjacentHTML("afterend", '<div data-message-role="assistant" data-message-id="streaming-2"><div>More</div></div>');
    });
    expect(user.querySelector(actions)).toBe(strip);
  });

  it("shares one row, detaches it on recycling and never offers actions for a streaming answer", async () => {
    const { doc } = await mountFrame({ html: fixture() });
    for (const row of doc.querySelectorAll<HTMLElement>("[data-message-role]")) {
      await enter(row);
      if (row.dataset.messageId === "streaming-1") expect(row.querySelector(actions)).toBeNull();
      else {
        expect(doc.querySelectorAll(actions)).toHaveLength(1);
        expect(row.querySelector(actions)).toBeTruthy();
      }
    }
    const user = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    await enter(user);
    await act(async () => { user.dataset.messageId = "saved-new"; });
    expect(user.querySelector(actions)).toBeNull();
  });

  it.each(["astra", "astra-dark", "multiplexer"])("keeps %s placement and theme styling scoped to the frame", async skin => {
    const { doc } = await mountFrame({ html: fixture() });
    doc.documentElement.dataset.skin = skin;
    const user = doc.querySelector<HTMLElement>('[data-message-id="saved-u1"]')!;
    const rail = await enter(user);
    expect(rail?.classList.contains("right-0")).toBe(true);
    expect(rail?.classList.contains("transition-opacity")).toBe(true);
    expect(readFileSync("src/components/ChatFrameMenu.css", "utf8")).toContain("var(--color-ink-secondary)");
    expect(rail?.parentElement).toBe(user.firstElementChild);
  });
});

describe("Acceptance 1: right click on messages opens Wink MessageMenu with matching rows", () => {
  it("opens bot and user menus at the pointer with the exact working rows", async () => {
    const { doc } = await mountFrame({
      frameRect: { x: 260, y: 60, width: 900, height: 700 },
      html: makeFrameHtml({ includeStreaming: true }),
    });

    // Bot message (saved): reactions, Pin, Reply, Fork from here, Copy
    const botText = doc.querySelector('[data-message-id="saved-b1"] p')!;
    const botEvent = await rightClick(botText, 80, 90);
    expect(botEvent.defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
    expect(menu()!.style.left).toBe("340px");
    expect(menu()!.style.top).toBe("150px");
    expect(Array.from(document.querySelectorAll("[data-menu-reaction]")).map((el) => el.getAttribute("data-menu-reaction")))
      .toEqual([...QUICK_REACTIONS]);
    expect(menuItemLabels()).toEqual(["Pin message", "Reply", "Fork from here", "Copy"]);

    // Click Fork from here -> calls branches.fork with Wink id
    const forkBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-message-menu] [role="menuitem"]'))
      .find((b) => b.textContent?.trim() === "Fork from here")!;
    await act(async () => { forkBtn.click(); });
    expectFork("b1");
    expect(menu()).toBeNull();

    // My own message can be quoted too.
    const userText = doc.querySelector('[data-message-id="saved-u1"] p')!;
    const userEvent = await rightClick(userText, 50, 40);
    expect(userEvent.defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
    expect(document.querySelectorAll("[data-menu-reaction]")).toHaveLength(0);
    expect(menuItemLabels()).toEqual(["Pin message", "Reply", "Copy"]);

    // Streaming unsaved bot message: only Copy (no Pin, no Reply, no Reactions that would do nothing)
    const streamingText = doc.querySelector('[data-message-id="streaming-1"] p')!;
    await rightClick(streamingText, 60, 120);
    expect(menu()).not.toBeNull();
    expect(document.querySelectorAll("[data-menu-reaction]")).toHaveLength(0);
    expect(menuItemLabels()).toEqual(["Copy"]);
  });
});

describe("Acceptance 2: SelectionMenu on selected text and native menu preserved", () => {
  it("opens SelectionMenu on selected text and keeps native menu on links, images, inputs and message box", async () => {
    const writeText = stubClipboard();
    const { doc } = await mountFrame({ frameRect: { x: 200, y: 50, width: 900, height: 700 } });

    for (const selector of [
      'a[href="https://example.com/docs"]',
      '[data-file-link] span',
      'img[src="/photo.png"]',
      'input[type="text"]',
      "textarea",
      "select",
      '[data-testid="composer-editor"]',
    ]) {
      const target = doc.querySelector(selector)!;
      expect(contextClickKind(target, 10, 10, doc), selector).toBe("native");
      const ev = await rightClick(target, 10, 10);
      expect(ev.defaultPrevented, selector).toBe(false);
      expect(menu(), selector).toBeNull();
      expect(selectionMenu(), selector).toBeNull();
    }

    // Selected text inside a message opens SelectionMenu with Copy
    const p = doc.querySelector('[data-message-id="saved-b1"] p')!;
    const textNode = p.firstChild!;
    const start = textNode.textContent!.indexOf("Mondays");
    doc.getSelection()!.setBaseAndExtent(textNode, start, textNode, start + "Mondays".length);
    Object.assign(doc, { caretRangeFromPoint: () => ({ startContainer: textNode, startOffset: start + 2 }) });

    const selEvent = await rightClick(p, 75, 85);
    expect(selEvent.defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    expect(selectionMenu()).not.toBeNull();
    expect(selectionMenu()!.style.left).toBe("275px");
    expect(selectionMenu()!.style.top).toBe("135px");

    await act(async () => { selectionMenu()!.querySelector<HTMLButtonElement>("[data-menu-copy]")!.click(); });
    expect(writeText).toHaveBeenCalledWith("Mondays");
    expect(selectionMenu()).toBeNull();
  });
});

describe("Acceptance 3: phone long press, ContextMenu key, and Shift+F10", () => {
  it("keeps the phone menu open when leaving the composer shortens the chat, then closes on a real scroll", async () => {
    stubTouchScreen();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { doc } = await mountFrame({ frameRect: { width: 390, height: 844 } });
    const list = doc.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const editor = doc.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
    const text = list.querySelector('[data-message-id="saved-b1"] p')!;
    const win = doc.defaultView!;
    let height = 1042;
    Object.defineProperties(list, {
      clientHeight: { value: 648 },
      scrollHeight: { get: () => height },
    });
    list.scrollTop = 394;
    editor.focus();
    const hold = new win.Event("touchstart", { bubbles: true, cancelable: true });
    Object.defineProperty(hold, "touches", { value: [{ clientX: 100, clientY: 120 }] });
    text.dispatchEvent(hold);
    await act(async () => { vi.advanceTimersByTime(HOLD_MS); });
    expect(menu()).not.toBeNull();

    // Focus moves to the menu. The browser clamps the chat to its shorter range.
    height -= 4;
    list.scrollTop -= 4;
    await act(async () => { list.dispatchEvent(new win.Event("scroll")); });
    expect(menu()).not.toBeNull();
    text.dispatchEvent(new win.Event("touchend", { bubbles: true, cancelable: true }));

    // The same distance away from the bottom is a scroll by the reader.
    list.scrollTop -= 4;
    await act(async () => { list.dispatchEvent(new win.Event("scroll")); });
    expect(menu()).toBeNull();
  });

  it("opens MessageMenu with Select text on a phone hold and selects the held word inside the frame", async () => {
    const writeText = stubClipboard();
    stubTouchScreen(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { doc } = await mountFrame({ frameRect: { x: 0, y: 50, width: 360, height: 640 } });

    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const p = row.querySelector("p")!;
    const textNode = p.firstChild!;
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 10, y: 100, width: 300, height: 40 }));
    vi.spyOn(doc.querySelector("[data-assistant-citation-source]")!, "getBoundingClientRect")
      .mockReturnValue(DOMRect.fromRect({ x: 10, y: 100, width: 300, height: 40 }));
    Object.assign(doc, { caretRangeFromPoint: () => ({ startContainer: textNode, startOffset: 11 }) });

    const fireTouch = async (type: string, target: EventTarget, points: Array<[number, number]> = []) => {
      const touches = points.map(([clientX, clientY]) => ({ clientX, clientY }));
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", { value: touches });
      await act(async () => { target.dispatchEvent(event); });
      return event;
    };

    await fireTouch("touchstart", p, [[100, 120]]);
    await act(async () => { vi.advanceTimersByTime(499); });
    expect(menu()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(menu()).not.toBeNull();
    expect(menu()!.style.top).toBe("170px");
    expect(menuItemLabels()).toEqual(["Pin message", "Reply", "Fork from here", "Copy", "Select text"]);

    const lift = await fireTouch("touchend", p);
    expect(lift.defaultPrevented).toBe(true);

    // Clicking Select text enters select mode on the frame row and copies via handle Copy pill
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-menu-select]")!.click(); });
    expect(row.hasAttribute("data-select-mode")).toBe(true);
    expect(doc.defaultView!.getSelection()?.toString()).toBe("Mondays");
    const copyPill = document.querySelector<HTMLButtonElement>("[data-select-copy]")!;
    expect(copyPill).not.toBeNull();
    await act(async () => { copyPill.click(); });
    expect(writeText).toHaveBeenCalledWith("Mondays");
    expect(row.hasAttribute("data-select-mode")).toBe(false);
  });

  it("opens MessageMenu on ContextMenu key and Shift+F10 inside the frame", async () => {
    const { doc } = await mountFrame({ frameRect: { x: 100, y: 40, width: 800, height: 600 } });
    const win = doc.defaultView!;
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 20, y: 80, width: 200, height: 60 }));

    const key = async (target: Element, init: KeyboardEventInit) => {
      const ev = new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      await act(async () => { target.dispatchEvent(ev); });
      return ev;
    };

    expect((await key(row, { key: "ContextMenu" })).defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
    expect(menu()!.style.left).toBe("220px");
    expect(menu()!.style.top).toBe("150px");

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(menu()).toBeNull();

    expect((await key(row, { key: "F10", shiftKey: true })).defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();

    // Links keep native menu on ContextMenu key
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    const link = doc.querySelector('a[href="https://example.com/docs"]')!;
    expect((await key(link, { key: "ContextMenu" })).defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
  });
});

describe("Acceptance 4: Reply, Copy, Pin, and Reactions all work end-to-end", () => {
  it.each(["copy", "reply"])("rejects stale %s before the reused row's menu closes", async action => {
    const write = stubClipboard();
    const { doc } = await mountFrame();
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const clicked = vi.fn();
    row.querySelector(".meta")!.addEventListener("click", clicked);
    await rightClick(row.querySelector("p")!);
    const item = document.querySelector<HTMLButtonElement>(`[data-menu-${action}]`)!;
    await act(async () => {
      row.dataset.messageId = "saved-other";
      // The click can arrive before the mutation observer runs.
      item.click();
    });
    expect(clicked).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
  });

  it("closes the open menu when a different message takes the row", async () => {
    const { doc } = await mountFrame();
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    await rightClick(row.querySelector("p")!);
    expect(menu()).toBeTruthy();
    await act(async () => { row.dataset.messageId = "saved-other"; });
    expect(menu()).toBeNull();
  });

  it("Reply presses the page reply button (both inline and separate assistant-meta) and focuses composer", async () => {
    const { doc } = await mountFrame({ html: makeFrameHtml({ separateMeta: true }) });
    const composer = doc.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
    const replyBtn = doc.querySelector<HTMLButtonElement>('[data-timeline-row-kind="assistant-meta"][data-message-id="saved-b1"] button:has(.lucide-reply)')!;
    const replied = vi.fn(() => { composer.focus(); });
    replyBtn.addEventListener("click", replied);

    await rightClick(doc.querySelector('[data-message-id="saved-b1"] p')!);
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-menu-reply]")!.click(); });

    expect(replied).toHaveBeenCalledOnce();
    expect(doc.activeElement).toBe(composer);
    expect(menu()).toBeNull();
  });

  it("Copy gives the exact same text as the page copy button and ignores code block copy buttons", async () => {
    const writeText = stubClipboard();
    const markdown = "Closed on Mondays.\n\n```js\nconst x = 1;\n```";
    const { doc } = await mountFrame({ bot: botWith([savedUser, { ...savedReply, text: markdown }]) });
    const win = doc.defaultView!;
    Object.defineProperty(win.navigator, "clipboard", { configurable: true, value: { writeText } });

    // Wire the message copy button (outside [data-assistant-citation-source]) to write markdown text
    const msgCopyBtn = doc.querySelector<HTMLButtonElement>('[data-message-id="saved-b1"] .meta button:has(.lucide-copy)')!;
    const codeCopyBtn = doc.querySelector<HTMLButtonElement>('[data-message-id="saved-b1"] pre button')!;
    const codeClicked = vi.fn();
    codeCopyBtn.addEventListener("click", codeClicked);
    const copied = vi.fn(() => {
      void win.navigator.clipboard?.writeText("Closed on Mondays.\n\n```js\nconst x = 1;\n```");
      msgCopyBtn.disabled = true;
    });
    msgCopyBtn.addEventListener("click", copied);

    await rightClick(doc.querySelector('[data-message-id="saved-b1"] p')!);
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-menu-copy]")!.click(); });
    expect(codeClicked).not.toHaveBeenCalled();
    expect(copied).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith("Closed on Mondays.\n\n```js\nconst x = 1;\n```");

    // Repeated Copy while the page's copy button is temporarily disabled still copies the exact same text
    writeText.mockClear();
    await rightClick(doc.querySelector('[data-message-id="saved-b1"] p')!);
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-menu-copy]")!.click(); });
    expect(writeText).toHaveBeenCalledWith("Closed on Mondays.\n\n```js\nconst x = 1;\n```");
  });

  it("keeps the page's visible text in a pin and repeat copy when a reply echoes a routing marker", async () => {
    const writeText = stubClipboard();
    const reply = { ...liveReply, text: "reply [wink:00000000-0000-0000-0000-000000000000]\nOpen 8 to 4." };
    const { host, doc } = await mountFrame({ bot: botWith([reply], { pinnedMessageId: reply.id }) });
    expect(host.textContent).toContain("reply Open 8 to 4.");
    expect(host.textContent).not.toContain("[wink:");
    const row = doc.querySelector<HTMLElement>('[data-message-id="live-bot-msg-1"]')!;
    row.querySelector<HTMLButtonElement>(".meta button")!.disabled = true;
    await rightClick(row);
    await act(async () => document.querySelector<HTMLButtonElement>("[data-menu-copy]")!.click());
    expect(writeText).toHaveBeenCalledWith("reply Open 8 to 4.");
  });

  it("reattaches saved chips when a virtual row changes identity", async () => {
    const reply = { ...savedReply, reactions: [{ emoji: "👍", by: "user" }] };
    const { doc } = await mountFrame({ bot: botWith([reply]) });
    const row = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    expect(row.querySelectorAll("[data-message-reactions]")).toHaveLength(1);
    await act(async () => { row.dataset.messageId = "saved-other"; });
    expect(row.querySelector("[data-message-reactions]")).toBeNull();
    await act(async () => { row.dataset.messageId = "saved-b1"; });
    expect(row.querySelectorAll("[data-message-reactions]")).toHaveLength(1);
  });

  it.each(["wheel", "timeline"])("stops seeking a pinned message after a %s action", async action => {
    const pin = { ...savedReply, id: "old", text: "Earlier hours" };
    const bot = botWith([pin, savedUser, liveUser], { pinnedMessageId: pin.id, hasMore: true });
    const { host, doc } = await mountFrame({ bot });
    const list = doc.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const viewport = list.parentElement!;
    viewport.dataset.assistantCitationViewport = "true";
    const onSelect = vi.fn();
    const onLoadEarlier = vi.fn();
    const rows = [{ kind: "message", message: { id: "saved-u1" } }];
    const history = { hasMoreHistory: true, loading: false, onLoadEarlier };
    Object.assign(viewport, { __reactProps$test: { children: [
      { props: { data: rows, ListHeaderComponent: { props: { children: [{ props: history }] } } } },
      { props: { items: [{ rowIndex: 0 }], onSelect } },
    ] } });
    const jump = [...host.querySelectorAll("button")].find(b => b.textContent?.includes(pin.text))!;
    await act(async () => jump.click());
    expect(onLoadEarlier).toHaveBeenCalledOnce();
    if (action === "wheel") {
      list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 40 }));
    } else {
      const strip = host.querySelector<HTMLElement>("[data-turn-rail-strip]")!;
      strip.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse", clientX: 300, clientY: 20 }));
      await vi.waitFor(() => expect(strip.getAttribute("aria-valuemax")).toBe("2"));
      for (const key of ["Home", "Enter"]) strip.dispatchEvent(new KeyboardEvent("keydown", { key }));
      expect(onSelect).toHaveBeenCalledWith({ rowIndex: 0 });
    }
    // History arrives after the user has chosen a different destination.
    rows.unshift({ kind: "message", message: { id: "saved-old" } });
    for (let i = 0; i < 3; i++) await new Promise(resolve => requestAnimationFrame(resolve));
    expect(onSelect).toHaveBeenCalledTimes(action === "wheel" ? 0 : 1);
  });

  it("Pin shows in the bot pin line, syncs, jumps to the row, and unpins", async () => {
    const { host, doc, patches, flush } = await mountFrame();
    const botRow = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const scrolled = vi.fn();
    botRow.scrollIntoView = scrolled;

    await rightClick(botRow.querySelector("p")!);
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-menu-pin]")!.click(); });
    await flush();
    expect(patches).toEqual([{ pinnedMessageId: "b1" }]);
    expect(host.textContent).toContain("Closed on Mondays.");

    // Clicking the pin line jumps to the pinned row in the frame
    const jumpBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
      .find((b) => b.textContent?.includes("Closed on Mondays."))!;
    expect(jumpBtn).toBeTruthy();
    await act(async () => { jumpBtn.click(); });
    expect(scrolled).toHaveBeenCalled();

    // Right-clicking the same message now offers Unpin message
    await rightClick(botRow.querySelector("p")!);
    expect(document.querySelector("[data-menu-pin]")?.textContent?.trim()).toBe("Unpin message");
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-menu-pin]")!.click(); });
    await flush();
    expect(patches.at(-1)).toEqual({ pinnedMessageId: "" });
    expect(host.textContent).not.toContain("Closed on Mondays.");
  });

  it("Reactions work on live messages without crypto.subtle, persist, and draw under the bubble", async () => {
    const originalCrypto = globalThis.crypto;
    // Simulate plain HTTP on a phone where crypto.subtle is unavailable
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: { randomUUID: () => originalCrypto.randomUUID(), getRandomValues: (a: Uint8Array) => originalCrypto.getRandomValues(a), subtle: undefined },
    });
    try {
      const { doc, reactions, botState } = await mountFrame();
      const liveRow = doc.querySelector<HTMLElement>(`[data-message-id="${liveBotDomId}"]`)!;

      await rightClick(liveRow.querySelector("p")!);
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-menu-reaction="👍"]')!.click(); });

      expect(reactions).toEqual([{ threadId: "thread-1", messageId: liveBotWinkId, emoji: "👍" }]);
      expect(botState()?.messages.find((m) => m.id === liveBotWinkId)?.reactions).toEqual([{ emoji: "👍", by: "user" }]);

      // Reaction chip is drawn under the bubble inside the frame
      const chip = liveRow.querySelector<HTMLButtonElement>("[data-wink-reactions] [data-message-reactions] button")!;
      expect(chip).not.toBeNull();
      expect(chip.getAttribute("aria-label")).toBe("👍");

      // Clicking the drawn chip toggles the reaction back off
      await act(async () => { chip.click(); });
      expect(botState()?.messages.find((m) => m.id === liveBotWinkId)?.reactions).toBeUndefined();
      expect(liveRow.querySelector("[data-wink-reactions]")).toBeNull();
    } finally {
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: originalCrypto });
    }
  });
});

describe("Acceptance 5: dismiss on Escape, press anywhere, scroll, and bot change, restoring focus", () => {
  it("ignores events from a page kept alive after a switch", async () => {
    const other = { ...baseBot, id: "other", threadId: "second" };
    const { doc, render } = await mountFrame({ extraBots: [other] });
    const row = doc.querySelector('[data-message-id="saved-b1"] p')!;
    await render(other);
    expect((await rightClick(row)).defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
    await render(baseBot);
    expect((await rightClick(row)).defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it("closes on Escape, page press, outside press, page scroll, and bot switch, returning focus to the page", async () => {
    const otherBot: Bot = { ...baseBot, id: "bot-2", threadId: "thread-2", name: "Studio" };
    const { doc, render } = await mountFrame({ extraBots: [otherBot] });
    const win = doc.defaultView!;
    const botRow = doc.querySelector<HTMLElement>('[data-message-id="saved-b1"]')!;
    const botText = botRow.querySelector("p")!;
    const scroller = doc.querySelector<HTMLElement>(".messages-timeline-scroll")!;

    // 1. Escape closes and returns focus to the page row
    await rightClick(botText);
    expect(menu()).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(menu()).toBeNull();
    expect(doc.activeElement).toBe(botRow);

    // 2. Press inside the page closes (mouse & touch)
    await rightClick(botText);
    expect(menu()).not.toBeNull();
    await act(async () => { doc.body.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true })); });
    expect(menu()).toBeNull();

    await rightClick(botText);
    expect(menu()).not.toBeNull();
    await act(async () => { doc.body.dispatchEvent(new win.Event("touchstart", { bubbles: true })); });
    expect(menu()).toBeNull();

    // 3. Press outside the page closes
    await rightClick(botText);
    expect(menu()).not.toBeNull();
    await act(async () => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(menu()).toBeNull();

    // 4. Page scroll closes and returns focus to the page when focus was in the menu
    await rightClick(botText);
    expect(menu()).not.toBeNull();
    await act(async () => { scroller.dispatchEvent(new win.Event("scroll")); });
    expect(menu()).toBeNull();
    expect(doc.activeElement).toBe(botRow);

    // 5. Bot change closes the menu
    await rightClick(botText);
    expect(menu()).not.toBeNull();
    await render(otherBot);
    expect(menu()).toBeNull();
  });
});

describe("Acceptance 6: frame offset, zoom (100%, 125%, 150%), and clamping at all four edges", () => {
  it("clamps menu inside the window at all four edges from an offset frame", async () => {
    vi.stubGlobal("innerWidth", 1000);
    vi.stubGlobal("innerHeight", 700);
    const { doc } = await mountFrame({ frameRect: { x: 260, y: 60, width: 740, height: 640 } });
    const botText = doc.querySelector('[data-message-id="saved-b1"] p')!;

    // Near bottom-right corner of the offset frame -> clamped inside window with 8px gutter
    await rightClick(botText, 730, 630);
    const el = menu()!;
    expect(el).not.toBeNull();
    expect(parseFloat(el.style.left)).toBeLessThanOrEqual(1000 - el.offsetWidth - 8);
    expect(parseFloat(el.style.top)).toBeLessThanOrEqual(700 - el.offsetHeight - 8);

    // Near top-left (even if negative offset) -> clamped to >= 8
    await rightClick(botText, -500, -500);
    expect(parseFloat(menu()!.style.left)).toBeGreaterThanOrEqual(8);
    expect(parseFloat(menu()!.style.top)).toBeGreaterThanOrEqual(8);
  });

  const PLAYWRIGHT = process.env.PLAYWRIGHT;
  it.skipIf(!PLAYWRIGHT)("draws a keyboard ring but no pointer outline on the frame message", async () => {
    const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
    const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    try {
      const page = await browser.newPage();
      await page.setContent(`<style>:focus { outline: 2px solid blue }</style>
        <div data-message-role="assistant" data-message-id="test" tabindex="-1">
          <div data-workspace-keyboard-focus tabindex="0">Message</div>
        </div>`);
      await page.addStyleTag({ content: readFileSync("src/components/ChatFrameMenu.css", "utf8") });
      const body = page.locator("[data-workspace-keyboard-focus]");
      const outline = () => body.evaluate((el: HTMLElement) => getComputedStyle(el).outlineStyle);
      await page.keyboard.press("Tab");
      expect(await outline()).toBe("solid");
      await page.keyboard.press("Tab");
      await body.click();
      expect(await outline()).toBe("none");
    } finally {
      await browser.close();
    }
  });
  it.skipIf(!PLAYWRIGHT)("opens under the pointer at 100%, 125% and 150% zoom and stays inside all four edges in Chromium", async () => {
    const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
    const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    try {
      const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      const page = await context.newPage();
      await page.setContent(`
        <style>
          body { margin: 0; }
          #sidebar { position: fixed; left: 0; top: 0; width: 260px; height: 100vh; }
          #header { position: fixed; left: 260px; top: 0; right: 0; height: 64px; }
          iframe { position: fixed; left: 260px; top: 64px; width: calc(100% - 260px); height: calc(100% - 64px); border: 0; }
          #menu { position: fixed; width: 248px; height: 180px; background: #222; }
        </style>
        <div id="sidebar"></div><div id="header"></div>
        <iframe id="f"></iframe>
        <div id="menu" hidden></div>
      `);
      await page.addScriptTag({ content: [frameTransform, toHostPoint, clampPoint].map(fn => fn.toString()).join("\n") });
      await page.evaluate(() => {
        // SAFETY: The script above installs both placement functions on this window.
        const geometry = window as typeof window & { toHostPoint: typeof toHostPoint; clampPoint: typeof clampPoint };
        const frame = document.querySelector<HTMLIFrameElement>("iframe#f")!;
        const doc = frame.contentDocument!;
        doc.body.innerHTML = '<div style="height:2000px;padding:16px" data-message-role="assistant" data-message-id="saved-b1">Hello</div>';
        const menuEl = document.getElementById("menu")!;
        doc.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          const pt = geometry.toHostPoint(frame, e.clientX, e.clientY);
          const { left, top } = geometry.clampPoint(pt.x, pt.y, 248, 180);
          menuEl.hidden = false;
          menuEl.style.left = `${left}px`;
          menuEl.style.top = `${top}px`;
        });
      });

      for (const zoom of [1, 1.25, 1.5]) {
        await page.evaluate((z: number) => {
          document.documentElement.style.zoom = String(z);
        }, zoom);
        // Test center point inside iframe and all four edges
        const frameBox = (await page.locator("#f").boundingBox())!;
        expect(frameBox.x + frameBox.width).toBeCloseTo(1200, 0);
        expect(frameBox.y + frameBox.height).toBeCloseTo(800, 0);
        const centerX = frameBox.x + frameBox.width * 0.4;
        const centerY = frameBox.y + frameBox.height * 0.4;
        await page.mouse.click(centerX, centerY, { button: "right" });
        const menuBox = (await page.locator("#menu").boundingBox())!;
        expect(Math.abs(menuBox.x - centerX), `zoom ${zoom} center x`).toBeLessThanOrEqual(2);
        expect(Math.abs(menuBox.y - centerY), `zoom ${zoom} center y`).toBeLessThanOrEqual(2);

        // Near all 4 edges of the iframe/window
        for (const [label, px, py] of [
          ["top-left", frameBox.x + 2, frameBox.y + 2],
          ["top-right", frameBox.x + frameBox.width - 2, frameBox.y + 2],
          ["bottom-left", frameBox.x + 2, frameBox.y + frameBox.height - 2],
          ["bottom-right", frameBox.x + frameBox.width - 2, frameBox.y + frameBox.height - 2],
        ] as const) {
          await page.locator("#menu").evaluate((el: HTMLElement) => { el.hidden = true; });
        await page.mouse.click(px, py, { button: "right" });
          const box = (await page.locator("#menu").boundingBox())!;
          expect(box.x, `zoom ${zoom} ${label} left`).toBeGreaterThanOrEqual(0);
          expect(box.y, `zoom ${zoom} ${label} top`).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width, `zoom ${zoom} ${label} right`).toBeLessThanOrEqual(1200 + 1);
          expect(box.y + box.height, `zoom ${zoom} ${label} bottom`).toBeLessThanOrEqual(800 + 1);
        }
      }
    } finally {
      await browser.close();
    }
  });
});
