// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as questions from "@/lib/open-question";
import { liveReply } from "@/lib/turn-stage";
import { SNAPSHOT_CACHE_KEY } from "./snapshot-cache";
import { StoreProvider, useStore, useStreaming, visibleMessages, type Bot, type Group } from "./store";

class FakeEventSource {
  static last: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

let root: Root;
let store: ReturnType<typeof useStore>;
let stream: ReturnType<typeof useStreaming>;
let seq = 0;

beforeEach(() => {
  localStorage.setItem("omb-reply-style", "live");
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  seq = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.innerHTML = "";
});

const emit = (frame: object) => act(() => FakeEventSource.last.onmessage!({ data: JSON.stringify(frame), lastEventId: "s:" + ++seq }));
const asked = { id: "u1", at: 1, role: "user" as const, kind: "text" as const, text: "List fruit" };
const bot = (busy: boolean) => ({ id: "b1", threadId: "t1", name: "Nadia", busy, unread: false, modelSelection: { instanceId: "over", model: "m" }, messages: [asked] }) as unknown as Bot;
const crew = () => ({ id: "g1", threadId: "t2", name: "Fruit", memberIds: ["b1"], defaultResponder: { kind: "mentions" }, unread: false, messages: [asked] }) as unknown as Group;

function Probe() {
  store = useStore();
  stream = useStreaming();
  return null;
}

async function open(busy: boolean) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("/api/bots?")
    ? Response.json({ bots: [bot(busy)], groups: [crew()], computerControl: {} })
    : Response.json({ instances: [], routines: [], runs: [] })));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await emit({ kind: "hello", resumed: false, cursor: "s:0" });
  await vi.waitFor(() => expect(store.state.bots.map((b) => b.id)).toEqual(["b1"]));
}

const rowsOf = (threadId: string) => (threadId === "t1" ? store.state.bots[0]!.messages : store.state.groups[0]!.messages) ?? [];
/** The words on the screen: the saved answers and the line being written, once it stands still. */
async function shown(threadId: string) {
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  const rows = rowsOf(threadId);
  const live = liveReply(stream, threadId, rows.at(-1)?.id)?.text ?? "";
  return [...rows.filter((row) => row.role === "bot" && row.kind === "text").map((row) => row.text), ...(live ? ["~" + live] : [])].join(" | ");
}

const event = (threadId: string, body: object) => ({ kind: "runtime", event: { threadId, turnId: "turn1", ...body } });
const text = (threadId: string, itemId: string, delta: string) => event(threadId, { type: "content.delta", streamKind: "assistant_text", itemId, delta });
const saved = (threadId: string, words: string, stopped?: true) => ({ kind: "message", threadId, message: { id: "a1", parentId: "u1", at: 2, role: "bot", kind: "text", text: words, ...(stopped && { stopped }), ...(threadId === "t2" && { from: { botId: "b1", name: "Nadia", color: "blue" } }) } });

it.each(["one", "two", "parent first"])("keeps the visible reply through the send receipt (%s)", async order => {
  await open(true);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  await emit(event("t1", { type: "turn.started" }));
  await emit(text("t1", "piece", "Apple"));
  await act(async () => { vi.advanceTimersToNextFrame(); });
  const first = { ...asked, id: "u2", parentId: "u1", text: "Winter", steered: true, sentAfterId: "stream:turn1:u1" };
  if (order === "two") await emit({ kind: "message", threadId: "t1", message: first });
  const before = order === "two" ? ["u1", "u2"] : ["u1"];
  const parent = saved("t1", "Apple");
  parent.message.parentId = before.at(-1)!;
  expect(liveReply(stream, "t1", parent.message.parentId)?.text).toBe("Apple");
  const message = { ...first, id: "u3", parentId: "a1", text: "Sky", sentAfterId: "stream:turn1:" + parent.message.parentId };
  vi.stubGlobal("fetch", async () => Response.json({ ok: true, threadId: "t1", message }));
  if (order === "parent first") await emit(parent);
  await act(async () => store.dispatch({ type: "send", botId: "b1", text: message.text }));
  const path = () => visibleMessages(store.state.bots[0]!).map(row => row.id);
  if (order !== "parent first") {
    expect.soft(path()).toEqual([...before, "u3"]);
    expect.soft(liveReply(stream, "t1", message.id)?.text).toBe("Apple");
    await emit(parent);
  }
  expect(path()).toEqual([...before, "a1", "u3"]);
});

