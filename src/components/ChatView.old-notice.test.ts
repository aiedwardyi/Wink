// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, useStore, visibleMessages, type Bot, type Group, type Message } from "@/state/store";
import { conversationPreview, roomConversationPreview } from "@/lib/conversation-preview";
import { startEdit, typeEdit } from "@/lib/drafts";
import { groupUnreadCount, unreadReplyCount } from "@/lib/unread";
import { readSnapshotCache } from "@/state/snapshot-cache";
import { CONFLICT_NOTICE, CONFLICT_NOTICE_V2 } from "../../shared/sync-notice";
import { ChatView, clearLivePaneCache } from "./ChatView";
import { GroupView } from "./GroupView";

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() { FakeEventSource.last = this; }
}

type View = "chat" | "group";
const views: View[] = ["chat", "group"];
const threadId = "thread-a";
const from = { botId: "a", name: "A", color: "blue" as const };
/** Rows hang below each other in a chat; a group's rows are flat. */
const chain = (view: View, rows: Message[]) => rows.map((row, i) => view === "chat"
  ? { ...row, parentId: rows[i - 1]?.id ?? null }
  : { ...row, ...(row.role === "bot" && row.tool?.name !== `error: ${CONFLICT_NOTICE_V2}` && { from, turnLineId: "ask" }) });
const ask: Message = { id: "ask", at: 1, role: "user", kind: "text", text: "Order the flour." };
const answer: Message = { id: "answer", at: 2, role: "bot", kind: "text", text: "The flour is ordered." };
const failed: Message = { id: "failed", at: 2, role: "bot", kind: "activity", tool: { name: "error: the engine stopped", ok: false } };
const notice = (id: string, at: number, text = CONFLICT_NOTICE_V2): Message => ({ id, at, role: "bot", kind: "activity", tool: { name: `error: ${text}`, ok: false } });
const notices = [notice("n1", 3), notice("n2", 4), notice("n3", 5)];

