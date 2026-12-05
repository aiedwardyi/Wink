// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { StoreProvider, type Bot, type Group, type Message } from "@/state/store";
import { I18nProvider } from "@/lib/i18n";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";
import { SettingsPanel } from "./SettingsPanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const hi: Message = { id: "u1", at: 2, role: "user", kind: "text", text: "hi", parentId: null };
const reply: Message = { id: "b1", at: 3, role: "bot", kind: "text", text: "Hello! What are you working on?", parentId: "u1" };
const bot = (messages: Message[], id = "helper"): Bot => ({
  id, threadId: `thread-${id}`, name: "Helper", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: false, activity: "idle", modelSelection: { instanceId: "inst", model: "m" }, messages, activeLeafId: messages.at(-1)?.id,
});
const room: Group = {
  id: "g1", threadId: "thread-g1", name: "Crew", memberIds: ["helper"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: null, setupSkippedAt: 1, hasMore: false, messages: [],
};

let unmount: (() => Promise<void>) | null = null;
let posts: string[] = [];
afterEach(async () => {
  await unmount?.();
  unmount = null;
  posts = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

// the server's Import Memory stays empty unless a test's import fills one bot's own
const imported = new Set<string>();

async function mount(view: () => ReturnType<typeof createElement>, current: Bot) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push(url);
      const match = /^\/api\/bots\/([^/]+)\/memory\/import$/.exec(url);
      if (match) imported.add(match[1]!);
      return match ? Response.json({ source: "ChatGPT", found: 1, added: 1, duplicates: 0, hidden: 0 }) : new Response("{}", { status: 404 });
    }
    if (url === "/api/bots?messages=200") return Response.json({ bots: [current], groups: [room], computerControl: {} });
    if (url.startsWith("/api/about-you")) {
      const id = new URL(url, "http://x").searchParams.get("bot") ?? "";
      return Response.json({ sources: [], declined: false, imported: imported.has(id) });
    }
    if (url.startsWith("/api/bots/") && url.endsWith("/memory")) return Response.json({ text: "", topics: [], truncated: false });
    return new Response("{}", { status: 404 });
  }));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = () => act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, view()))));
  await render();
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "qa:1" }), lastEventId: "qa:1" });
  });
  return { host, render };
}

const chat = async (current: Bot) => {
  let shown = current;
  const mounted = await mount(() => createElement(ChatView, { bot: shown }), current);
  return { ...mounted, show: async (next: Bot) => { shown = next; await mounted.render(); } };
};
const again = async (current: Bot) => {
  await unmount?.();
  return chat(current);
};
// SAFETY: every caller names a button or a tab, both HTMLElements.
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const button = (host: HTMLElement, text: string) => [...host.querySelectorAll("button")].find((each) => each.textContent === text);

it("the empty chat's offer is the bot speaking: its face, its name and a line in its voice over the card", async () => {
  const { host } = await chat(bot([]));
  const offer = host.querySelector("[data-import-offer]")!;
  expect(offer).not.toBeNull();
  expect(offer.textContent).toContain("Helper");
  expect(offer.textContent).toContain("I can learn about you from another AI, so I know your work from the start.");
  expect(offer.querySelector("img, svg, [data-avatar], [class*='avatar']")).not.toBeNull();
  expect(offer.querySelector("[data-import-card]")?.textContent).toContain("Bring your memory from another AI");
});