it.each([["private", "t1", false], ["private", "t1", true], ["group", "t2", false], ["group", "t2", true]] as const)("the screen after each step, %s chat (%s), reconnect line %s", async (_where, threadId, retry) => {
  await open(false);
  await emit(event(threadId, { type: "turn.started" }));
  const steps: Record<string, string> = {};
  const step = async (name: string, frame: object) => {
    await emit(frame);
    steps[name] = await shown(threadId);
  };
  await step("Apple", text(threadId, "piece-1", "Apple"));
  await step("Ban", text(threadId, "piece-1", "Ban"));
  if (retry) await step("reconnecting", event(threadId, { type: "turn.retrying", message: "Reconnecting... 1/5" }));
  await step("Pear", text(threadId, "piece-2", "Pear"));
  await step("Plum", text(threadId, "piece-2", " Plum"));
  await step("complete", event(threadId, { type: "item.completed", itemId: "piece-2", itemType: "assistant_text", text: "Pear Plum" }));
  await step("saved", saved(threadId, "Pear Plum"));
  await step("ended", event(threadId, { type: "turn.completed", ok: true }));
  expect({ Apple: steps.Apple, Ban: steps.Ban, Pear: steps.Pear, Plum: steps.Plum, ended: steps.ended }).toEqual({ Apple: "~Apple", Ban: "~AppleBan", Pear: "~Pear", Plum: "~Pear Plum", ended: "Pear Plum" });
});

it.each([["private", "t1"], ["group", "t2"]] as const)("the screen when I press Stop before the new piece is complete, %s chat (%s)", async (_where, threadId) => {
  await open(false);
  await emit(event(threadId, { type: "turn.started" }));
  for (const [item, words] of [["piece-1", "Apple"], ["piece-1", "Ban"], ["piece-2", "Pear"], ["piece-2", " Plum"]] as const) await emit(text(threadId, item, words));
  const before = await shown(threadId);
  await emit(saved(threadId, "Pear Plum", true));
  await emit(event(threadId, { type: "turn.completed", ok: false }));
  const after = await shown(threadId);
  expect({ before, after }).toEqual({ before: "~Pear Plum", after: "Pear Plum" });
});

it.each([true, false])("skips archived chat histories on the first offline render, live reply %s", async (live) => {
  const bots = Array.from({ length: 300 }, (_, i) => {
    const messages = Array.from({ length: i ? 30 : 50 }, (_, n) => ({
      ...asked, id: "m" + n, at: n + 1, parentId: n ? "m" + (n - 1) : null, text: "메모 " + n,
    }));
    return { ...bot(false), id: "b" + i, threadId: "t" + i, hidden: i > 0, activeLeafId: messages.at(-1)!.id, messages };
  });
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots, groups: [], selectedId: "b0", live: live ? { t0: "Half" } : undefined }));
  vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
  const walk = vi.spyOn(questions, "walkVisible");
  let first: number | undefined;
  function List() {
    store = useStore();
    visibleMessages(store.state.bots[0]!);
    first ??= walk.mock.calls.length;
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(List))));
  expect(store.state.bots.length).toBe(300);
  expect(store.state.bots.every((b) => b.messages.length === (b.hidden ? 30 : 50))).toBe(true);
  expect(first).toBeLessThanOrEqual(1);
});

it("keeps the same stored history on offline reopen when only the live draft exceeds quota", async () => {
  const chats = ["b1", "b2"].map((id, i) => ({
    ...bot(!i), id, threadId: "t" + (i + 1), activeLeafId: "m49",
    messages: Array.from({ length: 50 }, (_, n) => ({
      ...asked, id: "m" + n, at: n + 1, role: n ? "bot" : "user", parentId: n ? "m" + (n - 1) : null, text: "메모 " + n,
    })),
  }));
  const mount = async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  };
  const save = () => act(async () => { window.dispatchEvent(new Event("pagehide")); });
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  vi.stubGlobal("fetch", async (path: string) => path.startsWith("/api/bots?")
    ? Response.json({ bots: chats, groups: [], cursor: "s:0", computerControl: {} })
    : Response.json({ instances: [], routines: [], runs: [] }));
  await mount();
  await emit({ kind: "hello", resumed: false, cursor: "s:0" });
  await save();
  const quota = localStorage.getItem(SNAPSHOT_CACHE_KEY)!.length + 1024;
  const set = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === SNAPSHOT_CACHE_KEY && value.length > quota) throw new DOMException("Full", "QuotaExceededError");
    set(key, value);
  });
  await emit(event("t1", { type: "turn.started" }));
  const delta = "train ".repeat(1000);
  await emit(text("t1", "one", delta));
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await vi.waitFor(() => expect(liveReply(stream, "t1", "m49")?.text.length).toBe(delta.length));
  await save();
  await act(async () => root.unmount());
  vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
  await mount();
  expect(store.state.hydrated).toBe(false);
  expect(store.state.bots.map((b) => b.messages.length)).toEqual([50, 50]);
});

