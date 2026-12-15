// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createEarlierWindow, jumpWindowMessages, mergeForwardPage, useJumpWindow, useOlderMessages, useThreadMessage } from "./message-pages";
import { tailWindowStart } from "./transcript-window";
import type { Message } from "@/state/store";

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