const bot = (view: View, messages: Message[], hasMore = false) => ({
  id: "a", threadId: view === "chat" ? threadId : "thread-own", name: "A", title: "", description: "", notifications: false, color: "blue", unread: true,
  modelSelection: { instanceId: "inst", model: "m" }, messages: view === "chat" ? messages : [], activeLeafId: view === "chat" ? messages.at(-1)?.id : undefined, hasMore: view === "chat" && hasMore,
}) as unknown as Bot;
const group = (messages: Message[], hasMore = false) => ({
  id: "g", threadId, replying: [], replyDrafts: [], name: "Room", memberIds: ["a"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: true, createdAt: 1, setupCompletedAt: 1, messages, hasMore,
}) as unknown as Group;

let store: ReturnType<typeof useStore>;
let unmount: (() => Promise<void>) | undefined;
let calls: string[] = [];
const openPane = vi.fn();

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  clearLivePaneCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const emit = (frame: object) => act(async () => { FakeEventSource.last.onmessage!({ data: JSON.stringify(frame), lastEventId: "" }); });

async function open(view: View, thread: Message[], page = thread.length, busy = false) {
  calls = [];
  const loaded = thread.slice(-page);
  const more = page < thread.length;
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  localStorage.setItem("omb-reply-style", "live");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url} ${init?.body ?? ""}`);
    if (url === "/api/bots?messages=200") return Response.json({ bots: [{ ...bot(view, loaded, more), busy }], groups: view === "group" ? [{ ...group(loaded, more), busyBotId: busy ? "a" : null }] : [], computerControl: {} });
    const around = /messages\?around=(\w+)/.exec(url)?.[1];
    if (around) return Response.json({ messages: thread.slice(0, thread.findIndex((row) => row.id === around) + 5), hasMore: false });
    const before = /messages\?limit=\d+&before=(\w+)/.exec(url)?.[1];
    const stop = thread.findIndex((row) => row.id === before);
    if (before) return Response.json({ messages: thread.slice(Math.max(0, stop - page), stop), hasMore: stop > page });
    return init?.method === "POST" ? Response.json({ error: "Not now." }, { status: 503 }) : new Promise<Response>(() => {});
  }));
  function Live() {
    store = useStore();
    const chat = store.state.bots[0];
    const room = store.state.groups[0];
    return view === "chat" ? chat ? createElement(ChatView, { bot: chat, onOpenTerminalPane: openPane }) : null : room ? createElement(GroupView, { group: room }) : null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Live))));
  await act(async () => FakeEventSource.last.onopen!());
  await emit({ kind: "hello", resumed: false, cursor: "c1" });
  return host;
}

const shownIds = (host: HTMLElement) => [...host.querySelectorAll("[data-mid]")].map((row) => row.getAttribute("data-mid"));
const labelled = (host: HTMLElement, label: string) => [...host.querySelectorAll<HTMLElement>("button")].filter((button) => button.getAttribute("aria-label") === label || button.textContent?.trim() === label);

it.each(views)("draws no old notice in a %s, wherever it stands", async (view) => {
  const host = await open(view, chain(view, [notice("n0", 0, CONFLICT_NOTICE), ask, notice("n1", 1), answer, notice("n2", 4)]));
  expect(shownIds(host)).toEqual(["ask", "answer"]);
  expect(host.textContent).not.toContain("changed on another PC");
});

it.each(views)("takes the line above three old notices as the last one of a %s", async (view) => {
  const host = await open(view, chain(view, [ask, answer, ...notices]));
  const { bots: [chat], groups: [room] } = store.state;
  expect(view === "chat" ? conversationPreview(chat!) : roomConversationPreview(room!)).toContain("The flour is ordered.");
  expect(view === "chat" ? unreadReplyCount(true, 1, chat!.messages) : groupUnreadCount({ ...room!, readAt: 1 })).toBe(1);
  await act(async () => labelled(host, "Reply to message")[1]!.click());
  expect(host.textContent).toContain("Replying to A");
  const later: Message = { id: "later", at: 9, role: "bot", kind: "text", text: "It comes on Monday.", ...(view === "chat" ? { parentId: "n3" } : { from }) };
  await emit({ kind: "message", threadId, message: later });
  expect(shownIds(host)).toEqual(["ask", "answer", "later"]);
});

it("offers Regenerate on the answer above old notices", async () => {
  const host = await open("chat", chain("chat", [ask, answer, ...notices]));
  const [regenerate] = labelled(host, "Regenerate response");
  await act(async () => regenerate!.click());
  expect(calls.some((call) => call.startsWith("POST /api/bots/a/messages/ask/edit"))).toBe(true);
});

it.each(views)("offers Retry on the failed turn above old notices in a %s", async (view) => {
  const host = await open(view, chain(view, [ask, failed, ...notices]));
  const [retry] = labelled(host, "Retry");
  await act(async () => retry!.click());
  expect(calls.some((call) => call.startsWith(view === "chat" ? "POST /api/bots/a/messages/ask/edit" : "POST /api/groups/g/messages"))).toBe(true);
});

it.each(views)("draws a live answer below old notices in a %s", async (view) => {
  const host = await open(view, chain(view, [ask, answer, ...notices]), undefined, true);
  const event = { threadId, turnId: "turn-1", createdAt: Date.now() };
  await emit({ kind: "runtime", event: { ...event, type: "turn.started" } });
  await emit({ kind: "runtime", event: { ...event, type: "content.delta", streamKind: "assistant_text", delta: "Checking the oven." } });
  await vi.waitFor(() => expect(host.textContent).toContain("Checking"));
});

it.each(views)("goes on to the next page of a %s when the loaded one holds only old notices", async (view) => {
  const many = Array.from({ length: 50 }, (_, i) => notice(`many${i}`, 3 + i));
  const host = await open(view, chain(view, [ask, answer, ...many]), 50);
  await vi.waitFor(() => expect(shownIds(host)).toEqual(["ask", "answer"]));
});

it.each(views)("jumps to an old line and back to the latest one of a %s", async (view) => {
  const old = Array.from({ length: 300 }, (_, i): Message => ({ id: `old${i}`, at: 1, role: "user", kind: "text", text: `line ${i};` }));
  old[7] = notice("old7", 1);
  const host = await open(view, chain(view, [...old, ask, answer, ...notices]), 50);
  await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: "old5" }));
  await vi.waitFor(() => expect(host.textContent).toContain("line 5;"));
  expect(host.textContent).not.toContain("changed on another PC");
  await act(async () => labelled(host, "Jump to latest messages")[0]!.click());
  await vi.waitFor(() => expect(shownIds(host).at(-1)).toBe("answer"));
});

it("opens no terminal from a jumped to helper whose pane closed", async () => {
  const session = "5d09c0d0-2844-43b0-982e-88305df70570";
  const started: Message = { id: "started", at: 1, role: "bot", kind: "launch", text: `Launched BAKE | Opus 5.5 | high\nSession: ${session}`, workerActivity: { state: "ended", at: 2, open: false } };
  const done: Message = { id: "done", at: 2, role: "bot", kind: "note", text: "[pane 5d09c0d0] [BAKE] from A (a): DONE branch=x sha=y dirty=no", workerSessionId: session };
  const later = Array.from({ length: 300 }, (_, i): Message => ({ id: `later${i}`, at: 3, role: "user", kind: "text", text: `line ${i};` }));
  const host = await open("chat", chain("chat", [ask, started, done, ...later]), 50);
  await act(async () => store.dispatch({ type: "setTerminalPanes", panes: {}, threads: { [threadId]: [{ sessionId: session, label: "BAKE | Opus 5.5 | high", botId: "a" }] } }));
  await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: "done" }));
  const row = await vi.waitFor(() => {
    const found = host.querySelector<HTMLElement>("[data-worker-run] > button");
    expect(found).not.toBeNull();
    return found!;
  });
  await act(async () => row.click());
  expect(openPane).not.toHaveBeenCalled();
  expect(row.getAttribute("aria-expanded")).toBe("true");
});

it("shows a jumped to helper as ended in a group when an older line says its pane closed", async () => {
  const session = "5d09c0d0-2844-43b0-982e-88305df70570";
  const launch = (id: string, nick: string): Message => ({ id, at: 1, role: "bot", kind: "launch", text: `Launched ${nick} | Opus 5.5 | high\nLabel: ${nick} | Opus 5.5 | high\nSession: ${session}` });
  const later = Array.from({ length: 300 }, (_, i): Message => ({ id: `later${i}`, at: 3, role: "user", kind: "text", text: `line ${i};` }));
  const host = await open("group", chain("group", [ask, { ...launch("first", "BAKE"), workerActivity: { state: "ended", at: 2, open: false } }, launch("second", "COOL"), ...later]), 50);
  await act(async () => store.dispatch({ type: "setTerminalPanes", panes: {}, threads: { [threadId]: [{ sessionId: session, label: "COOL | Opus 5.5 | high", botId: "a" }] } }));
  await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: "second" }));
  await vi.waitFor(() => expect(host.querySelectorAll("[data-worker-run]")).toHaveLength(2));
  expect([...host.querySelectorAll("[data-worker-run] [data-worker-state]")].map((row) => row.getAttribute("data-worker-state"))).toEqual(["ended", "ended"]);
});

it.each(["chat", "group", "peer"] as const)("names a sent picture by its own file name in a %s", async (where) => {
  const view = where === "group" ? "group" : "chat";
  const shop: Message = { id: "shop", at: 1, role: "user", kind: "text", text: 'Look\n\n<attached-image path="C:\\data\\attachments\\5d09c0d0-2844-43b0-982e-88305df70570.png" name="shop.png" />', ...(where === "peer" && { from }) };
  const host = await open(view, chain(view, [shop, answer]));
  const picture = host.querySelector<HTMLElement>('[data-mid="shop"] button:has(img)')!;
  expect([picture.getAttribute("aria-label"), picture.title, picture.querySelector("img")!.alt]).toEqual(["Preview attached image shop.png", "Preview shop.png", "shop.png"]);
});

describe("two versions of a line, the first below old notices only this PC has", () => {
  const first: Message = { id: "first", at: 6, role: "user", kind: "text", text: "Six apricots.", parentId: "n2", sendId: "send-six" };
  const second: Message = { ...first, id: "second", at: 9, text: "Seven apricots.", parentId: "answer", sendId: "send-seven" };
  const [six, seven] = [first, second].map((line): Message => ({ id: `${line.id}-answer`, at: line.at + 1, role: "bot", kind: "text", text: "Ordered.", parentId: line.id }));
  const thread = [...chain("chat", [ask, answer, ...notices.slice(0, 2)]), first, six!, second, seven!];
  const step = (host: HTMLElement, title: string) => act(async () => host.querySelector<HTMLElement>(`button[title="${title}"]`)!.click());

  it("has arrows between them", async () => {
    const host = await open("chat", thread);
    expect(host.textContent).toContain("2/2");
    await step(host, "Previous version");
    expect(shownIds(host)).toEqual(["ask", "answer", "first", "first-answer"]);
    expect(host.textContent).toContain("1/2");
    await step(host, "Next version");
    expect(shownIds(host)).toEqual(["ask", "answer", "second", "second-answer"]);
    expect(store.state.bots[0]!.messages).toEqual(thread);
  });

  it("moves words typed into the one to the other when that takes its place", async () => {
    const host = await open("chat", thread);
    await emit({ kind: "thread", threadId, activeLeafId: "first-answer" });
    await act(async () => typeEdit(startEdit(threadId, visibleMessages(store.state.bots[0]!)[2]!), "Eight apricots.", []));
    await emit({ kind: "thread", threadId, activeLeafId: "second-answer" });
    expect([...host.querySelectorAll("textarea")].map((box) => box.value)).toContain("Eight apricots.");
  });
});

it("keeps a line sent below an old notice above the reply that landed after it", async () => {
  const landed: Message = { ...answer, id: "landed", at: 25, text: "The oven is hot." };
  const sent: Message = { ...ask, id: "sent", at: 35, text: "And sugar.", sendId: "send-1", sendSeq: 1, actedAt: 30, sentAfterId: "n1" };
  const host = await open("chat", chain("chat", [ask, answer, notice("n1", 20), landed, sent]));
  expect(shownIds(host)).toEqual(["ask", "answer", "sent", "landed"]);
});

it("counts the same unread replies as a chat that never had the old notice", () => {
  const rows = (between: Message[]) => visibleMessages(bot("chat", chain("chat", [ask, { ...answer, at: 50 }, { ...answer, id: "more", at: 51 }, ...between, { ...answer, id: "new", at: 30 }])));
  expect(unreadReplyCount(true, 20, rows([notice("n1", 15)]))).toBe(unreadReplyCount(true, 20, rows([])));
});

it("keeps the whole chat in the copy it opens with next time", async () => {
  const rows = chain("chat", [ask, notice("n1", 1), answer, notice("n2", 4)]);
  await open("chat", [...rows.slice(0, 1), ...rows], rows.length);
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  await vi.waitFor(() => expect(visibleMessages(readSnapshotCache()!.bots[0]!).map((row) => row.id)).toEqual(["ask", "answer"]));
});
