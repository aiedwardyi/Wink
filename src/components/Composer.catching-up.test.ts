// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { googlePC } from "../../server/testing/sync-hold";
import { applyLocale } from "@/lib/i18n";
import { CATCHING_UP_POLL_MS } from "@/lib/use-catching-up";
import { StoreProvider, useStore, type Bot, type Group } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const subject: Bot = {
  id: "bot-scout", threadId: "thread-scout", name: "Scout", title: "", description: "",
  notifications: false, color: "blue", unread: false, busy: false, activity: "idle",
  messages: [{ id: "last", at: 1, role: "user", kind: "text", text: "Earlier" }],
  modelSelection: { instanceId: "steers", model: "m" },
};

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  applyLocale("en");
});

type Check = { catchingUp: boolean | null; driveState: string };

async function mount(answers: Array<boolean | null | Promise<boolean> | Check>, group?: Group) {
  const asked: string[] = [];
  const sent: Array<{ sentAfterId?: string }> = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [subject], groups: group ? [group] : [], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "steers", capabilities: { queueing: true } }] });
    if (path === `/api/catching-up/${group?.threadId ?? subject.threadId}`) {
      asked.push(path);
      const answer = await (answers.length > 1 ? answers.shift()! : answers[0]);
      return Response.json(answer && typeof answer === "object" ? answer : { catchingUp: answer });
    }
    if (init?.method === "POST" && path.endsWith("/messages")) {
      sent.push(JSON.parse(String(init.body)));
      return new Promise<Response>(() => {});
    }
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let hydrated = false;
  function Probe() {
    const { state } = useStore();
    hydrated = state.hydrated;
    return createElement(Composer, group ? { group, members: [subject] } : { bot: subject });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(hydrated).toBe(true));
  const line = () => host.querySelector("[data-catching-up]");
  const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(CATCHING_UP_POLL_MS); });
  return { asked, host, line, poll, sent };
}

