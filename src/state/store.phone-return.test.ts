// @vitest-environment happy-dom
// One PC, one phone, and the ways a phone loses the link and finds it: the list, the chat and the alerts each come back whole.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { botDraftId, useDraft } from "@/lib/drafts";
import { setRoomAlerts } from "@/lib/room-alerts";
import { syncWebPushRooms, watchWebPush } from "@/lib/web-push";
import { SNAPSHOT_CACHE_KEY } from "./snapshot-cache";
import { StoreProvider, useStore, type Bot, type Message } from "./store";

const row = (id: string, at: number): Message => ({ id, at, role: "bot", kind: "text", text: id });
const bot = (id: string, messages: Message[]) => ({ id, threadId: "t-" + id, name: id, color: "blue", unread: false, messages }) as unknown as Bot;

/** Keeps each send once, numbers every frame and replays what a line missed, as the real server does. */
class Pc {
  chats = { "t-b1": [row("old", 1)], "t-b2": [] as Message[] };
  frames: { kind: string }[] = [];
  lines: Line[] = [];
  posts: string[] = [];
  alerts: string[] = [];
  /** The network the phone is on; what went out on an older one never answers. */
  network = 1;
  online = true;
  /** The first ask for the list goes into a connection that is already dead. */
  holdFirstList = false;
  savesFail = false;
  cursor = () => "s:" + this.frames.length;
  reaches = (network: number) => this.online && network === this.network;
  say(frame: { kind: string }) {
    this.frames.push(frame);
    for (const line of this.lines) if (this.reaches(line.network)) line.frame(frame, this.cursor());
  }
  write(threadId: keyof Pc["chats"], message: Message) {
    this.chats[threadId].push(message);
    this.say({ kind: "message", threadId, message } as { kind: string });
  }
  answer = async (path: string, init?: RequestInit): Promise<Response> => {
    if (!this.online) throw new TypeError("Failed to fetch");
    if (path.startsWith("/api/bots?")) {
      const held = this.holdFirstList;
      this.holdFirstList = false;
      if (held) return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
      return Response.json({ bots: [bot("b1", this.chats["t-b1"]), bot("b2", this.chats["t-b2"])], groups: [], cursor: this.cursor() });
    }
    if (path === "/api/web-push/subscribe") {
      if (this.savesFail) throw new TypeError("Failed to fetch");
      this.alerts = JSON.parse(String(init!.body)).on;
      return Response.json({ ok: true });
    }
    if (path === "/api/bots/b1/messages") {
      const { sendId, text } = JSON.parse(String(init!.body));
      this.posts.push(sendId);
      if (!this.chats["t-b1"].some((message) => message.sendId === sendId)) this.write("t-b1", { id: "m-" + sendId, at: Date.now(), role: "user", kind: "text", text, sendId });
      return Response.json({ ok: true, threadId: "t-b1", message: this.chats["t-b1"].find((message) => message.sendId === sendId) });
    }
    return Response.json({ instances: [], routines: [], runs: [] });
  };
}

let pc: Pc;
class Line {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  network = pc.network;
  constructor(url: string) {
    pc.lines.push(this);
    const since = /since=s%3A(\d+)/.exec(url)?.[1];
    queueMicrotask(() => {
      if (!pc.reaches(this.network)) return this.onerror?.();
      this.onopen?.();
      this.frame({ kind: "hello", resumed: since !== undefined, cursor: pc.cursor(), now: Date.now() });
      if (since !== undefined) pc.frames.slice(Number(since)).forEach((frame, at) => this.frame(frame, "s:" + (Number(since) + at + 1)));
    });
  }
  frame(frame: object, lastEventId = "") { this.onmessage?.({ data: JSON.stringify(frame), lastEventId }); }
  close() { this.onopen = this.onerror = this.onmessage = null; }
}

let store: ReturnType<typeof useStore>;
let draft: ReturnType<typeof useDraft>;
let close: () => Promise<void>;
const wait = (ms: number) => act(async () => void await vi.advanceTimersByTimeAsync(ms));
const show = (state: DocumentVisibilityState) => act(async () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
});
const signal = (name: string) => act(async () => void window.dispatchEvent(new Event(name)));
const send = () => act(async () => store.dispatch({ type: "send", botId: "b1", threadId: "t-b1", text: "mine", sendId: "s1", keep: { draftId: botDraftId("b1", "t-b1"), text: "mine" } }));
const meanwhile = () => act(async () => {
  pc.write("t-b1", row("newest", 5));
  pc.write("t-b2", row("answer", 6));
  pc.say({ kind: "notify", at: Date.now(), notification: { kind: "done", title: "b2 is done", body: "answer", botId: "b2", threadId: "t-b2" } } as { kind: string });
});

afterEach(async () => {
  await close();
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const events: Record<string, () => Promise<void>> = {
  "sleep and wake": async () => {
    await send();
    await show("hidden");
    await meanwhile();
    await wait(5_000);
    await show("visible");
  },
  "Wi-Fi to data without going offline": async () => {
    await send();
    await show("hidden");
    pc.network = 2;
    await meanwhile();
    await wait(5_000);
    await show("visible");
  },
  "offline and online": async () => {
    pc.online = false;
    await signal("offline");
    await send();
    await meanwhile();
    await wait(5_000);
    pc.online = true;
    pc.network = 2;
    await signal("online");
  },
};

it.each(Object.keys(events).flatMap((name) => [[name, "in"], [name, "still on its way"]]))("brings back the newest lines, the draft, the send and the alerts after %s, the first list %s", async (name, list) => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  pc = new Pc();
  pc.holdFirstList = list !== "in";
  const shown: string[] = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("EventSource", Line);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", class { static permission = "granted"; constructor(title: string) { shown.push(title); } });
  const pushManager = { getSubscription: async () => ({ toJSON: () => ({ endpoint: "https://push.example/one" }) }) };
  vi.stubGlobal("navigator", { userAgent: "Mobile", onLine: true, serviceWorker: { getRegistration: async () => ({ active: {}, pushManager }) } });
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => pc.answer(String(url), init)));
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  window.location.href = "https://phone.example/";
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [bot("b1", [row("old", 1)]), bot("b2", [])], groups: [], selectedId: "b1" }));
  function Probe() {
    store = useStore();
    draft = useDraft(botDraftId("b1", "t-b1"));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  const stop = watchWebPush();
  close = async () => { stop?.(); await act(async () => root.unmount()); };
  await wait(100);
  await act(async () => draft[1]("half a line"));
  pc.savesFail = true;
  setRoomAlerts("g1", true);
  await act(async () => void await syncWebPushRooms().catch(() => {}));
  pc.savesFail = false;

  await events[name]!();
  await wait(2_000);

  const screen = Object.fromEntries(store.state.bots.map(({ threadId, messages }) => [threadId, messages.map(({ text }) => text)]));
  expect({ screen, draft: draft[0], posts: pc.posts, alerts: pc.alerts, shown }).toEqual({
    screen: { "t-b1": pc.chats["t-b1"].map(({ text }) => text), "t-b2": ["answer"] },
    draft: "half a line", posts: ["s1"], alerts: ["g1"],
    // without a first list the page has no place to catch up from: the phone's own push rings for that one
    shown: list === "in" ? ["b2 is done"] : [],
  });
  expect(pc.chats["t-b1"].map(({ text }) => text).sort()).toEqual(["mine", "newest", "old"]);
});
