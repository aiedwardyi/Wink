// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- This pins the store's toast decision; the shell bridge itself has its own tests.
vi.mock("@/lib/notify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/notify")>();
  return { ...actual, showNotification: vi.fn() };
});

import { showNotification } from "@/lib/notify";
import { arrivalNonce, resetArrivalGlow } from "@/lib/arrival-glow";
import { chatNeedsYou, openQuestions, pinnedQuestion } from "@/lib/open-question";
import { groupUnreadCount } from "@/lib/unread";
import { StoreProvider, useStore, type Message } from "./store";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
}

const text = (id: string, i: number): Message => ({ id: `${id}-${i}`, at: i, role: "bot", kind: "text", text: `line ${i}` });
const botOf = (id: string, messages: Message[]) => ({
  id,
  threadId: `t-${id}`,
  name: id,
  unread: false,
  messages,
  modelSelection: { instanceId: "inst", model: "m" },
});

const notification = {
  kind: "done",
  botId: "b1",
  botName: "b1",
  threadId: "t-b1",
  title: "b1 finished",
  body: "All done",
  icon: "",
};

let store: ReturnType<typeof useStore>;
let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  resetArrivalGlow();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  FakeEventSource.last = null;
});

async function mount(groups: (typeof room & { hasMore?: boolean })[] = []) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Unknown endpoints fail fast: hydration waits on its peripheral snapshot
  // boundary, and a hanging fetch would hold every frame behind it forever.
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    String(url) === "/api/bots?messages=200"
      ? Response.json({ bots: [botOf("b1", [text("b1", 0)])], groups, computerControl: {} })
      : Response.json({ error: "not in this test" }, { status: 404 }),
  ));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  function Probe() {
    store = useStore();
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
  // A live frame landing proves the stream is past its snapshot boundary,
  // not just that the chat half of hydration rendered.
  await act(async () => {
    FakeEventSource.last!.onmessage!({
      data: JSON.stringify({ kind: "message", threadId: "t-b1", message: text("b1", 1) }),
      lastEventId: "s:2",
    });
  });
  await vi.waitFor(() => expect(store.state.bots[0]?.messages).toHaveLength(2));
  vi.mocked(showNotification).mockClear();
}

async function resume(cursor: string) {
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: true, cursor }), lastEventId: "" });
  });
}

async function notify(at: number | undefined, lastEventId: string) {
  await act(async () => {
    FakeEventSource.last!.onmessage!({
      data: JSON.stringify(at === undefined ? { kind: "notify", notification } : { kind: "notify", notification, at }),
      lastEventId,
    });
  });
}

