// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { chatPanes } from "../../server/pane-owners.ts";
import { createFixtureHome } from "../../server/testing/test-home.ts";
import { useTerminalPanes } from "@/lib/terminal-panes";
import { StoreProvider, useStore, type Bot, type Message } from "@/state/store";
import { ChatView, clearLivePaneCache } from "./ChatView";
import { BotListItem } from "./SidebarConversations";

// oxlint-disable-next-line anti-slop/no-module-mocking -- plain pre instead of loading shiki in tests.
vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));
// SAFETY: React reads this test flag from the global object.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
}

const PANE = "aaaaaaaa-1";
const LABEL = "REVIEW | Opus 5.5 | high";
const launch: Message = { id: "launch", at: 1, role: "bot", kind: "launch", text: `Launched ${LABEL}\nSession: ${PANE}` };
// SAFETY: a bot with only the fields this chat reads.
const chat = (threadId: string, messages: Message[]) => ({
  id: "ada", threadId, name: "Ada", title: "", description: "", notifications: false, color: "iris", unread: false,
  modelSelection: { instanceId: "inst", model: "m" }, messages, hasMore: false,
}) as unknown as Bot;

let show: (bot: Bot) => void = () => {};
function Desk({ first }: { first: Bot }) {
  const { dispatch } = useStore();
  const [bot, setBot] = useState(first);
  show = setBot;
  useTerminalPanes(dispatch, false, true);
  return createElement("div", null, createElement(BotListItem, { bot, density: "comfortable", onMenu: () => {} }), createElement(ChatView, { bot }));
}

/** A desktop window with one open helper. */
async function desk(first: Bot, server: { open: string; helper: boolean; down?: boolean }) {
  createFixtureHome("other-chat-panes-");
  const opened: ((event: { id: string; botId: string; label: string }) => void)[] = [];
  const hear = () => vi.fn(() => () => {});
  const panes = () => server.helper ? [{ sessionId: PANE, label: LABEL, main: false, exited: false }] : [];
  vi.stubGlobal("ogb", { platform: "win32", terminal: { readBot: vi.fn(async () => ({ panes: panes() })), onOpened: vi.fn((cb: (typeof opened)[number]) => { opened.push(cb); return () => {}; }), onClosed: hear(), onExit: hear() } });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (!String(input).includes("/api/terminal/pane-counts")) return new Response("{}", { status: 404 });
    if (server.down) return Response.json({ error: "terminal bridge unreachable" }, { status: 502 });
    const ada = panes();
    return Response.json(chatPanes({ counts: {}, panes: ada.length ? { ada: ada.map(({ label }) => label) } : {}, sessions: { ada: ada.map(({ sessionId }) => sessionId) } }, () => server.open, () => false));
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Desk, { first }))));
  return {
    workers: () => host.querySelector("[data-show-pane-button]")?.getAttribute("aria-label"),
    number: () => host.querySelector("[data-sidebar-worker-status]")?.textContent,
    opens: () => act(async () => { for (const cb of opened) cb({ id: PANE, botId: "ada", label: LABEL }); }),
    unmount: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}

afterEach(() => {
  clearLivePaneCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const ONE = "1 working, 0 waiting, 0 failed, 0 done. Show workers";

it("keeps a running helper in the list when its chat is opened again", async () => {
  const server = { open: "chat-b", helper: true };
  // the last read came while the bot's other chat was open
  const { workers, unmount } = await desk(chat("chat-b", []), server);
  try {
    server.open = "chat-a";
    await act(async () => show(chat("chat-a", [launch])));
    await vi.waitFor(() => expect(workers()).toBe(ONE));
  } finally { await unmount(); }
});

it("keeps a running helper in the list and under the bot when a chat without its launch opens", async () => {
  const server = { open: "chat-a", helper: true };
  const { workers, number, unmount } = await desk(chat("chat-a", [launch]), server);
  try {
    await vi.waitFor(() => expect(number()).toBe("1 worker"));
    server.open = "chat-b";
    await act(async () => show(chat("chat-b", [])));
    await vi.waitFor(() => expect([workers(), number()]).toEqual([ONE, "1 worker"]));
  } finally { await unmount(); }
});

it("lists a new helper although one read of the counts failed", async () => {
  const server = { open: "chat-a", helper: false, down: false };
  const { workers, opens, unmount } = await desk(chat("chat-a", [launch]), server);
  try {
    Object.assign(server, { helper: true, down: true });
    await opens();
    server.down = false;
    await vi.waitFor(() => expect(workers()).toBe(ONE));
  } finally { await unmount(); }
});

it("shows a running helper of the open chat", async () => {
  const { workers, unmount } = await desk(chat("chat-a", [launch]), { open: "chat-a", helper: true });
  try {
    await vi.waitFor(() => expect(workers()).toBe(ONE));
  } finally { await unmount(); }
});
