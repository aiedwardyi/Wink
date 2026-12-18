// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, type Bot, type Group, type Message } from "@/state/store";
import { I18nProvider } from "@/lib/i18n";

import { withAcceptedMessages } from "@/lib/send-accept";
import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot = (messages: Message[]): Bot => ({
  id: "helper", threadId: "thread-helper", name: "Helper", title: "", description: "",
  notifications: false, color: "blue", unread: false, busy: false, activity: "idle",
  modelSelection: { instanceId: "inst", model: "m" }, messages,
});
const card = (id: string, at: number): Message => ({
  id, at, role: "bot", kind: "options", from: { botId: "helper", name: "Helper", color: "blue" },
  card: { title: "Question", subtitle: `Which ${id}?`, options: ["SQLite", "Postgres"], askUser: true, staysOpen: true },
});
const answer = (answersCard?: string): Message => ({ id: "a1", at: 3, role: "user", kind: "text", text: "Re: “Which q1?”\nSQLite", answersCard });

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  FakeEventSource.last = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(members: Bot[], groups: Group[], view: ReturnType<typeof createElement>) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots?messages=200"
    ? Response.json({ bots: members, groups, computerControl: {} })
    : new Response("{}", { status: 404 })));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, view))));
  await act(async () => {
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "qa:1" }), lastEventId: "qa:1" });
  });
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return host;
}

describe("an answer to an older card", () => {
  it.each(["chat", "group"])("shows only the answer in a %s, the question kept for the bot", async (kind) => {
    const current = bot([card("q1", 1), card("q2", 2), answer("q1")]);
    const group: Group = { id: "room", threadId: "room-thread", name: "Room", memberIds: [current.id], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: current.messages };
    const host = await mount([current], kind === "group" ? [group] : [], kind === "group"
      ? createElement(GroupView, { group }) : createElement(ChatView, { bot: current }));
    const row = host.querySelector('[data-mid="a1"] [data-orbit-message-content]')!;
    expect(row.textContent).toBe("SQLite");
    expect(current.messages[2]!.text).toBe("Re: “Which q1?”\nSQLite");
  });

  it("keeps the line on a row that names no card", async () => {
    const current = bot([card("q1", 1), card("q2", 2), answer()]);
    const host = await mount([current], [], createElement(ChatView, { bot: current }));
    expect(host.querySelector('[data-mid="a1"] [data-orbit-message-content]')!.textContent).toContain("Re: “Which q1?”");
  });

  it("paints a room's sent answer without the line before the server has it", () => {
    const [painted] = withAcceptedMessages([], [{ sendId: "s1", kind: "thinking", text: "Re: “Which q1?”\nSQLite", answersCard: "q1" }]);
    expect(painted).toMatchObject({ text: "Re: “Which q1?”\nSQLite", answersCard: "q1", placeholder: true });
  });
});