describe("notify toast age gate", () => {
  it("uses the final bot switch and room for all alerts in a replay batch", async () => {
    await mount();
    const done = { kind: "notify", at: Date.now(), notification };
    const bot = botOf("b1", []);
    await resume("s:4");
    await act(async () => frame(done, 3));
    expect(showNotification).not.toHaveBeenCalled();
    await act(async () => frame({ kind: "bot", bot: { ...bot, notifications: false } }, 4));
    expect(showNotification).not.toHaveBeenCalled();
    await resume("s:8");
    await act(async () => {
      frame({ kind: "bot", bot: { ...bot, notifications: true } }, 5);
      frame(done, 6);
      frame({ kind: "group", group: room }, 7);
      frame({ ...done, notification: { ...notification, threadId: room.threadId } }, 8);
    });
    expect(vi.mocked(showNotification).mock.calls.map(call => call[3])).toEqual([undefined, room.id]);
  });

  it("drops a delayed alert when its bot is deleted", async () => {
    await mount();
    await notify(Date.now(), "s:3");
    const stillCurrent = vi.mocked(showNotification).mock.calls[0]?.[4];
    await act(async () => frame({ kind: "bot.deleted", botId: "b1" }, 4));
    expect(stillCurrent?.()).toBe(false);
  });

  it("only glows when a live message actually adds a row", async () => {
    await mount([room]);
    await act(async () => store.dispatch({ type: "select", id: "b1" }));
    const row = { kind: "message", threadId: room.threadId, message: text("b1", 2) };
    const initial = arrivalNonce(room.id);
    await act(async () => {
      frame({ ...row, imported: true }, 3);
      frame(row, 4);
    });
    expect(arrivalNonce(room.id)).toBe(initial);
    const next = { ...row, message: text("b1", 3) };
    await act(async () => {
      frame(next, 5);
      frame(next, 6);
    });
    expect(arrivalNonce(room.id)).toBeGreaterThan(initial);
  });

  it("rechecks the read time and the bot switch while a desktop alert is being made", async () => {
    await mount();
    const at = Date.now() - 10;
    await notify(at, "s:3");
    const stillCurrent = vi.mocked(showNotification).mock.calls[0]?.[4];
    expect(stillCurrent?.()).toBe(true);
    const bot = botOf("b1", []);
    await act(async () => frame({ kind: "bot", bot: { ...bot, readAt: at + 1 } }, 4));
    expect(stillCurrent?.()).toBe(false);
    await notify(at + 2, "s:5");
    const newer = vi.mocked(showNotification).mock.calls[1]?.[4];
    expect(newer?.()).toBe(true);
    await act(async () => frame({ kind: "bot", bot: { ...bot, notifications: false } }, 6));
    expect(newer?.()).toBe(false);
  });

  it.each([300_000, -300_000])("ages alerts by the sending PC's clock when it is %i ms ahead", async (skew) => {
    await mount();
    const now = Date.now() + skew;
    await act(async () => frame({ kind: "hello", resumed: true, cursor: "s:4", now }, 2));
    await notify(now - 180_000, "s:3");
    await notify(now, "s:4");
    expect(showNotification).toHaveBeenCalledOnce();
  });

  it.each(["old", "already read"])("stays quiet for an %s alert after sleep before the next clock sample", async (which) => {
    await mount();
    const at = Date.now();
    await act(async () => frame({ kind: "hello", resumed: true, cursor: "s:2", now: at }, 2));
    vi.spyOn(Date, "now").mockReturnValue(at + 600_000);
    if (which === "already read") await act(async () => frame({ kind: "bot", bot: { ...botOf("b1", []), readAt: Date.now() - 1 } }, 3));
    await notify(which === "old" ? at : Date.now() - 2, which === "old" ? "s:3" : "s:4");
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("stays quiet for a frame older than two minutes", async () => {
    await mount();
    await notify(Date.now() - 3 * 60_000, "s:3");
    expect(vi.mocked(showNotification)).not.toHaveBeenCalled();
  });

  it("stays quiet for a replayed frame from before frames carried a time", async () => {
    await mount();
    await resume("s:90");
    await notify(undefined, "s:90");
    expect(vi.mocked(showNotification)).not.toHaveBeenCalled();
  });

  it("still toasts a fresh frame", async () => {
    await mount();
    await notify(Date.now(), "s:3");
    expect(vi.mocked(showNotification)).toHaveBeenCalledOnce();
    expect(vi.mocked(showNotification).mock.calls[0]?.[0]).toMatchObject({ title: "b1 finished" });
  });

  it("still toasts a fresh replayed frame", async () => {
    await mount();
    await resume("s:90");
    await notify(Date.now(), "s:90");
    expect(vi.mocked(showNotification)).toHaveBeenCalledOnce();
  });
});

const ask: Message = {
  id: "ask", at: 1, parentId: null, role: "bot", kind: "options",
  from: { botId: "b1", name: "Bot", color: "green" },
  card: { title: "Question", subtitle: "Which?", askUser: true, staysOpen: true, options: ["One", "Two"] },
};
const answer: Message = { id: "answer", at: 2, parentId: ask.id, role: "user", kind: "text", answersCard: ask.id, text: "One" };
const answered = { ...ask, card: { ...ask.card!, answered: answer.text } };
const dismissed = { ...ask, card: { ...ask.card!, dismissed: true } };
const room = { id: "room", name: "Group", threadId: "t-room", memberIds: ["b1", "b2"], unread: true, messages: [ask] };
const group = () => store.state.groups[0]!;
const alert = (cardId: string, botId = "b1") => ({
  kind: "notify", at: Date.now(),
  notification: { ...notification, kind: "question", threadId: room.threadId, botId, title: "Question", body: "Which?", cardId },
});
const frame = <T extends { kind: string }>(data: T, seq: number) => FakeEventSource.last!.onmessage!({
  data: JSON.stringify({ threadId: room.threadId, ...data, seq }), lastEventId: `s:${seq}`,
});

describe("group question alerts", () => {
  it.each(["approval", "question"])("stays quiet for a resolved %s on wake", async (kind) => {
    const request = { ...ask, card: { title: "Allow?", subtitle: "Run it?", requestId: "r", options: ["Allow", "Deny"] } };
    await mount([{ ...room, messages: [request] }]);
    await resume("s:4");
    await act(async () => {
      frame({ ...alert(ask.id), notification: { ...alert(ask.id).notification, kind } }, 3);
      frame({ kind: "message.patch", message: { ...request, card: { ...request.card, answered: "Allow" } } }, 4);
    });
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("keeps a direct question quiet when the answer and alert reach the window together", async () => {
    await mount();
    await resume("s:5");
    const threadId = notification.threadId;
    const direct = { ...ask, from: undefined };
    await act(async () => {
      frame({ kind: "message", threadId, message: direct }, 3);
      frame({ ...alert(ask.id), notification: { ...alert(ask.id).notification, threadId } }, 4);
      frame({ kind: "message.patch", threadId, message: { ...direct, card: answered.card } }, 5);
    });
    expect(store.state.bots[0]?.messages.at(-1)?.card?.answered).toBe("One");
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("replays questions in order without rescanning loaded pages for each alert", async () => {
    const live = Array.from({ length: 12 }, (_, i) => ({
      ...ask, id: `live-${i}`, parentId: undefined, card: { ...ask.card!, subtitle: `Question ${i}` },
    }));
    const linked = { ...answer, id: "linked", answersCard: "off-page", parentId: undefined };
    await mount([{ ...room, hasMore: true, messages: [linked, text("new", 1), text("new", 2), ...live] }]);
    await act(async () => store.dispatch({ type: "select", id: "b1" }));
    const history = Array.from({ length: 4000 }, (_, i) => text("history", i));
    await act(async () => store.dispatch({
      type: "olderMessages", threadId: room.threadId, before: linked.id, hasMore: true,
      messages: [ask, answer, ...history],
    }));
    await resume("s:3");
    await act(async () => frame(alert(live[0].id), 3));
    await resume("s:16");
    const rows = group().messages;
    const middle = rows[2000];
    const read = vi.fn(() => middle);
    Object.defineProperty(rows, 2000, { get: read, configurable: true });
    await act(async () => {
      frame(alert(ask.id), 4);
      frame(alert("off-page"), 5);
      for (const [i, card] of live.slice(1).entries()) frame(alert(card.id), 6 + i);
    });
    expect(vi.mocked(showNotification).mock.calls.map(([notice]) => notice.cardId)).toEqual(live.map(card => card.id));
    const scans = read.mock.calls.length;
    expect(groupUnreadCount(group())).toBe(2);
    expect(openQuestions(group()).map(card => card.id)).toEqual(live.map(card => card.id));
    expect(chatNeedsYou(group())).toBe(true);
    expect(arrivalNonce(room.id)).toBe(0);
    expect(scans).toBe(0);
  });

  it("rechecks overlapping device replies, edits and deletions on the next replay", async () => {
    const next = { ...ask, id: "next", parentId: ask.id, card: { ...ask.card!, subtitle: "When?" } };
    const messages = [ask, next];
    await mount([{ ...room, messages }]);
    await act(async () => store.dispatch({ type: "select", id: "b1" }));
    await resume("s:6");
    await act(async () => {
      frame(alert(ask.id), 3);
      frame({ kind: "message", message: answer, imported: true }, 4);
      frame({ kind: "message", message: answer }, 5);
      frame(alert(next.id), 6);
    });
    expect(group().messages.filter(row => row.id === answer.id)).toHaveLength(1);
    expect(openQuestions(group()).map(card => card.id)).toEqual([next.id]);
    await resume("s:9");
    await act(async () => {
      frame({ kind: "message.patch", message: { ...answer, text: "Two", answersCard: next.id } }, 7);
      frame(alert(next.id), 8);
      frame(alert(ask.id), 9);
    });
    expect(openQuestions(group()).map(card => card.id)).toEqual([ask.id]);
    await resume("s:12");
    await act(async () => {
      frame({ kind: "group", group: { ...room, messages: [dismissed, next] } }, 10);
      frame(alert(ask.id), 11);
      frame(alert(next.id), 12);
    });
    expect(vi.mocked(showNotification).mock.calls.map(([notice]) => notice.cardId)).toEqual([next.id, ask.id, next.id]);
    expect(pinnedQuestion(group())?.id).toBe(next.id);
    expect(groupUnreadCount(group())).toBe(1);
    expect(arrivalNonce(room.id)).toBe(0);
  });

  it("refreshes off-page links after an edit, the last history page and a deletion", async () => {
    await mount([{ ...room, messages: [answer], hasMore: true }]);
    await resume("s:3");
    await act(async () => frame(alert(ask.id), 3));
    await resume("s:6");
    await act(async () => {
      frame({ kind: "message.patch", message: { ...answer, answersCard: "other" } }, 4);
      frame(alert(ask.id), 5);
      frame(alert("other"), 6);
    });
    expect(vi.mocked(showNotification).mock.calls.map(([notice]) => notice.cardId)).toEqual([ask.id]);
    await act(async () => store.dispatch({
      type: "olderMessages", threadId: room.threadId, before: answer.id, hasMore: false, messages: [dismissed],
    }));
    await resume("s:7");
    await act(async () => frame(alert(ask.id), 7));
    await resume("s:10");
    await act(async () => {
      frame({ kind: "group", group: { ...room, messages: [dismissed] } }, 8);
      frame(alert("other"), 9);
      frame(alert(ask.id), 10);
    });
    expect(vi.mocked(showNotification).mock.calls.map(([notice]) => notice.cardId)).toEqual([ask.id, "other"]);
    expect(chatNeedsYou(group())).toBe(false);
  });

  it("settles the sidebar and pin together when a task snapshot is followed by a synced choice", async () => {
    await mount([{ ...room, threadId: "other", messages: [] }]);
    await act(async () => frame({ kind: "group", group: { ...room, activeLeafId: ask.id } }, 3));
    expect(chatNeedsYou(group())).toBe(true);
    await act(async () => frame({ kind: "message", message: answer, imported: true }, 4));
    expect(pinnedQuestion({ messages: group().messages })).toBeNull();
    expect.soft(chatNeedsYou(group())).toBe(false);
    await act(async () => frame({ kind: "message.patch", message: answered }, 5));
    await act(async () => frame({ kind: "thread", activeLeafId: answer.id }, 6));
    expect(chatNeedsYou(group())).toBe(false);
    expect(group().unread).toBe(true);
    expect(arrivalNonce(room.id)).toBe(0);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it.each([[ask, answer], [answer, ask], [answered], [dismissed], [answer]])("keeps a fresh replay quiet for settled history %#", async (...messages) => {
    await mount([{ ...room, hasMore: true, messages }]);
    await resume("s:3");
    await act(async () => frame(alert(ask.id), 3));
    expect(chatNeedsYou(group())).toBe(false);
    expect(pinnedQuestion(group())).toBeNull();
    expect(arrivalNonce(room.id)).toBe(0);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("keeps an old unanswered question open after closing the view and alerts once for a new card", async () => {
    await mount([room]);
    await act(async () => store.dispatch({ type: "select", id: "b1" }));
    expect(pinnedQuestion(group())?.id).toBe(ask.id);
    expect(showNotification).not.toHaveBeenCalled();
    const next = { ...ask, id: "next", parentId: ask.id, card: { ...ask.card!, subtitle: "When?" } };
    await act(async () => {
      frame({ kind: "message", message: next }, 3);
      frame(alert(next.id), 4);
    });
    expect(openQuestions(group()).map(row => row.id)).toEqual([ask.id, next.id]);
    expect(showNotification).toHaveBeenCalledOnce();
    expect(arrivalNonce(room.id)).toBe(0);
  });

  it("checks the exact card after a reconnect snapshot and batched patches, even with identical questions", async () => {
    const other = { ...ask, id: "other", from: { ...ask.from!, botId: "b2" } };
    const groups = [room];
    await mount(groups);
    groups[0] = { ...room, messages: [ask, other] };
    await act(async () => {
      frame({ kind: "hello", resumed: false, cursor: "s:3" }, 3);
      frame({ kind: "message.patch", message: dismissed }, 4);
      frame(alert(ask.id), 5);
      frame(alert(other.id, "b2"), 6);
    });
    expect(openQuestions(group()).map(row => row.id)).toEqual([other.id]);
    expect(showNotification).toHaveBeenCalledOnce();
    expect(vi.mocked(showNotification).mock.calls[0]?.[0]).toMatchObject({ botId: "b2" });
  });
});
