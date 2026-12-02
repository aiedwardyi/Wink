// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { StoreProvider, type Bot, type Message } from "@/state/store";
import { I18nProvider } from "@/lib/i18n";

import { AboutYouCard, resetImportDraftForTest } from "./AboutYouCard";
import { ChatView } from "./ChatView";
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

// one Wink server that every PC in a test talks to: its Import Memory sources and the bots whose offer was closed
let sources: { source: string; facts: string[] }[] = [];
const dismissed = new Set<string>();
let held: Promise<void> | null = null;
let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  sources = [];
  dismissed.clear();
  held = null;
  resetImportDraftForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(view: () => ReturnType<typeof createElement>, current: Bot) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const decline = /^\/api\/about-you\/decline\/([^/]+)$/.exec(url);
    if (decline) {
      if (init?.method === "POST") dismissed.add(decline[1]!);
      else dismissed.delete(decline[1]!);
      return Response.json({ dismissed: init?.method === "POST" });
    }
    if (url === "/api/about-you" && init?.method === "POST") {
      sources = [{ source: "ChatGPT", facts: ["Plays cello on Sundays."] }];
      return Response.json({ source: "ChatGPT", found: 1, added: 1, duplicates: 0, hidden: 0, flagged: [], sources });
    }
    if (url === "/api/bots?messages=200") return Response.json({ bots: [current], groups: [], computerControl: {} });
    if (url.startsWith("/api/about-you")) {
      await held;
      const id = new URL(url, "http://x").searchParams.get("bot") ?? "";
      return Response.json({ sources, declined: false, imported: false, dismissed: dismissed.has(id) });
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
// another PC: the same server, none of this browser's storage
const otherPc = async (current: Bot) => {
  await unmount?.();
  localStorage.clear();
  return chat(current);
};
// SAFETY: every caller names a button, an HTMLElement.
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());

it("a first message sent while Wink is still checking keeps the offer as a slim row", async () => {
  let release = () => {};
  held = new Promise((resolve) => {
    release = resolve;
  });
  const { host, show } = await chat(bot([]));
  await show(bot([hi, reply]));
  await act(async () => release());
  expect(host.querySelector("[data-import-slim]")).not.toBeNull();
  expect((await again(bot([hi, reply]))).host.querySelector("[data-import-slim]")).not.toBeNull();
});

it("another PC keeps the slim row of a chat that still needs it", async () => {
  const { host, show } = await chat(bot([]));
  expect(host.querySelector("[data-import-card]")).not.toBeNull();
  await show(bot([hi, reply]));
  expect(host.querySelector("[data-import-slim]")).not.toBeNull();
  expect((await otherPc(bot([hi, reply]))).host.querySelector("[data-import-slim]")).not.toBeNull();
});

it("the X closes the offer on every PC, and Import memory brings it back on every PC", async () => {
  const { host } = await chat(bot([]));
  await click(host.querySelector("[data-import-card] button[aria-label=\"Don't import\"]"));
  expect(host.querySelector("[data-import-offer]")).toBeNull();
  const other = await otherPc(bot([]));
  expect(other.host.querySelector("[data-import-card], [data-import-offer]")).toBeNull();
  await other.show(bot([hi, reply]));
  expect(other.host.querySelector("[data-import-slim]")).toBeNull();
  // another bot still offers it
  expect((await otherPc(bot([], "writer"))).host.querySelector("[data-import-card]")).not.toBeNull();
  await unmount?.();
  const current = bot([]);
  const both = await mount(() => createElement(Fragment, null, createElement(ChatView, { bot: current }), createElement(SettingsPanel, { bot: current })), current);
  await click([...both.host.querySelectorAll("[role=tab]")].find((tab) => tab.textContent === "Memory"));
  await click(both.host.querySelector("[data-import-memory-item]"));
  expect(both.host.querySelector("[data-import-offer] [data-import-card]")).not.toBeNull();
  expect((await otherPc(bot([]))).host.querySelector("[data-import-card]")).not.toBeNull();
});

it("a save in Settings > Import Memory ends the open chat's slim row without a reload", async () => {
  let shown = bot([]);
  const { host, render } = await mount(() => createElement(Fragment, null, createElement(ChatView, { bot: shown }), createElement(AboutYouCard)), shown);
  shown = bot([hi, reply]);
  await render();
  expect(host.querySelector("[data-import-slim]")).not.toBeNull();
  const box = host.querySelector<HTMLTextAreaElement>("[data-about-you] textarea, textarea:not([data-orbit-composer] textarea)")!;
  await act(async () => {
    // SAFETY: HTMLTextAreaElement's value is an accessor with a setter.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "- Plays cello on Sundays.\nSource: ChatGPT");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click([...host.querySelectorAll("button")].find((each) => each.textContent === "Add to Memory"));
  expect(host.textContent).toContain("Successfully added memory from ChatGPT!");
  expect(host.querySelector("[data-import-slim]")).toBeNull();
});
