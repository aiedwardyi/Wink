// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createEarlierWindow, jumpWindowMessages, mergeForwardPage, useJumpWindow, useOlderMessages, useThreadMessage } from "./message-pages";
import { tailWindowStart } from "./transcript-window";
import { notePageIn } from "./use-when-back";
import { NOTICE_NAMES } from "../../shared/sync-notice";
import { missingRow } from "@/state/row-places";
import { initialState, reducer, visibleMessages, type Action, type Bot, type Message } from "@/state/store";

const row = (i: number): Message => ({ id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: i, role: "user", kind: "text", text: `row ${i};` });
const rows = (start: number, end: number) => Array.from({ length: end - start }, (_, i) => row(start + i));
const focus = { threadId: "thread-a", messageId: "m20", nonce: 1, consumed: false };

describe("mergeForwardPage", () => {
  it("appends only newer rows and dedupes both overlap and repeated ids", () => {
    expect(mergeForwardPage(rows(0, 4), [row(1), row(2), row(3), row(4), row(4), row(5)], "m3")).toEqual(rows(0, 6));
  });

  it("rejects a missing cursor instead of skipping a gap", () => {
    const held = rows(0, 4);
    expect(mergeForwardPage(held, rows(5, 8), "m3")).toBe(held);
  });

  it("reports no progress when the page ends at the cursor", () => {
    const held = rows(0, 4);
    expect(mergeForwardPage(held, rows(0, 4), "m3")).toBe(held);
  });
});

describe("jumpWindowMessages", () => {
  it("keeps the loaded active fork when a newer sibling appears in a forward page", () => {
    const held = [...rows(0, 3), { ...row(10), parentId: "m1" }];
    const loaded = [row(3), row(4)];
    expect(jumpWindowMessages(held, loaded, "m0", "m4").map((message) => message.id)).toEqual(["m0", "m1", "m2"]);
  });

  it("keeps the target's ancestors and uses the newest child without an active fork", () => {
    const held = [...rows(0, 3), { ...row(10), parentId: "m1" }];
    expect(jumpWindowMessages(held, [], "m1", "missing").map((message) => message.id)).toEqual(["m0", "m1", "m10"]);
  });
});

