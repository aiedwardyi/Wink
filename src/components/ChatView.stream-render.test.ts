// @vitest-environment happy-dom
import { act, createElement, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LiveFrame } from "@/lib/live-events";
import type { PeerPreviewFrame } from "@/state/peer-preview";
import { StoreProvider, useStore, useStreaming, type Bot, type Group, type Message } from "@/state/store";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

const renders = vi.hoisted(() => ({ composer: 0, picker: 0 }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- counts the real Composer's renders; it still renders.
vi.mock("./Composer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./Composer")>();
  return { ...actual, Composer: (props: Parameters<typeof actual.Composer>[0]) => { renders.composer++; return createElement(actual.Composer, props); } };
});
// oxlint-disable-next-line anti-slop/no-module-mocking -- counts the real ModelPicker's renders; it still renders.
vi.mock("./ModelPicker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ModelPicker")>();
  return { ...actual, ModelPicker: (props: Parameters<typeof actual.ModelPicker>[0]) => { renders.picker++; return createElement(actual.ModelPicker, props); } };
});
// oxlint-disable-next-line anti-slop/no-module-mocking -- Markdown highlighting is not what this test checks.
vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const FRAMES = 60;
const user = (id: string): Message => ({ id, at: 1, role: "user", kind: "text", text: "Write a lot" });
const bot = (id: string, busy: boolean): Bot => ({
  id, threadId: `thread-${id}`, name: id.toUpperCase(), title: "", description: "", notifications: false, color: "blue", unread: false,
  busy, activity: busy ? "working" : "idle", modelSelection: { instanceId: "inst", model: "m" }, messages: [user(`u-${id}`)],
});
const room = (member: Bot): Group => ({
  id: "g", threadId: "thread-g", name: "Room", memberIds: [member.id], defaultResponder: { kind: "everyone" },
  bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, busyBotId: member.id, messages: [user("u-g")],
});

let stream: ReturnType<typeof useStreaming>;
let unmount: (() => Promise<void>) | null = null;

beforeEach(() => {
  localStorage.setItem("omb-reply-style", "live");
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await unmount?.();
  unmount = null;
  FakeEventSource.last = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function emit(frame: LiveFrame) {
  await act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify(frame), lastEventId: "" }));
}

async function mount(bots: Bot[], groups: Group[], view: ReturnType<typeof createElement>) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots?messages=200"
    ? Response.json({ bots, groups, computerControl: {} })
    : new Response("{}", { status: 404 })));
  function Probe() {
    stream = useStreaming();
    return null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, view, createElement(Probe))));
  await emit({ kind: "hello", resumed: false, cursor: "s:0" });
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return host;
}

// One delta per frame, typed out as it lands.
async function streamInto(threadId: string) {
  await emit({ kind: "runtime", event: { type: "turn.started", threadId, turnId: `turn-${threadId}` } });
  await act(async () => { await vi.advanceTimersByTimeAsync(16); });
  const before = { ...renders };
  for (let i = 0; i < FRAMES; i++) {
    await emit({ kind: "runtime", event: { type: "content.delta", threadId, turnId: `turn-${threadId}`, streamKind: "assistant_text", delta: "word ".repeat(3) } });
    await act(async () => { await vi.advanceTimersByTimeAsync(16); });
  }
  expect(stream.streaming[threadId]?.length).toBeGreaterThan(100);
  return { composer: renders.composer - before.composer, picker: renders.picker - before.picker };
}

