// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as stats from "@/lib/usage-stats";
import { failedComposerSends } from "@/lib/drafts";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const ask: Message = {
  id: "ask", at: 1, role: "bot", kind: "options",
  card: { title: "Your bot has a question", subtitle: "Push the fixes?", options: ["Push it (my pick)", "Hold"], askUser: true },
};
const scout: Bot = {
  id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [ask], busy: true, activity: "working",
  modelSelection: { instanceId: "steers", model: "m" },
};
const pixel: Bot = { ...scout, id: "pixel", threadId: "thread-pixel", name: "Pixel", messages: [], busy: false, activity: "idle" };
const room: Group = {
  id: "room", threadId: "thread-room", name: "Marketing", memberIds: [pixel.id], bulletin: "",
  defaultResponder: { kind: "everyone" }, unread: false, createdAt: 1, messages: [], working: false,
};

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

type PostBody = { text: string; sendId?: string; cardId?: string };
type Held = { body: PostBody; drop: () => void; answer: () => void };

async function mount() {
  // what the PC has saved, by thread; a send it holds lands here only when the test says so
  const saved = new Map<string, Message[]>();
  const held = new Map<string, Held[]>();
  const failing = new Set<string>();
  const posts: Array<{ path: string; body: PostBody }> = [];
  let at = 10;
  let cursor = 1;
  const save = (threadId: string, body: PostBody): Message => {
    const rows = saved.get(threadId) ?? [];
    saved.set(threadId, rows);
    const found = body.sendId ? rows.find((row) => row.sendId === body.sendId) : undefined;
    if (found) return found;
    const row: Message = { id: `row-${++at}`, at, role: "user", kind: "text", text: body.text, sendId: body.sendId, steered: true };
    rows.push(row);
    return row;
  };
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [scout, pixel], groups: [room], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "steers", capabilities: { queueing: true } }] });
    const page = /^\/api\/threads\/([\w-]+)\/messages\?/.exec(path);
    if (page) return Response.json({ messages: saved.get(page[1]!) ?? [] });
    if (init?.method !== "POST" || !path.endsWith("/messages")) return Response.json({ ok: true });
    const body: PostBody = JSON.parse(String(init.body));
    posts.push({ path, body });
    const threadId = path.startsWith("/api/groups/") ? room.threadId : scout.threadId;
    if (body.cardId) return Response.json({ ok: true, steered: true, threadId, message: save(threadId, body) }, { status: 202 });
    const sendId = String(body.sendId);
    // the link to the PC is down for this send: the request fails here while the PC may still save it
    if (failing.has(sendId)) throw new TypeError("Failed to fetch");
    return new Promise<Response>((resolve, reject) => {
      const entry: Held = {
        body,
        drop: () => reject(new TypeError("Failed to fetch")),
        answer: () => resolve(Response.json({ ok: true, steered: true, threadId, message: save(threadId, body) }, { status: 202 })),
      };
      held.set(sendId, [...(held.get(sendId) ?? []), entry]);
    });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    const bot = store.state.bots.find((candidate) => candidate.id === scout.id) ?? scout;
    const group = store.state.groups.find((candidate) => candidate.id === room.id) ?? room;
    return createElement("div", null,
      createElement("section", { "data-chat": "scout" }, createElement(Composer, { bot })),
      createElement("section", { "data-chat": "room" }, createElement(Composer, { group, members: [pixel] })));
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const emit = (frame: { kind: string; resumed?: boolean; cursor?: string; threadId?: string; message?: Message }) => act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify(frame), lastEventId: `c${++cursor}` });
  });
  await emit({ kind: "hello", resumed: false, cursor: "c1" });
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
  await vi.waitFor(() => expect(store.state.instances).toHaveLength(1));
  const chat = (name: "scout" | "room") => {
    const section = host.querySelector<HTMLElement>(`[data-chat='${name}']`)!;
    const box = section.querySelector("textarea")!;
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return {
      type,
      send: async (value: string) => {
        await type(value);
        await act(async () =>
          box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
      },
      warning: () => Array.from(section.querySelectorAll("button")).some((button) => button.textContent === "Retry") || section.textContent!.includes("Not sent"),
    };
  };
  const sendIdOf = (text: string) => String(posts.find((post) => post.body.text === text)!.body.sendId);
  // the PC dropped the send's link: this POST and the client's one re-POST both fail
  const drop = async (text: string) => {
    const sendId = sendIdOf(text);
    failing.add(sendId);
    await act(async () => {
      for (const entry of held.get(sendId) ?? []) entry.drop();
    });
  };
  // the PC saves the send it held and streams the row
  const land = async (text: string) => {
    const sendId = sendIdOf(text);
    const post = posts.find((candidate) => candidate.body.sendId === sendId)!;
    const threadId = post.path.startsWith("/api/groups/") ? room.threadId : scout.threadId;
    await emit({ kind: "message", threadId, message: save(threadId, post.body) });
  };
  const answer = async (text: string) => {
    await act(async () => {
      for (const entry of held.get(sendIdOf(text)) ?? []) entry.answer();
    });
  };
  const rows = (threadId: string, sendId: string) => {
    const shown = store.state.bots.find((bot) => bot.threadId === threadId)?.messages ?? store.state.groups.find((group) => group.threadId === threadId)?.messages ?? [];
    return { shown: shown.filter((row) => row.sendId === sendId).length, saved: (saved.get(threadId) ?? []).filter((row) => row.sendId === sendId).length };
  };
  const postsFor = (sendId: string) => posts.filter((post) => post.body.sendId === sendId).length;
  return { store: () => store, chat, drop, land, answer, rows, sendIdOf, postsFor };
}

