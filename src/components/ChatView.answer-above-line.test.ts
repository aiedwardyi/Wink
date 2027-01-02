// @vitest-environment happy-dom
// A line typed while the link is down, under a reply that was being written.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot, type Message } from "@/state/store";

import { ChatView } from "./ChatView";

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) { FakeEventSource.last = this; }
}

const T0 = 1_795_052_000_000;
const question: Message = { id: "q1", parentId: null, at: T0, actedAt: T0, sendSeq: 1, sendId: "send-question-0001", role: "user", kind: "text", text: "Order six apricots" } as Message;
const bot: Bot = {
  id: "b1", threadId: "t1", name: "Teacher", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: true, activity: "working", workingThreadId: "t1", modelSelection: { instanceId: "inst", model: "m" }, messages: [question], activeLeafId: "q1",
} as Bot;

let store: ReturnType<typeof useStore>;
let host: HTMLDivElement;
let unmount: (() => Promise<void>) | undefined;
let posted: Array<{ body: any; answer: (receipt: object) => void }> = [];
let drive = false;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0 + 1_000);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  posted = [];
  drive = false;
});
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const emit = (frame: object, seq?: number) => act(async () => {
  FakeEventSource.last.onmessage!({ data: JSON.stringify(seq ? { ...frame, seq } : frame), lastEventId: seq ? `s:${seq}` : "" });
  await vi.advanceTimersByTimeAsync(20);
});
const order = () => [...host.querySelectorAll("[data-mid]")].map((el) => el.textContent!.replace(/\s+/g, " ").trim());

async function mount(open = bot) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [open], groups: [], computerControl: {}, cursor: "s:1" });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "inst", driverKind: "codex", displayName: "Engine", models: { default: "m", options: [] }, snapshot: { state: "available" }, capabilities: { queueing: true } }] });
    if (path.startsWith("/api/catching-up/")) return Response.json({ catchingUp: drive });
    if (path === "/api/bots/b1/messages" && init?.method === "POST") {
      return new Promise<Response>((resolve) => posted.push({ body: JSON.parse(String(init.body)), answer: (receipt) => resolve(Response.json(receipt, { status: 202 })) }));
    }
    return Response.json({}, { status: 404 });
  }));
  function Probe() {
    store = useStore();
    const current = store.state.bots.find((candidate) => candidate.id === "b1");
    return current ? createElement(ChatView, { bot: current }) : null;
  }
  host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Probe)))));
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => FakeEventSource.last.onopen!());
  await emit({ kind: "hello", resumed: false, cursor: "s:1", now: T0 + 1_000 });
  await act(async () => { store.dispatch({ type: "select", id: "b1" }); await vi.advanceTimersByTimeAsync(50); });
}

const type = async (text: string) => {
  const input = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label^='Send']")!.click());
};

it("keeps the answer that was being written above the line typed under it while the link was gone", async () => {
  await mount();
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  await emit({ kind: "runtime", event: { type: "turn.started", threadId: "t1", turnId: "turn-1", createdAt: at(1_000) } }, 2);
  await emit({ kind: "runtime", event: { type: "content.delta", threadId: "t1", turnId: "turn-1", streamKind: "assistant_text", delta: "Six apricots are on their" } }, 3);
  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  expect(host.textContent).toContain("Six apricots are on their");

  // the link goes, and stays gone while the person types on
  await act(async () => FakeEventSource.last.onerror!());
  await type("And a cake");
  expect(posted).toHaveLength(0);
  expect(order().join(" | ")).toContain("And a cake");

  // the link is back: the answer finished meanwhile, then the waiting line goes out
  vi.setSystemTime(T0 + 60_000);
  await act(async () => vi.advanceTimersByTimeAsync(600));
  await act(async () => FakeEventSource.last.onopen!());
  await emit({ kind: "hello", resumed: true, cursor: "s:6", now: T0 + 60_000 });
  const answer = { id: "a1", parentId: "q1", at: T0 + 20_000, role: "bot", kind: "text", text: "Six apricots are on their way.", replyTurnId: "turn-1", replySource: "answer" };
  await emit({ kind: "message", threadId: "t1", message: answer }, 4);
  await emit({ kind: "runtime", event: { type: "turn.completed", threadId: "t1", turnId: "turn-1", ok: true, createdAt: at(20_000) } }, 5);
  await emit({ kind: "bot", bot: { id: "b1", threadId: "t1", busy: false, activity: "idle", workingThreadId: null, activeLeafId: "a1" } }, 6);
  await act(async () => vi.advanceTimersByTimeAsync(600));
  await vi.waitFor(() => expect(posted).toHaveLength(1));
  const { body, answer: receive } = posted[0]!;
  await act(async () => {
    receive({ threadId: "t1", message: { id: "u2", parentId: "a1", at: T0 + 61_000, role: "user", kind: "text", text: body.text, sendId: body.sendId, sendSeq: body.sendSeq, actedAt: body.actedAt, ...(body.sentAfterId !== undefined && { sentAfterId: body.sentAfterId }) } });
    await vi.advanceTimersByTimeAsync(600);
  });
  const drawn = [...host.querySelectorAll("[data-mid]")].map((el) => el.getAttribute("data-mid"));
  expect(drawn).toEqual(["q1", "a1", "u2"]);
});