describe("open chat while replies stream", () => {
  it("does not re-render an idle chat's header or composer for another chat's stream", async () => {
    const a = bot("a", false);
    await mount([a, bot("b", true)], [], createElement(ChatView, { bot: a }));
    expect(renders.composer).toBeGreaterThan(0);
    expect(await streamInto("thread-b")).toEqual({ composer: 0, picker: 0 });
  });

  it("re-renders its own header and composer a bounded number of times while its reply streams", async () => {
    const a = bot("a", true);
    const host = await mount([a], [], createElement(ChatView, { bot: a }));
    const counts = await streamInto("thread-a");
    expect(host.querySelector('[data-mid="stream:thread-a:u-a"]')?.textContent).toContain("word word");
    expect(counts.composer).toBeLessThanOrEqual(4);
    expect(counts.picker).toBeLessThanOrEqual(4);
  });

  it("does not re-render an idle room's composer for another chat's stream", async () => {
    const member = bot("m", false);
    const group = { ...room(member), busyBotId: null };
    await mount([member, bot("b", true)], [group], createElement(GroupView, { group }));
    expect(renders.composer).toBeGreaterThan(0);
    expect((await streamInto("thread-b")).composer).toBe(0);
  });

  it("re-renders a room's composer a bounded number of times while its reply streams", async () => {
    const member = bot("m", true);
    const group = room(member);
    const host = await mount([member], [group], createElement(GroupView, { group }));
    const counts = await streamInto("thread-g");
    expect(host.querySelector('[data-mid="stream:thread-g:u-g"]')?.textContent).toContain("word word");
    expect(counts.composer).toBeLessThanOrEqual(4);
  });
});