const typed = "hey make sure the mac download link and windows do work";
const roomLine = "give me pure suggestions";

describe("a send the PC saved never asks to be sent again", () => {
  it("mid-turn send with a card answer 0.1 s behind it", async () => {
    const ui = await mount();
    const scoutChat = ui.chat("scout");
    await scoutChat.send(typed);
    await act(async () => ui.store().dispatch({ type: "answerCard", botId: scout.id, messageId: ask.id, answer: "Push it (my pick)" }));
    await scoutChat.type("hey can u check");
    await ui.drop(typed);
    await vi.waitFor(() => expect(scoutChat.warning()).toBe(true));

    await ui.land(typed);
    await vi.waitFor(() => expect(scoutChat.warning()).toBe(false));
    const sendId = ui.sendIdOf(typed);
    expect(ui.rows(scout.threadId, sendId)).toEqual({ shown: 1, saved: 1 });
    expect(ui.postsFor(sendId)).toBe(2);
    expect(failedComposerSends(`bot:${scout.id}:${scout.threadId}`)).toEqual([]);
  });

  it("room send failing while a 1:1 send lands", async () => {
    const ui = await mount();
    const scoutChat = ui.chat("scout");
    const roomChat = ui.chat("room");
    await roomChat.send(roomLine);
    await scoutChat.send(typed);
    await roomChat.type("more");
    await ui.answer(typed);
    await ui.drop(roomLine);
    await vi.waitFor(() => expect(roomChat.warning()).toBe(true));

    await ui.land(roomLine);
    await vi.waitFor(() => expect(roomChat.warning()).toBe(false));
    expect(scoutChat.warning()).toBe(false);
    expect(ui.rows(room.threadId, ui.sendIdOf(roomLine))).toEqual({ shown: 1, saved: 1 });
    expect(ui.rows(scout.threadId, ui.sendIdOf(typed))).toEqual({ shown: 1, saved: 1 });
  });

  it("1:1 send failing while a room send lands", async () => {
    const ui = await mount();
    const scoutChat = ui.chat("scout");
    const roomChat = ui.chat("room");
    await scoutChat.send(typed);
    await roomChat.send(roomLine);
    await scoutChat.type("more");
    await ui.answer(roomLine);
    await ui.drop(typed);
    await vi.waitFor(() => expect(scoutChat.warning()).toBe(true));

    await ui.land(typed);
    await vi.waitFor(() => expect(scoutChat.warning()).toBe(false));
    expect(roomChat.warning()).toBe(false);
    expect(ui.rows(scout.threadId, ui.sendIdOf(typed))).toEqual({ shown: 1, saved: 1 });
    expect(ui.rows(room.threadId, ui.sendIdOf(roomLine))).toEqual({ shown: 1, saved: 1 });
  });

  it.each(["scout", "room"] as const)("still asks to retry a %s send the PC never saved", async (name) => {
    const ui = await mount();
    const result = vi.fn();
    const press = vi.spyOn(stats, "trackButton").mockReturnValue(result);
    const subject = ui.chat(name);
    const line = name === "scout" ? typed : roomLine;
    await subject.send(line);
    if (name === "scout") await act(async () => ui.store().dispatch({ type: "answerCard", botId: scout.id, messageId: ask.id, answer: "Push it (my pick)" }));
    else await ui.chat("scout").send(typed);
    await subject.type("more");
    await ui.drop(line);
    await vi.waitFor(() => expect(subject.warning()).toBe(true));
    if (name === "room") await ui.answer(typed);
    expect(subject.warning()).toBe(true);
    const target = ui.sendIdOf(line);
    // The transport already retried by itself. Only the person's two presses count.
    const controls = () => press.mock.calls.filter(([, key]) => key === target).map(([control]) => control);
    expect(controls()).toEqual(["send"]);
    expect(result).toHaveBeenCalledWith("error");
    const retry = [...document.querySelectorAll<HTMLButtonElement>(`[data-chat="${name}"] button`)].findLast((button) => button.textContent === "Retry");
    await act(async () => retry!.click());
    expect(controls()).toEqual(["send", "retry"]);
    expect(ui.rows(name === "scout" ? scout.threadId : room.threadId, ui.sendIdOf(line))).toEqual({ shown: 0, saved: 0 });
  });
});