describe("useJumpWindow forward paging", () => {
  it("cancels a pending lookup when returning to latest", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let release!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })));
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe() {
      jump = useJumpWindow(vi.fn(), "a", "thread-a", rows(300, 500), "m499", undefined, 0, focus);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => jump.open(focus.messageId, focus.nonce));
      expect(jump.pending).toBe(true);
      await act(async () => jump.close());
      expect(jump.pending).toBe(false);
      await act(async () => release(Response.json({ messages: rows(0, 200), hasMore: false })));
      expect(jump.messages).toBeNull();
    } finally { await act(async () => root.unmount()); }
  });

  it("does not ask for a page before the first message while reconnecting", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe({ snapshot }: { snapshot: number }) {
      const loaded = snapshot ? rows(400, 600) : rows(0, 30);
      jump = useJumpWindow(vi.fn(), "a", "thread-a", loaded, null, undefined, snapshot, null);
      if (snapshot && !jump.messages) jump.hold("m0", false);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe, { snapshot: 0 })));
      await act(async () => root.render(createElement(Probe, { snapshot: 1 })));
      expect(jump.messages).toEqual(rows(0, 30));
      expect(jump.hasMore).toBe(false);
    } finally { await act(async () => root.unmount()); }
  });

  it.each(["chat", "room"])("refreshes the jump page without dropping either neighbouring page in a %s", async (view) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let release!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ messages: rows(10, 30), hasMore: true }))
      .mockResolvedValueOnce(Response.json({ messages: rows(20, 40), hasMore: true }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }))
      .mockResolvedValueOnce(Response.json({ messages: rows(0, 10), hasMore: false })));
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe({ snapshot }: { snapshot: number }) {
      jump = useJumpWindow(vi.fn(), "a", "thread-a", rows(300, 500), view === "chat" ? "m499" : null, undefined, snapshot, focus);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe, { snapshot: 0 })));
      await act(async () => jump.open(focus.messageId, focus.nonce));
      await act(async () => jump.newer(vi.fn()));
      await act(async () => root.render(createElement(Probe, { snapshot: 1 })));
      await act(async () => jump.older());
      const fresh = rows(10, 30);
      fresh[10]!.text = "edited";
      if (view === "room") {
        fresh.unshift({ ...row(10), id: "inserted-before" });
        fresh.push({ ...row(29), id: "inserted-after" });
      }
      await act(async () => release(Response.json({ messages: fresh, hasMore: true })));
      expect(jump.messages).toEqual([...rows(0, 10), ...fresh, ...rows(30, 40)]);
      expect(jump.hasMore).toBe(false);
    } finally { await act(async () => root.unmount()); }
  });

  it("asks again for the page and the refresh an open jump missed, once the PC is back", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let up = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!up) return new Response("{}", { status: 502 });
      return Response.json(String(url).includes("before=") ? { messages: rows(0, 10), hasMore: false } : { messages: rows(10, 30).map((message) => ({ ...message, text: `read ${vi.mocked(fetch).mock.calls.length}` })), hasMore: true });
    }));
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe({ snapshot }: { snapshot: number }) {
      jump = useJumpWindow(vi.fn(), "a", "thread-a", rows(300, 500), "m499", undefined, snapshot, focus);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe, { snapshot: 0 })));
      await act(async () => jump.open(focus.messageId, focus.nonce));
      notePageIn(false);
      up = false;
      await act(async () => root.render(createElement(Probe, { snapshot: 1 })));
      await act(async () => jump.older());
      expect(fetch).toHaveBeenCalledTimes(3);
      up = true;
      await act(async () => notePageIn(true));
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(jump.messages!.map((message) => message.id)).toEqual(rows(0, 30).map((message) => message.id));
      expect(jump.messages!.at(-1)!.text).not.toBe("read 1");
    } finally { await act(async () => root.unmount()); }
  });

  it.each([[404, 1], [502, 3]])("asks for a jump answered %i this often over two returns of the PC: %i", async (status, times) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "no such message" }, { status })));
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe() {
      jump = useJumpWindow(vi.fn(), "a", "thread-a", rows(300, 500), "m499", undefined, 0, focus);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => jump.open(focus.messageId, focus.nonce));
      for (let i = 0; i < 2; i++) {
        notePageIn(false);
        await act(async () => notePageIn(true));
      }
      expect(fetch).toHaveBeenCalledTimes(times);
    } finally { await act(async () => root.unmount()); }
  });

  it("opens the second of two jumps once when the first fails after the PC is back", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const answer = new Map<string, (response: Response) => void>();
    vi.stubGlobal("fetch", vi.fn((url: string) => new Promise<Response>((resolve) => { answer.set(/around=(\w+)/.exec(url)![1]!, resolve); })));
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe({ to }: { to: typeof focus }) {
      jump = useJumpWindow(vi.fn(), "a", "thread-a", rows(300, 500), "m499", undefined, 0, to);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      notePageIn(false);
      const second = { ...focus, messageId: "m120", nonce: 2 };
      await act(async () => root.render(createElement(Probe, { to: focus })));
      await act(async () => jump.open(focus.messageId, focus.nonce));
      await act(async () => root.render(createElement(Probe, { to: second })));
      await act(async () => jump.open(second.messageId, second.nonce));
      await act(async () => notePageIn(true));
      const reply = answer.get("m120")!;
      await act(async () => answer.get("m20")!(new Response("{}", { status: 502 })));
      await act(async () => reply(Response.json({ messages: rows(100, 140), hasMore: true })));
      expect(jump.messages).toEqual(rows(100, 140));
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { await act(async () => root.unmount()); }
  });

  it("joins the live head once after a single forward request with a deduped prefix", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let release!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn((url: string) => String(url).includes("around=m20")
      ? Promise.resolve(Response.json({ messages: rows(0, 200), hasMore: false }))
      : new Promise<Response>((resolve) => { release = resolve; })));
    const dispatch = vi.fn();
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe() {
      jump = useJumpWindow(dispatch, "a", "thread-a", rows(250, 500), "m499", undefined, 0, focus);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => jump.open(focus.messageId, focus.nonce));
      const beforeCommit = vi.fn();
      await act(async () => { jump.newer(beforeCommit); jump.newer(beforeCommit); });
      expect(fetch).toHaveBeenCalledTimes(2);
      await act(async () => release(Response.json({ messages: rows(100, 300), hasMore: true })));
      expect(beforeCommit).toHaveBeenCalledTimes(1);
      expect(beforeCommit.mock.calls[0]![0]).toEqual(rows(0, 500));
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "olderMessages", threadId: "thread-a", before: "m250", messages: rows(0, 250), hasMore: false });
      expect(jump.messages).toBeNull();
    } finally { await act(async () => root.unmount()); }
  });

  it.each([25, 125])("continues from the same row when a live prepend overtakes a search hit (blocks of %i)", async (size) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const blocks = [0, 17, 3, 4, 1, 2, 11, 12, 13, 14, 15, 16, 5, 6, 7, 8, 9, 10, 18];
    const saved = rows(0, blocks.length * size);
    blocks.slice(1).forEach((block, i) => { saved[block * size]!.parentId = `m${(blocks[i]! + 1) * size - 1}`; });
    const hit = size * 6.4;
    const target = { ...focus, messageId: `m${hit}` };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ messages: saved.slice(hit - 99, hit + 101), hasMore: true })));
    const dispatch = vi.fn();
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe({ start }: { start: number }) {
      jump = useJumpWindow(dispatch, "a", "thread-a", saved.slice(start), saved.at(-1)!.id, undefined, 0, target);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe, { start: 11 * size })));
      await act(async () => jump.open(target.messageId, target.nonce));
      const held = jump.messages!;
      expect(held.at(-1)?.id).toBe(`m${hit + 100}`);
      await act(async () => root.render(createElement(Probe, { start: 0 })));
      const commit = vi.fn();
      await act(async () => jump.newer(commit));
      expect(jump.forwardFailed).toBe(false);
      expect(commit).toHaveBeenCalledExactlyOnceWith([...held, ...saved.slice(hit + 101, 11 * size), ...saved.slice(18 * size)]);
      expect(jump.messages).toBeNull();
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); }
  });

  it("goes on in the live chat below a search hit when an old notice stands between", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const saved = rows(0, 300);
    saved[20] = { ...saved[20]!, role: "bot", kind: "activity", text: undefined, tool: { name: NOTICE_NAMES[1]!, ok: false } };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ messages: saved.slice(0, 100), hasMore: false })));
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe({ start }: { start: number }) {
      jump = useJumpWindow(vi.fn(), "a", "thread-a", saved.slice(start), "m299", undefined, 0, { ...focus, messageId: "m30" });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe, { start: 200 })));
      await act(async () => jump.open("m30", focus.nonce));
      await act(async () => root.render(createElement(Probe, { start: 0 })));
      const commit = vi.fn();
      await act(async () => jump.newer(commit));
      expect(jump.messages).toBeNull();
      expect(commit.mock.calls[0]![0].map((message: Message) => message.id)).toEqual(saved.filter((_, i) => i !== 20).map((message) => message.id));
    } finally { await act(async () => root.unmount()); }
  });

  it("discards a forward page after leaving its view", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let release!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn((url: string) => String(url).includes("around=m20")
      ? Promise.resolve(Response.json({ messages: rows(0, 200), hasMore: false }))
      : new Promise<Response>((resolve) => { release = resolve; })));
    const dispatch = vi.fn();
    let jump!: ReturnType<typeof useJumpWindow>;
    function Probe({ view }: { view: string }) {
      jump = useJumpWindow(dispatch, view, `thread-${view}`, rows(300, 500), "m499", undefined, 0, focus);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe, { view: "a" })));
      await act(async () => jump.open(focus.messageId, focus.nonce));
      const beforeCommit = vi.fn();
      await act(async () => jump.newer(beforeCommit));
      await act(async () => root.render(createElement(Probe, { view: "b" })));
      await act(async () => release(Response.json({ messages: rows(100, 300), hasMore: true })));
      expect(beforeCommit).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(jump.messages).toBeNull();
    } finally { await act(async () => root.unmount()); }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([[404, 1], [502, 2]])("asks for a quote answered %i this often once the PC is back: %i", async (status, times) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "no such message" }, { status })));
  function Quote() {
    return useThreadMessage("gone-thread", "m12", undefined)?.text ?? null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Quote)));
    notePageIn(false);
    await act(async () => notePageIn(true));
    expect(fetch).toHaveBeenCalledTimes(times);
  } finally { await act(async () => root.unmount()); }
});