it("sending a first message keeps the offer as a slim row above the message box that opens the full card", async () => {
  const { host, show } = await chat(bot([]));
  expect(host.querySelector("[data-import-card]")).not.toBeNull();
  await show(bot([hi, reply]));
  expect(host.querySelector("[data-import-card]")).toBeNull();
  const slim = host.querySelector("[data-import-slim]");
  expect(slim?.textContent).toBe("Bring your memory from another AI");
  expect(slim?.compareDocumentPosition(host.querySelector("[data-orbit-composer]")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  await click(host.querySelector("[data-import-slim] button:not([aria-label])"));
  expect(host.querySelector("[data-import-slim]")).toBeNull();
  // below the messages, open at its steps
  const offer = host.querySelector("[data-import-offer]")!;
  expect(host.querySelector("[data-mid='b1']")?.compareDocumentPosition(offer)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(offer.querySelector("textarea")).not.toBeNull();
  // and the chat opened later still has it
  const later = await again(bot([hi, reply]));
  expect(later.host.querySelector("[data-import-slim]")).not.toBeNull();
});

it("the X hides the offer in this chat only, and nothing is declined for good", async () => {
  const { host, show } = await chat(bot([]));
  await click(host.querySelector("[data-import-card] button[aria-label=\"Don't import\"]"));
  expect(host.querySelector("[data-import-offer]")).toBeNull();
  expect(posts).not.toContain("/api/about-you/decline");
  await show(bot([hi, reply]));
  expect(host.querySelector("[data-import-slim]")).toBeNull();
  expect((await again(bot([hi, reply]))).host.querySelector("[data-import-slim]")).toBeNull();
  // another bot's new chat still offers it
  expect((await again(bot([], "writer"))).host.querySelector("[data-import-card]")).not.toBeNull();
  // the slim row's X does the same for its own chat
  const writer = await chat(bot([], "writer"));
  await writer.show(bot([hi, reply], "writer"));
  await click(writer.host.querySelector("[data-import-slim] button[aria-label=\"Don't import\"]"));
  expect(writer.host.querySelector("[data-import-slim]")).toBeNull();
  expect((await again(bot([hi, reply], "writer"))).host.querySelector("[data-import-slim]")).toBeNull();
  expect(posts).not.toContain("/api/about-you/decline");
});

it("Import memory in the bot's details brings the card back in that chat", async () => {
  const { host } = await chat(bot([]));
  await click(host.querySelector("[data-import-card] button[aria-label=\"Don't import\"]"));
  await unmount?.();
  const current = bot([]);
  const both = await mount(() => createElement(Fragment, null, createElement(ChatView, { bot: current }), createElement(SettingsPanel, { bot: current })), current);
  expect(both.host.querySelector("[data-import-offer]")).toBeNull();
  await click([...both.host.querySelectorAll("[role=tab]")].find((tab) => tab.textContent === "Memory"));
  const item = both.host.querySelector("[data-import-memory-item]");
  expect(item?.textContent).toBe("Import memory");
  await click(item);
  expect(both.host.querySelector("[data-import-offer] [data-import-card]")).not.toBeNull();
  expect(both.host.querySelector("[data-import-offer] textarea")).not.toBeNull();
});

it("a successful import ends the offer on this PC: no slim row, and no card for any bot", async () => {
  const { host, show } = await chat(bot([]));
  await click(host.querySelector("[data-import-card] button[aria-expanded]"));
  const box = host.querySelector("textarea")!;
  await act(async () => {
    // SAFETY: HTMLTextAreaElement's value is an accessor with a setter.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "- Plays cello on Sundays.\nSource: ChatGPT");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click([...host.querySelectorAll("[role=radio]")].find((radio) => radio.textContent === "Only this bot"));
  await click(button(host, "Add to memory"));
  // the result stays on screen until closed
  expect(host.querySelector("[data-import-saved]")?.textContent).toContain("Added 1 fact from ChatGPT");
  await show(bot([hi, reply]));
  expect(host.querySelector("[data-import-slim]")).toBeNull();
  expect((await again(bot([hi, reply]))).host.querySelector("[data-import-slim]")).toBeNull();
  const other = await again(bot([], "writer"));
  expect(other.host.querySelector("[data-import-card], [data-import-offer]")).toBeNull();
  expect(other.host.textContent).toContain("Send a message to start the conversation.");
});

it("a group chat never shows the offer or the slim row", async () => {
  const { host } = await mount(() => createElement(GroupView, { group: room }), bot([]));
  expect(host.querySelector("[data-import-card], [data-import-offer], [data-import-slim]")).toBeNull();
  const busy = await (async () => {
    await unmount?.();
    return mount(() => createElement(GroupView, { group: { ...room, messages: [hi] } }), bot([]));
  })();
  expect(busy.host.querySelector("[data-import-card], [data-import-offer], [data-import-slim]")).toBeNull();
});