it("keeps the answer above the line typed under it while the PC still reads Drive, the link never gone", async () => {
  drive = true;
  await mount();
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  await emit({ kind: "runtime", event: { type: "turn.started", threadId: "t1", turnId: "turn-1", createdAt: at(1_000) } }, 2);
  await emit({ kind: "runtime", event: { type: "content.delta", threadId: "t1", turnId: "turn-1", streamKind: "assistant_text", delta: "Six apricots are on their" } }, 3);
  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  expect(host.textContent).toContain("Six apricots are on their");
  expect(host.querySelector("[data-catching-up]")).not.toBeNull();
  await type("And a cake");
  await vi.waitFor(() => expect(posted).toHaveLength(1));
  const { body, answer: receive } = posted[0]!;
  // the engine takes the line into the turn, then the answer it was writing is saved
  const line = { id: "u2", parentId: "q1", at: T0 + 5_000, role: "user", kind: "text", steered: true, text: body.text, sendId: body.sendId, sendSeq: body.sendSeq, actedAt: body.actedAt, ...(body.sentAfterId !== undefined && { sentAfterId: body.sentAfterId }) };
  await act(async () => { receive({ threadId: "t1", message: line }); await vi.advanceTimersByTimeAsync(20); });
  await emit({ kind: "message", threadId: "t1", message: line }, 4);
  await emit({ kind: "message", threadId: "t1", message: { id: "a1", parentId: "u2", at: T0 + 6_000, role: "bot", kind: "text", text: "Six apricots are on their way.", replyTurnId: "turn-1", replySource: "answer" } }, 5);
  await emit({ kind: "message", threadId: "t1", message: { id: "a2", parentId: "a1", at: T0 + 9_000, role: "bot", kind: "text", text: "The cake is ordered too.", replyTurnId: "turn-1", replySource: "answer" } }, 6);
  await emit({ kind: "runtime", event: { type: "turn.completed", threadId: "t1", turnId: "turn-1", ok: true, createdAt: at(9_000) } }, 7);
  await emit({ kind: "bot", bot: { id: "b1", threadId: "t1", busy: false, activity: "idle", workingThreadId: null, activeLeafId: "a2" } }, 8);
  await act(async () => vi.advanceTimersByTimeAsync(600));
  const drawn = [...host.querySelectorAll("[data-mid]")].map((el) => el.getAttribute("data-mid"));
  expect(drawn).toEqual(["q1", "a1", "u2", "a2"]);
});

it("offers a scrolled-in permission in its own row and leaves the message box free", async () => {
  const card: Message = {
    id: "read", parentId: null, at: T0 - 1, role: "bot", kind: "options",
    card: { title: "Approval needed", subtitle: "Read notes", options: ["Allow", "Deny"], tool: "Read", requestId: "r1" },
  };
  await mount({ ...bot, messages: [{ ...question, parentId: card.id }] });
  await act(async () => store.dispatch({ type: "olderMessages", threadId: bot.threadId, before: question.id, messages: [card], hasMore: false }));
  expect(host.querySelector("[data-pending-approval]")).toBeNull();
  const row = host.querySelector('[data-mid="read"]')!;
  expect([...row.querySelectorAll("button")].map(button => button.textContent)).toEqual(expect.arrayContaining(["Cancel turn", "Deny", "Allow once"]));
});