it("shares a fetched quote only until its last view unmounts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const quoted = row(12);
  const fetch = vi.fn(async () => Response.json({ messages: [quoted] }));
  vi.stubGlobal("fetch", fetch);
  function Quote() {
    const message = useThreadMessage("quote-thread", quoted.id, undefined);
    return message?.text ?? null;
  }
  const hosts = Array.from({ length: 3 }, () => document.createElement("div"));
  const roots = hosts.map((host) => createRoot(host));
  const show = (index: number, visible: boolean) => act(async () => roots[index]!.render(visible ? createElement(Quote) : null));
  try {
    await show(0, true);
    await show(1, true);
    expect(hosts[1]?.textContent).toBe(quoted.text);
    expect(fetch).toHaveBeenCalledOnce();
    await show(0, false);
    await show(2, true);
    expect(fetch).toHaveBeenCalledOnce();
    await show(1, false);
    await show(2, false);
    await show(0, true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(hosts[0]?.textContent).toBe(quoted.text);
  } finally {
    await act(async () => roots.forEach((root) => root.unmount()));
  }
});

describe("useOlderMessages", () => {
  it("asks for the shown lines from the first one not loaded, and hands them on", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const page = { messages: [{ id: "m1" }], lines: [{ id: "m9" }], hasMore: true };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(page)));
    const dispatch = vi.fn();
    let missing: string | undefined = "m 9";
    let load: ReturnType<typeof useOlderMessages> = () => {};
    function Probe() {
      load = useOlderMessages(dispatch, "thread-a", "m2", true, () => missing);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => load());
      missing = undefined;
      await act(async () => load());
      const asked = vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url), "http://localhost").searchParams.get("from"));
      expect(asked).toEqual(["m 9", null]);
      expect(dispatch).toHaveBeenCalledWith({ type: "olderMessages", threadId: "thread-a", before: "m2", ...page });
    } finally { await act(async () => root.unmount()); }
  });

  it("goes on past a page that brings no shown line, one request at a time, and lands them together", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const after = [0, 17, 3, 4, 1, 2, 11, 12, 13, 14, 15, 16, 5, 6, 7, 8, 9, 10, 18];
    const saved = rows(0, 19).map((each, i): Message => ({ ...each, parentId: i ? `m${after[after.indexOf(i) - 1]}` : null }));
    const opened: Bot = {
      id: "a", threadId: "thread-a", name: "a", title: "", description: "", notifications: true, color: "green", unread: false,
      modelSelection: { instanceId: "codex", model: "default" }, messages: rows(11, 19), activeLeafId: "m18", hasMore: true,
    };
    let state = saved.reduce((held, message) => reducer(held, { type: "messagePatched", threadId: "thread-a", message }), { ...initialState, bots: [opened] });
    const replies: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { replies.push(resolve); })));
    const dispatch = vi.fn((action: Action) => { state = reducer(state, action); });
    let load: ReturnType<typeof useOlderMessages> = () => {};
    function Probe() {
      const bot = state.bots[0]!;
      load = useOlderMessages(dispatch, "thread-a", bot.messages[0]!.id, bot.hasMore, () => missingRow(bot.messages, bot.activeLeafId), bot);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    const measure = vi.fn();
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => load(measure));
      await act(async () => replies[0]!(Response.json({ messages: saved.slice(3, 11), hasMore: true })));
      await act(async () => load());
      const asked = vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url), "http://localhost").searchParams);
      expect(asked.map((query) => [query.get("before"), query.get("from")])).toEqual([["m11", "m10"], ["m3", "m2"]]);
      expect(dispatch).not.toHaveBeenCalled();
      await act(async () => replies[1]!(Response.json({ messages: saved.slice(0, 3), hasMore: false })));
      expect(measure).toHaveBeenCalledOnce();
      expect(dispatch).toHaveBeenCalledOnce();
      expect(visibleMessages(state.bots[0]!).map((message) => message.id)).toEqual(after.map((i) => `m${i}`));
    } finally { await act(async () => root.unmount()); }
  });

  it("asks for no page after the one on its way once its view is gone", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let release!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })));
    // m0 was edited: what was saved between it and m8 is the other version, shown nowhere
    const opened: Bot = {
      id: "a", threadId: "thread-a", name: "a", title: "", description: "", notifications: true, color: "green", unread: false,
      modelSelection: { instanceId: "codex", model: "default" }, messages: [{ ...row(8), parentId: "m0" }, ...rows(9, 12)], activeLeafId: "m11", hasMore: true,
    };
    const dispatch = vi.fn();
    let load: ReturnType<typeof useOlderMessages> = () => {};
    function Probe() {
      load = useOlderMessages(dispatch, "thread-a", "m8", true, undefined, opened);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    await act(async () => load());
    await act(async () => root.unmount());
    await act(async () => release(Response.json({ messages: rows(4, 8), hasMore: true })));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "olderMessages", threadId: "thread-a", before: "m8", messages: rows(4, 8), hasMore: true });
  });

  it("keeps an inactive thread's page without measuring the visible thread", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let release!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })));
    const dispatch = vi.fn();
    let load: ReturnType<typeof useOlderMessages> = () => {};
    function Probe({ threadId }: { threadId: string }) {
      load = useOlderMessages(dispatch, threadId, "m2", true);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    const measure = vi.fn();
    const failed = vi.fn();
    try {
      await act(async () => root.render(createElement(Probe, { threadId: "thread-a" })));
      await act(async () => load(measure, failed));
      await act(async () => root.render(createElement(Probe, { threadId: "thread-b" })));
      await act(async () => release(Response.json({ messages: rows(0, 2), hasMore: false })));
      expect(measure).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "olderMessages", threadId: "thread-a", before: "m2", messages: rows(0, 2), hasMore: false });
    } finally { await act(async () => root.unmount()); }
  });

  it("separates new cursors and skips stale page measurements", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const replies: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { replies.push(resolve); })));
    const dispatch = vi.fn();
    let head = "m2";
    let load: ReturnType<typeof useOlderMessages> = () => {};
    function Probe() {
      load = useOlderMessages(dispatch, "thread-a", head, true);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    const first = vi.fn();
    const joined = vi.fn();
    const fresh = vi.fn();
    const freshFailed = vi.fn();
    const failed = vi.fn();
    await act(async () => root.render(createElement(Probe)));
    await act(async () => load(first, failed));
    await act(async () => load(joined, failed));
    expect(fetch).toHaveBeenCalledTimes(1);
    head = "m0";
    await act(async () => root.render(createElement(Probe)));
    await act(async () => load(fresh, freshFailed));
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => replies[0](new Response(JSON.stringify({ messages: [], hasMore: false }))));
    expect(first).not.toHaveBeenCalled();
    expect(joined).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(2);
    await act(async () => replies[1](new Response(JSON.stringify({ messages: [], hasMore: false }))));
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(freshFailed).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("tells a caller that joined a failing page about the failure", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    let load: ReturnType<typeof useOlderMessages> = () => {};
    function Probe() {
      load = useOlderMessages(vi.fn(), "thread-a", "m1", true);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    const first = vi.fn();
    const joined = vi.fn();
    await act(async () => {
      load(undefined, first);
      load(undefined, joined);
    });
    expect(first).toHaveBeenCalledTimes(1);
    expect(joined).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });
});