async function reopen(busy: boolean) {
  await open(true);
  await emit(text("t1", "piece", "The sky is"));
  expect(await shown("t1")).toBe("~The sky is");
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  await act(async () => root.unmount());
  await open(busy);
  expect(store.state.hydrated).toBe(true);
}

it("keeps a cut reply until the saved row reaches the reopened chat", async () => {
  await reopen(false);
  expect(await shown("t1")).toBe("~The sky is");
  await emit(saved("t1", "The sky is", true));
  expect(await shown("t1")).toBe("The sky is");
});

it("continues the same reply after reload until the saved answer arrives", async () => {
  await reopen(true);
  expect(await shown("t1")).toBe("~The sky is");
  await emit(text("t1", "piece", " blue."));
  expect(await shown("t1")).toBe("~The sky is blue.");
  await emit(saved("t1", "The sky is blue."));
  expect(await shown("t1")).toBe("The sky is blue.");
});

it("starts fresh when a different reply replaces the one on screen before reload", async () => {
  await reopen(true);
  await emit(text("t1", "replacement", "Rain"));
  expect(await shown("t1")).toBe("~Rain");
});

it.each([["after Ban", ["Pear", " Plum"]], ["after Pear", [" Plum"]]] as const)("the screen of a window opened %s", async (_when, later) => {
  await open(true);
  const steps: Record<string, string> = { opened: await shown("t1") };
  for (const words of later) {
    await emit(text("t1", "piece-2", words));
    steps[words.trim()] = await shown("t1");
  }
  await emit(saved("t1", "Pear Plum"));
  await emit(event("t1", { type: "turn.completed", ok: true }));
  steps.ended = await shown("t1");
  expect(JSON.stringify(steps)).not.toMatch(/Apple|Ban/);
  expect(steps.ended).toBe("Pear Plum");
});

it("shows only the new answer when a phone reconnects after Apple", async () => {
  await open(false);
  await emit(event("t1", { type: "turn.started" }));
  await emit(text("t1", "piece-1", "Apple"));
  const steps: Record<string, string> = { Apple: await shown("t1") };
  await emit({ kind: "hello", resumed: true, cursor: "s:" + (seq + 3) });
  const index = readFileSync("server/index.ts", "utf8");
  const replay = index.slice(index.indexOf("function replaySlot("), index.indexOf("function replayFor("));
  const frames: string[] = runInNewContext(stripTypeScriptTypes(`${replay}
    const replayBuffer = [], STREAM_ID = "s";
    for (const [i, payload] of pieces.entries()) {
      const frame = "data: " + JSON.stringify(payload);
      replayBuffer.push(replaySlot(i + 1, "runtime", payload, frame));
    }
    replayBuffer.filter(slot => slot.seq > 1).map(slot => replayFrame(slot, 1));
  `), { pieces: [text("t1", "piece-1", "Apple"), text("t1", "piece-1", "Ban"), text("t1", "piece-2", "Pear")] });
  for (const frame of frames) await emit(JSON.parse(frame.split("data: ")[1]!));
  steps.back = await shown("t1");
  await emit(text("t1", "piece-2", " Plum"));
  steps.Plum = await shown("t1");
  expect({ back: steps.back, Plum: steps.Plum }).toEqual({ back: "~Pear", Plum: "~Pear Plum" });
});

it("starts the new answer after a reconnect activity row", async () => {
  await open(false);
  await emit(event("t1", { type: "turn.started" }));
  await emit(event("t1", { type: "session.started" }));
  await emit(text("t1", "piece-1", "Apple"));
  await shown("t1");
  await emit(text("t1", "piece-1", "Ban"));
  await shown("t1");
  await emit(event("t1", { type: "turn.retrying", reason: "responseStreamDisconnected" }));
  await emit({ kind: "message", threadId: "t1", message: { id: "r1", parentId: "u1", at: 2, role: "bot", kind: "activity", tool: { name: "retrying \u2014 attempt 2/6 in 0s \u2014 responseStreamDisconnected" } } });
  await shown("t1");
  await emit(text("t1", "piece-2", "Pear"));
  const Pear = await shown("t1");
  await emit(text("t1", "piece-2", " Plum"));
  const Plum = await shown("t1");
  await emit(event("t1", { type: "item.completed", itemId: "piece-2", itemType: "assistant_text", text: "Pear Plum" }));
  await emit(saved("t1", "Pear Plum"));
  await emit(event("t1", { type: "turn.completed", ok: true }));
  expect({ Pear, Plum }).toEqual({ Pear: "~Pear", Plum: "~Pear Plum" });
});