describe("another PC's answer in an open chat", () => {
  // Frames as the server writes them; LiveFrame keeps only the transport fields.
  const frame = (fields: PeerPreviewFrame | { kind: "message"; threadId: string; message: Message }): LiveFrame => fields;
  const peerDelta = (offset: number, text: string) => frame({
    kind: "peer.preview",
    threadId: "thread-a",
    delta: { source: "pc-a", threadId: "thread-a", turnId: "turn-1", itemId: "text", offset, text },
  });

  it.each(["sending PC", "second PC", "sync off", "reply saved first"] as const)("keeps every row in its first position through a mid-reply send (%s)", async (pc) => {
    const threadId = "thread-a";
    const text = "Checking the list";
    const follow = "Include the totals";
    let store: ReturnType<typeof useStore>;
    const positions: string[][] = [];
    function OpenChat() {
      store = useStore();
      const shown = store.state.bots[0];
      return shown ? createElement(ChatView, { bot: shown }) : null;
    }
    const record = () => {
      const rows = [...document.querySelectorAll("[data-mid]")].map((row) =>
        row.textContent?.includes(follow) ? "follow" : row.getAttribute("data-mid")?.startsWith("stream:") ? "reply" : row.getAttribute("data-mid")!);
      if (rows.length && rows.join() !== positions.at(-1)?.join()) positions.push(rows);
    };
    const view = createElement(Profiler, { id: "chat", onRender: record }, createElement(OpenChat));
    await mount([bot("a", true)], [], view);
    if (pc !== "sending PC") {
      await act(async () => store.dispatch({ type: "instances", instances: [{
        instanceId: "inst", driverKind: "codex", displayName: "Engine", models: { default: "m", options: [] },
        snapshot: { state: "available" }, capabilities: { queueing: true },
      }] }));
    }
    await emit({ kind: "runtime", event: { type: "turn.started", threadId, turnId: "turn-1" } });
    await emit({ kind: "runtime", event: { type: "content.delta", threadId, turnId: "turn-1", streamKind: "assistant_text", delta: text } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(document.querySelector('[data-mid^="stream:"]')?.textContent).toContain(text);
    let receipt!: (response: Response) => void;
    let sent!: Pick<Message, "sendId" | "actedAt" | "sentAfterId" | "sendSeq">;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url !== "/api/bots/a/messages") return new Response("{}", { status: 404 });
      const { sendId, actedAt, sentAfterId, sendSeq } = JSON.parse(String(init.body));
      sent = { sendId, actedAt, sentAfterId, sendSeq };
      return new Promise<Response>((resolve) => { receipt = resolve; });
    });
    await act(async () => store.dispatch({ type: "send", botId: "a", threadId, sendId: "s1", text: follow }));
    expect(document.body.textContent).toContain(follow);
    record();
    const message: Message = { ...sent, id: "u2", role: "user", kind: "text", text: follow, at: Date.now(), parentId: "u-a", steered: true };
    if (pc === "second PC") {
      await act(async () => receipt(Response.json({ threadId, message })));
      await unmount!();
      positions.length = 0;
      await mount([bot("a", false)], [], view);
      await emit(peerDelta(0, text));
      expect(document.querySelector('[data-mid^="stream:"]')?.textContent).toContain(text);
    }
    const reply: Message = { id: "reply", role: "bot", kind: "text", text, at: Date.now(), parentId: "u2", replyTurnId: "turn-1" };
    if (pc === "reply saved first") {
      message.parentId = reply.id;
      reply.parentId = "u-a";
      await emit(frame({ kind: "message", threadId, message: reply }));
      record();
    }
    await emit(frame({ kind: "message", threadId, message }));
    record();
    if (pc !== "second PC") await act(async () => receipt(Response.json({ threadId, message })));
    record();
    if (pc !== "reply saved first") await emit(frame({ kind: "message", threadId, message: reply }));
    record();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(document.querySelector('[data-mid="reply"]')?.textContent).toContain(text);
    expect(document.querySelector('[data-mid="u2"]')?.textContent).toContain(follow);
    record();
    expect(positions).toEqual([["u-a"], ["u-a", "reply"], ["u-a", "reply", "follow"]]);
    await unmount!();
    const saved = bot("a", false);
    saved.messages.push(...(pc === "reply saved first" ? [reply, message] : [message, reply]));
    await mount([saved], [], view);
    expect([...document.querySelectorAll("[data-mid]")].map((row) => row.getAttribute("data-mid"))).toEqual(["u-a", "reply", "u2"]);
  });

  // A turn here holds back the other PC's saved answer for as long as it runs, so its text stays on screen.
  const heldAnswer = (at: number) => frame({
    kind: "peer.preview",
    threadId: "thread-a",
    delta: { source: "pc-a", threadId: "thread-a", turnId: "turn-1", itemId: "text", offset: 0, text: "The list is ready.", replace: true, at },
  });
  const landed = (message: Message) => frame({ kind: "message", threadId: "thread-a", message });
  const busyChat = async () => {
    function OpenChat() {
      const shown = useStore().state.bots[0];
      return shown ? createElement(ChatView, { bot: shown }) : null;
    }
    const host = await mount([bot("a", true)], [], createElement(OpenChat));
    await emit({ kind: "runtime", event: { type: "turn.started", threadId: "thread-a", turnId: "turn-2" } });
    return host;
  };
  const rowsShown = (host: HTMLElement) => [...host.querySelectorAll("[data-mid]")].map((row) => row.getAttribute("data-mid")!.replace(/^stream:.*/, "held"));
  const lines: Message[] = [
    { id: "step", role: "bot", kind: "activity", at: 20, parentId: "u-a", tool: { name: "Read", ok: true } },
    { ...user("line-1"), at: 30, parentId: "step", steered: true },
    { id: "answer-1", role: "bot", kind: "text", text: "On it", at: 40, parentId: "line-1", replyTurnId: "turn-2" },
    { ...user("line-2"), at: 50, parentId: "answer-1", steered: true },
    { id: "note", role: "bot", kind: "note", text: "A helper reported", at: 60, parentId: "line-2" },
    { ...user("line-3"), at: 70, parentId: "note", steered: true },
  ];

  it("shows the working line under the newest row while a turn runs here and another PC's answer waits", async () => {
    const host = await busyChat();
    const working = () => [...host.querySelectorAll("[data-turn-mascot]")].filter((line) => line.getAttribute("aria-hidden") !== "true");
    expect(working()).toHaveLength(1);
    await emit(heldAnswer(10));
    for (const line of [undefined, ...lines]) {
      if (line) await emit(landed(line));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect.soft(working(), line?.id).toHaveLength(1);
      const last = [...host.querySelectorAll("[data-mid]")].at(-1)!;
      expect.soft(Boolean(working()[0] && last.compareDocumentPosition(working()[0]!) & Node.DOCUMENT_POSITION_FOLLOWING), line?.id).toBe(true);
      expect.soft(last.contains(working()[0] ?? null), line?.id).toBe(false);
    }
  });

  it.each(["open all along", "opened again mid-turn"])("keeps another PC's waiting answer above what landed after it (%s)", async (chat) => {
    const host = await busyChat();
    if (chat === "open all along") await emit(heldAnswer(10));
    for (const line of lines) {
      if (chat !== "open all along" && line.id === "line-2") await emit(heldAnswer(10));
      await emit(landed(line));
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(rowsShown(host).filter((id) => id !== "step" && id !== "note")).toEqual(["u-a", "held", "line-1", "answer-1", "line-2", "line-3"]);
    // The held answer's own row takes its place once the turn here is over.
    await emit(frame({ kind: "peer.preview", threadId: "thread-a", clear: { source: "pc-a", threadId: "thread-a", reason: "completed" } }));
    expect(rowsShown(host)).not.toContain("held");
  });

  it("matches each pending follow-up to its own reply after a merge", async () => {
    const saved = bot("a", false);
    saved.messages.push(
      { ...user("first"), parentId: "u-a", sendId: "s1", sendSeq: 1, sentAfterId: "stream:one:u-a" },
      { ...user("second"), parentId: "first", sendId: "s2", sendSeq: 2, sentAfterId: "stream:two:first" },
      { id: "a1", role: "bot", kind: "text", text: "One", at: 3, parentId: "second", replyTurnId: "one" },
      { id: "a2", role: "bot", kind: "text", text: "Two", at: 4, parentId: "a1", replyTurnId: "two" },
    );
    const host = await mount([saved], [], createElement(ChatView, { bot: saved }));
    expect([...host.querySelectorAll("[data-mid]")].map((row) => row.getAttribute("data-mid"))).toEqual(["u-a", "a1", "first", "a2", "second"]);
  });

  it.each([
    ["faster reply", "event"],
    ["faster reply", "receipt"],
    ["group send", "event"],
    ["group send", "receipt"],
    ["card tap", "event"],
  ])("keeps the typing reply above a follow-up through save and reload (%s, %s first)", async (scenario, first) => {
    const group = scenario === "group send";
    const card = scenario === "card tap";
    const member = bot("a", scenario !== "faster reply");
    const chat = group ? room(member) : member;
    const { threadId, messages } = chat;
    if (card) messages.push({
      id: "ask", role: "bot", kind: "options", at: 2, parentId: "u-a",
      card: { title: "Question", subtitle: "Which list?", options: ["Totals", "Details"], askUser: true, staysOpen: true },
    });
    const tail = messages.at(-1)!.id;
    let store: ReturnType<typeof useStore>;
    function Open() {
      store = useStore();
      const current = group ? store.state.groups[0] : store.state.bots[0];
      if (!current) return null;
      return "memberIds" in current ? createElement(GroupView, { group: current }) : createElement(ChatView, { bot: current });
    }
    const open = () => mount([member], "memberIds" in chat ? [chat] : [], createElement(Open));
    const order = () => [...document.querySelectorAll("[data-mid]")].flatMap((row) => {
      const id = row.getAttribute("data-mid")!;
      if (id.startsWith("stream:")) return "reply";
      if (id === "s1") return "follow";
      return ["reply", "faster", "follow"].includes(id) ? id : [];
    });
    await open();
    await act(async () => store.dispatch({ type: "instances", instances: [{
      instanceId: "inst", driverKind: "codex", displayName: "Engine", models: { default: "m", options: [] },
      snapshot: { state: "available" }, capabilities: { queueing: true },
    }] }));
    const text = "Checking the list";
    if (scenario === "faster reply") await emit(peerDelta(0, text));
    else {
      await emit({ kind: "runtime", event: { type: "turn.started", threadId, turnId: "turn-1" } });
      await emit({ kind: "runtime", event: { type: "content.delta", threadId, turnId: "turn-1", streamKind: "assistant_text", delta: text } });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    }
    expect(order()).toEqual(["reply"]);
    let receipt!: (response: Response) => void;
    let sent!: Pick<Message, "sendId" | "actedAt" | "sentAfterId" | "sendSeq" | "text">;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!url.endsWith("/messages")) return new Response("{}", { status: 404 });
      const { sendId, actedAt, sentAfterId, sendSeq, text } = JSON.parse(String(init.body));
      sent = { sendId, actedAt, sentAfterId, sendSeq, text };
      return new Promise<Response>((resolve) => { receipt = resolve; });
    });
    if (card) {
      const choice = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Totals");
      await act(async () => choice!.click());
    } else {
      const send = { threadId, sendId: "s1", text: "Totals" };
      await act(async () => store.dispatch(group ? { type: "sendGroup", groupId: "g", ...send } : { type: "send", botId: "a", ...send }));
      expect.soft(order()).toEqual(["reply", "follow"]);
    }
    const follow: Message = { ...sent, role: "user", kind: "text", id: "follow", at: Date.now(), parentId: tail, steered: group || card, answersCard: card ? "ask" : undefined };
    const land = async (message: Message) => {
      messages.push(message);
      await emit(frame({ kind: "message", threadId, message }));
    };
    const confirm = () => act(async () => receipt(Response.json({ threadId, message: follow })));
    if (first === "receipt") {
      await confirm();
      expect.soft(order()).toEqual(["reply", "follow"]);
    }
    await land(follow);
    if (first === "event") await confirm();
    expect.soft(order()).toEqual(["reply", "follow"]);
    expect.soft(sent).toMatchObject({ sendId: expect.any(String), actedAt: expect.any(Number), sendSeq: 1, sentAfterId: `stream:turn-1:${tail}`, text: "Totals" });
    const expected = ["reply", "follow"];
    if (scenario === "faster reply") {
      await land({ id: "faster", role: "bot", kind: "text", text: "Done", at: Date.now(), parentId: follow.id, replyTurnId: "turn-2" });
      expected.push("faster");
      expect.soft(order()).toEqual(expected);
    }
    await land({ id: "reply", role: "bot", kind: "text", text, at: Date.now(), parentId: messages.at(-1)!.id, replyTurnId: "turn-1" });
    expect.soft(order()).toEqual(expected);
    await unmount!();
    await open();
    expect(order()).toEqual(expected);
  });

  it("types in the live row this PC's own answers use, then becomes the saved answer with one copy", async () => {
    const a = bot("a", false);
    // The chat as the app shows it: the store's bot, so saved rows draw too.
    function OpenChat() {
      const shown = useStore().state.bots.find((candidate) => candidate.id === "a");
      return shown ? createElement(ChatView, { bot: shown }) : null;
    }
    const host = await mount([a], [], createElement(OpenChat));
    const rowsBefore = host.querySelectorAll("[data-mid]").length;
    let offset = 0;
    for (const word of ["Hello ", "there ", "my ", "friend"]) {
      await emit(peerDelta(offset, word));
      offset += word.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(16); });
    }
    const live = host.querySelector('[data-mid="stream:thread-a:u-a"]');
    expect(live?.textContent).toContain("Hello there my friend");
    expect(host.querySelectorAll("[data-mid]").length).toBe(rowsBefore + 1);

    await emit(frame({ kind: "message", threadId: "thread-a", message: { id: "a1", parentId: "u-a", at: 2, role: "bot", kind: "text", text: "Hello there my friend, done." } }));
    expect(host.querySelector('[data-mid^="stream:"]')).toBeNull();
    expect(host.querySelectorAll('[data-mid="a1"]')).toHaveLength(1);
    expect(host.textContent?.split("Hello there my friend")).toHaveLength(2);
    // A clear from the other PC after the saved answer changes nothing.
    await emit(frame({ kind: "peer.preview", threadId: "thread-a", clear: { source: "pc-a", threadId: "thread-a", turnId: "turn-1", reason: "completed" } }));
    expect(host.querySelectorAll('[data-mid="a1"]')).toHaveLength(1);
    expect(host.querySelector('[data-mid^="stream:"]')).toBeNull();
  });
});