describe("createEarlierWindow", () => {
  const thread = Array.from({ length: 15_000 }, (_, i): Message => i % 25 === 0 || (i > 14_900 && i % 7 === 0)
    ? { id: `m${i}`, at: i, role: "bot", kind: "text", text: `row ${i}` }
    : { id: `m${i}`, at: i, role: "bot", kind: "activity", tool: { name: i % 3 ? "memory.save" : "Read", ok: true, summary: "Saved a note" } });
  const open = (messages: Message[]) => {
    let asked = 0;
    const renders = (message: Message) => { asked++; return message.kind === "text" || message.tool?.name === "memory.save"; };
    return { window: createEarlierWindow(messages, { terminal: false, renders, workers: [] }), asked: () => asked };
  };

  it("sizes a fresh tail from the newest rows alone", () => {
    const long = open(thread), short = open(thread.slice(-5000));
    expect(tailWindowStart(thread.length, 40, long.window.renders)).toBe(tailWindowStart(5000, 40, short.window.renders) + 10_000);
    expect(long.asked()).toBeLessThan(5000);
  });

  it("counts the same rows from the end as over the whole chat", () => {
    const flood = thread.map((message, i) => i > 4000 && i < 9000 ? { ...message, kind: "activity" as const, tool: { name: "memory.save", ok: true, summary: "Saved a note" } } : message);
    for (const messages of [thread, flood]) {
      const whole = open(messages).window, lazy = open(messages).window;
      whole.renders(0);
      const differ = messages.flatMap((_, i) => messages.length - 1 - i).filter((index) => lazy.renders(index) !== whole.renders(index));
      expect(differ).toEqual([]);
    }
  });
});