describe("composer catching-up line", () => {
  it.each([["bot", 503], ["group", 503], ["bot", 403], ["group", 403]] as const)("keeps the %s send anchor after a Drive %i", async (kind, status) => {
    const h = await googlePC();
    const group: Group | undefined = kind === "group" ? {
      id: "g1", threadId: "gt", name: "Room", memberIds: [subject.id], defaultResponder: { kind: "everyone" },
      bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: subject.messages,
    } : undefined;
    const thread = group?.threadId ?? subject.threadId;
    const check = () => ({ catchingUp: h.google.catchingUp(thread), driveState: h.google.status().state });
    const answers: Check[] = [];
    if (status === 503) {
      h.drive.fetch = async () => new Response(null, { status });
      h.google.resume();
      answers.push(check());
      await h.google.idle();
      expect(h.google.status().state).toBe("offline");
      expect(h.google.catchingUp(thread)).toBeNull();
    } else {
      const other = h.upload(h.headPath, h.head);
      const refuse = vi.fn(() => new Response(null, { status }));
      const fetch = h.drive.fetch;
      h.drive.fetch = async (input, init) => {
        const { pathname, searchParams } = new URL(new Request(input, init).url);
        return pathname.endsWith(`/${other.id}`) && searchParams.get("alt") === "media" ? refuse() : fetch(input, init);
      };
      for (let pass = 0; pass < 2; pass++) {
        await h.google.kick();
        await h.google.idle();
        expect(h.google.catchingUp(thread)).toBe(false);
      }
      expect(refuse.mock.calls.length).toBeGreaterThanOrEqual(2);
    }
    const ui = await mount([...answers, check()], group);
    if (status === 503) expect(ui.line()).not.toBeNull();
    await ui.poll();
    expect.soft(ui.line()).toBeNull();
    const input = ui.host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "New line");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => ui.host.querySelector<HTMLButtonElement>("button[aria-label^='Send']")!.click());
    await vi.waitFor(() => expect(ui.sent).toHaveLength(1));
    expect(ui.sent[0]?.sentAfterId).toBe("last");
  });

  it("keeps the saved chat marked until the first Drive check answers", async () => {
    localStorage.setItem("omb-snapshot-v2", JSON.stringify({ bots: [subject], groups: [], selectedId: subject.id }));
    let ready!: (value: boolean) => void;
    const ui = await mount([new Promise<boolean>(resolve => { ready = resolve; })]);
    await vi.waitFor(() => expect(ui.asked).toHaveLength(1));
    expect.soft(ui.line()).not.toBeNull();
    await act(async () => ready(false));
    await vi.waitFor(() => expect(ui.line()).toBeNull());
  });

  it("shows while the chat is behind, then hides by itself once caught up", async () => {
    const ui = await mount([{ catchingUp: null, driveState: "syncing" }, null, true, true, false]);
    await vi.waitFor(() => expect(ui.asked).toHaveLength(1));
    expect(ui.line()?.textContent).toBe("Catching up on messages…");
    await ui.poll();
    expect(ui.line()).toBeNull();
    await ui.poll();
    await vi.waitFor(() => expect(ui.line()?.textContent).toBe("Catching up on messages…"));
    expect(ui.line()?.getAttribute("role")).toBe("status");
    expect(ui.host.querySelector("textarea")!.disabled).toBe(false);
    await ui.poll();
    expect(ui.line()).not.toBeNull();
    await ui.poll();
    await vi.waitFor(() => expect(ui.line()).toBeNull());
    const asked = ui.asked.length;
    await ui.poll();
    await ui.poll();
    expect(ui.asked).toHaveLength(asked);
  });

  it("keeps the line through a wake until the last missed message arrives", async () => {
    const ui = await mount([false]);
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    visible.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(ui.line()).not.toBeNull();
    const emit = (body: object, lastEventId = "") => act(async () =>
      FakeEventSource.last!.onmessage!({ data: JSON.stringify(body), lastEventId }));
    await emit({ kind: "hello", resumed: true, cursor: "run:3" });
    expect(ui.line()).not.toBeNull();
    await emit({ kind: "thread", threadId: subject.threadId, activeLeafId: null }, "run:3");
    expect(ui.line()).toBeNull();
  });

  const pile = (threadId: string) => act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "catching-up", threadId }), lastEventId: "" });
  });

  it("comes back when a pile starts while the chat is open, and only for that chat", async () => {
    const ui = await mount([false, true, false]);
    await vi.waitFor(() => expect(ui.asked).toHaveLength(1));
    await ui.poll();
    await pile("thread-other");
    expect({ line: ui.line() !== null, asked: ui.asked.length }).toEqual({ line: false, asked: 1 });
    await pile(subject.threadId);
    expect({ line: ui.line() !== null, asked: ui.asked.length }).toEqual({ line: true, asked: 2 });
    await ui.poll();
    await vi.waitFor(() => expect(ui.line() === null).toBe(true));
    await ui.poll();
    expect(ui.asked).toHaveLength(3);
  });

  it("asks once more when a pile starts while a question is still open", async () => {
    let answer = (_body: Response) => {};
    const ui = await mount([false]);
    await vi.waitFor(() => expect(ui.asked).toHaveLength(1));
    const quick = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string) => String(url).startsWith("/api/catching-up/") ? new Promise<Response>((resolve) => { ui.asked.push(url); answer = resolve; }) : quick(url)));
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(ui.asked).toHaveLength(2);
    await pile(subject.threadId);
    await act(async () => answer(Response.json({ catchingUp: false })));
    await vi.waitFor(() => expect(ui.asked).toHaveLength(3));
    expect(ui.line() !== null).toBe(true);
    await act(async () => answer(Response.json({ catchingUp: false })));
    await vi.waitFor(() => expect(ui.line() === null).toBe(true));
  });

  it("keeps the line through a failed check until the PC confirms it caught up", async () => {
    const ui = await mount([false]);
    await vi.waitFor(() => expect(ui.asked).toHaveLength(1));
    const quick = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string) => String(url).startsWith("/api/catching-up/") ? Promise.reject(new Error("offline")) : quick(url)));
    await pile(subject.threadId);
    expect(ui.line()).not.toBeNull();
    vi.stubGlobal("fetch", quick);
    await ui.poll();
    expect(ui.line()).toBeNull();
  });

  it("reads in Korean", async () => {
    applyLocale("ko");
    const ui = await mount([true, false]);
    await vi.waitFor(() => expect(ui.line()?.textContent).toBe("메시지를 불러오는 중…"));
  });

  it("never shows when the PC is up to date, in folder mode or signed out", async () => {
    const ui = await mount([false]);
    await vi.waitFor(() => expect(ui.asked).toHaveLength(1));
    await ui.poll();
    await ui.poll();
    expect(ui.line()).toBeNull();
    expect(ui.asked).toHaveLength(1);
  });
});
