// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { CHAT_PEEK_WINDOW_SIZE } from "@/lib/chat-preview";
import { t } from "@/lib/i18n";
import { StoreProvider, useStore, type Message } from "@/state/store";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

vi.mock("./Composer", () => ({
  Composer: ({ onSend }: { onSend: () => void }) => createElement("button", { id: "send", onClick: onSend }),
}));

class Source {
  static last: Source;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close() {}
  constructor() { Source.last = this; }
}

let root: Root;

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const row = (i: number, text = "Parcel " + i): Message => ({ id: "m" + i, parentId: i ? "m" + (i - 1) : null, at: i + 1, role: i % 2 ? "bot" : "user", kind: "text", text });

async function open(view: "group" | "bot", messages: Message[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }));
  const room = {
    id: "g", threadId: "garden", name: "Orchard", memberIds: [], replying: [], replyDrafts: [], defaultResponder: { kind: "mentions" },
    unread: false, bulletin: "", createdAt: 1, setupCompletedAt: 1, messages, hasMore: true,
  };
  const bot = {
    id: "b", threadId: "garden", name: "Basil", title: "", description: "", notifications: false, color: "blue",
    unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages, activeLeafId: "m29", hasMore: true,
  };
  const chats = view === "group" ? { bots: [], groups: [room] } : { bots: [bot], groups: [] };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots?messages=200"
    ? Response.json({ ...chats, computerControl: {}, cursor: "s:1" }) : new Promise<Response>(() => {})));
  let store!: ReturnType<typeof useStore>;
  function View() {
    store = useStore();
    const { groups, bots } = store.state;
    if (groups[0]) return createElement(GroupView, { group: groups[0] });
    return bots[0] ? createElement(ChatView, { bot: bots[0] }) : null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(View))));
  await act(async () => {
    Source.last.onopen!();
    Source.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "" });
  });
  const send = () => act(async () => {
    host.querySelector<HTMLButtonElement>("#send")!.click();
    store.dispatch({ type: "messageAdded", threadId: "garden", message: row(30) });
  });
  return { host, send, shown: () => store.state.groups[0] ?? store.state.bots[0] };
}

it.each(["group", "bot"] as const)("shows a phone %s send without mounting another page of older messages", async (view) => {
  const messages = Array.from({ length: 30 }, (_, i) => row(i));
  const { host, send, shown } = await open(view, messages);
  const count = () => host.querySelectorAll("[data-mid]").length;
  expect(count()).toBe(CHAT_PEEK_WINDOW_SIZE);
  await send();
  expect(Boolean(host.querySelector('[data-mid="m30"]'))).toBe(true);
  expect(shown().messages).toEqual([...messages, row(30)]);
  expect(count()).toBeLessThanOrEqual(CHAT_PEEK_WINDOW_SIZE + 1);
  const earlier = [...host.querySelectorAll("button")].find((button) => button.textContent === t("room.showOlder"))!;
  await act(async () => earlier.click());
  expect([...host.querySelectorAll<HTMLElement>("[data-mid]")].map((el) => el.dataset.mid)).toEqual([...messages, row(30)].map((message) => message.id));
});

it.each(["group", "bot"] as const)("keeps what is on the phone screen, and an opened long message open, after a %s send", async (view) => {
  const inTranscript = (px: (el: HTMLElement) => number) => function (this: HTMLElement) { return this.hasAttribute("data-orbit-transcript") ? px(this) : 0; };
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(inTranscript(() => 700));
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(inTranscript((el) => el.querySelectorAll("[data-mid]").length * 70));
  const long = Array.from({ length: 25 }, (_, i) => "Shelf " + i).join("\n");
  const { host, send } = await open(view, Array.from({ length: 30 }, (_, i) => row(i, i === 24 ? long : undefined)));
  const mounted = () => [...host.querySelectorAll<HTMLElement>("[data-mid]")];
  const toggle = () => host.querySelector<HTMLButtonElement>('[data-mid="m24"] [data-fold-toggle]');
  await act(async () => toggle()!.click());
  expect(toggle()!.textContent).toBe(t("chat.showLess"));
  const onScreen = mounted().slice(-10);
  await send();
  expect(host.querySelector('[data-mid="m30"]')).not.toBeNull();
  expect(onScreen.filter((el) => !el.isConnected).map((el) => el.dataset.mid)).toEqual([]);
  expect(toggle()?.textContent).toBe(t("chat.showLess"));
});

it.each(["group", "bot"] as const)("keeps an older message open that a phone reader went back to, after a %s send", async (view) => {
  const long = Array.from({ length: 25 }, (_, i) => "Shelf " + i).join("\n");
  const { host, send } = await open(view, Array.from({ length: 30 }, (_, i) => row(i, i === 6 ? long : undefined)));
  const earlier = [...host.querySelectorAll("button")].find((button) => button.textContent === t("room.showOlder"))!;
  await act(async () => earlier.click());
  const before = [...host.querySelectorAll<HTMLElement>("[data-mid]")];
  const toggle = () => host.querySelector<HTMLButtonElement>('[data-mid="m6"] [data-fold-toggle]');
  await act(async () => toggle()!.click());
  await send();
  expect(host.querySelector('[data-mid="m30"]')).not.toBeNull();
  expect(before.filter((el) => !el.isConnected).map((el) => el.dataset.mid)).toEqual([]);
  expect(toggle()?.textContent).toBe(t("chat.showLess"));
});
