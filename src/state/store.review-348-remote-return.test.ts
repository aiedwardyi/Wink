// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { canAnswerBotCard, pinnedQuestion } from "@/lib/open-question";
import { StoreProvider, useStore, type Bot, type Message } from "./store";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each([202, 409])("unlocks a missed cancellation when the desktop switches both screens back (%i)", async status => {
  const ask: Message = {
    id: "ask", at: 1, parentId: null, role: "bot", kind: "options",
    card: { title: "Lunch", subtitle: "Book lunch?", options: ["Yes", "No"], askUser: true, staysOpen: true },
  };
  const bot: Bot = {
    id: "b1", threadId: "t-bot", name: "Bot", title: "", description: "", notifications: false,
    unread: false, color: "green", busy: false, messages: [ask], modelSelection: { instanceId: "inst", model: "m" },
  };
  let stream!: Stream;
  class Stream {
    onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
    close() {}
    constructor() { stream = this; }
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  let switched = false;
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/config") return Response.json({});
    if (String(url) === "/api/instances") return Response.json({ instances: [] });
    if (String(url) === "/api/routines") return Response.json({ routines: [], runs: [] });
    if (String(url) === "/api/bots?messages=200") {
      const current = switched ? { ...bot, threadId: "other", messages: [] } : bot;
      return Response.json({ bots: [current], groups: [], queued: {}, computerControl: {} });
    }
    if (init?.method === "POST" && String(url).endsWith("/messages")) {
      posts.push(JSON.parse(String(init.body)).answered);
      if (posts.length === 1) {
        const queueId = "queue-cancelled-on-desktop";
        const receipt = status === 202 ? { ok: true, threadId: bot.threadId, queued: true, queueId } : {
          queueId, error: "question already settled", message: { ...ask, card: { ...ask.card!, answered: "Yes" } },
        };
        return Response.json(receipt, { status });
      }
      return Response.json({ ok: true, threadId: bot.threadId }, { status: 202 });
    }
    return Response.json({}, { status: 404 });
  });
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const hello = (cursor: string) => act(async () => {
    stream.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor }), lastEventId: "" });
  });
  const pick = () => act(async () => {
    store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "No" });
  });
  try {
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
    await hello("c1");
    expect(store.state.bots).toHaveLength(1);
    await pick();
    expect(posts).toEqual(["No"]);
    expect(store.state.bots[0]!.messages[0]!.card?.answered).toBe(status === 202 ? "No" : "Yes");
    // Desktop stops the queue while the phone is offline. Its stream can't resume.
    const before = store.state.snapshots;
    switched = true;
    await hello("c2");
    expect(store.state.snapshots).toBe(before + 1);
    expect(store.state.bots[0]?.threadId).toBe("other");
    // Store.switchTask emits the bot, then taskFrame broadcasts the full chat.
    const { messages: _messages, ...record } = bot;
    const announced = (frame: object) => act(async () => {
      stream.onmessage!({ data: JSON.stringify({ kind: "bot", bot: frame }), lastEventId: "" });
    });
    await announced(record);
    await announced(bot);
    const current = store.state.bots[0]!;
    expect(current.threadId).toBe(bot.threadId);
    expect(pinnedQuestion(current)?.id).toBe(ask.id);
    expect(canAnswerBotCard(current, ask.id)).toBe(true);
    await pick();
    expect(posts).toEqual(["No", "No"]);
  } finally {
    await act(async () => root.unmount());
  }
});
