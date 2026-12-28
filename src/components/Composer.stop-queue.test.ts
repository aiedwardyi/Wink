// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pasteAttachment } from "@/lib/composer-attachments";
import { failedComposerSends, getDraftAttachments, getRoomHolds, replyDraft, setDraftAttachments, setRoomHolds } from "@/lib/drafts";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";
import { cancelQueuedSends, queueSteeredMessage, waitingSends } from "../../server/steer-queue.ts";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "bot-q", threadId: "thread-q", name: "Scout", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: true, activity: "working",
  modelSelection: { instanceId: "waits", model: "m" },
};
const room: Group = {
  id: "room-q", threadId: "room-thread-q", name: "Room", memberIds: [bot.id], bulletin: "",
  defaultResponder: { kind: "everyone" }, unread: false, createdAt: 1, messages: [],
  working: true, busyBotId: bot.id,
};

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(target: { bot?: Bot; group?: Group; replyTo?: Message }, request?: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") {
      return Response.json({ bots: [target.bot ?? bot], groups: target.group ? [target.group] : [], computerControl: {}, queued: waitingSends() });
    }
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "waits", capabilities: {} }] });
    const response = request?.(path, init);
    if (response) return response;
    if (init?.method !== "POST") return Response.json({ error: "not in this test" }, { status: 404 });
    const body = init.body ? JSON.parse(String(init.body)) : {};
    posts.push({ path, body });
    if (path === `/api/bots/${bot.id}/messages`) {
      return Response.json({ ok: true, queued: true, queueId: `q-${body.text}`, threadId: bot.threadId }, { status: 202 });
    }
    if (path === `/api/bots/${bot.id}/interrupt`) {
      const sent = posts.filter((post) => post.path.endsWith("/messages")).map((post) => post.body);
      return Response.json({
        ok: true,
        returned: sent.map((send) => ({ threadId: bot.threadId, queueId: `q-${send.text}`, sendId: send.sendId, text: send.text })),
      });
    }
    return Response.json({ ok: true });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return createElement(Composer, target.group ? { group: target.group, members: [bot], replyTo: target.replyTo } : { bot: store.state.bots[0] ?? target.bot ?? bot, replyTo: target.replyTo });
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
    FakeEventSource.last!.onopen!();
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
  await vi.waitFor(() => expect(store.state.instances).toHaveLength(1));
  const box = host.querySelector("textarea")!;
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = async (value: string, after = false) => {
    await type(value);
    await act(async () =>
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, ctrlKey: after, bubbles: true, cancelable: true })));
  };
  const stop = () => act(async () => host.querySelector<HTMLElement>('button[aria-label="Stop this turn"]')!.click());
  const frame = (data: Record<string, unknown>) =>
    act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify(data), lastEventId: "" }));
  return { box, host, posts, type, send, stop, frame, store: () => store };
}

describe("stop with queued sends", () => {
  it.each(["cancelled", "queued", "late queue", "returned", "landed"])("handles a posting send that Stop finds %s", async (outcome) => {
    const pasted = pasteAttachment("long log");
    const draftId = `bot:${bot.id}:${bot.threadId}`;
    setDraftAttachments(localStorage, draftId, [pasted]);
    let finish!: (receipt: Response) => void;
    const posting = new Promise<Response>((resolve) => { finish = resolve; });
    let sendId = "";
    let text = "";
    const queued = { threadId: bot.threadId, queueId: "q1", get sendId() { return sendId; }, get text() { return text; } };
    const ui = await mount({ bot: { ...bot, busy: false, activity: "idle" } }, (path, init) => {
      if (path.endsWith("/messages") && init?.method === "POST") {
        ({ sendId, text } = JSON.parse(String(init.body)));
        return posting;
      }
      if (init?.method === "DELETE" && path.includes("/queue/")) {
        if (path.includes("/queue/q1")) return outcome === "late queue"
          ? Response.json({ cancelled: true, send: queued }) : Response.json({}, { status: 404 });
        return Response.json({ cancelled: outcome !== "landed", ...(outcome === "queued" ? { send: queued } : {}) });
      }
      if (path.endsWith("/interrupt")) return Response.json({ returned: outcome === "returned" ? [queued] : [] });
    });
    await ui.send("first");
    expect(sendId).toBeTruthy();
    expect(ui.box.value).toBe("");
    await ui.type("    still typing");
    await ui.stop();
    await act(async () => finish(Response.json({
      threadId: bot.threadId,
      ...(outcome === "cancelled" ? { cancelled: true }
        : outcome === "landed" ? { message: { id: "u1", role: "user", kind: "text", at: 1, text: "first", sendId } }
        : { queued: true, queueId: "q1" }),
    })));
    expect(ui.box.value).toBe(outcome === "landed" ? "    still typing" : "first\n\n    still typing");
    expect(getDraftAttachments(localStorage, draftId)).toEqual(outcome === "landed" ? [] : [pasted]);
  });

  it("hands queued 1:1 sends back one at a time, never joined into one message", async () => {
    const pasted = pasteAttachment("long log");
    const draftId = `bot:${bot.id}:${bot.threadId}`;
    setDraftAttachments(localStorage, draftId, [pasted]);
    const ui = await mount({ bot });
    await ui.send("send the report to the team");
    await ui.send("delete the draft");
    await vi.waitFor(() => expect(ui.store().state.pendingQueued[bot.threadId]).toHaveLength(2), { timeout: 5000 });
    await ui.stop();
    await vi.waitFor(() => expect(ui.box.value).toBe("send the report to the team"), { timeout: 5000 });
    expect(ui.store().state.pendingQueued[bot.threadId]).toBeUndefined();
    expect(getDraftAttachments(localStorage, draftId)).toEqual([pasted]);
    expect(failedComposerSends(draftId).map((failed) => failed.text)).toEqual(["delete the draft"]);
    expect(ui.host.textContent).toContain("Not sent: “delete the draft”");
    expect(ui.posts.filter((post) => post.path.endsWith("/messages"))).toHaveLength(2);
  });

  it("gives stopped queued replies their quotes back after the cancelled frame", async () => {
    const asked: Message = { id: "asked", role: "bot", kind: "text", text: "which one?", at: 1 };
    const draftId = `bot:${bot.id}:${bot.threadId}`;
    const ui = await mount({ bot: { ...bot, messages: [asked] }, replyTo: asked }, (path) => {
      if (!path.endsWith("/interrupt")) return undefined;
      const returned = ui.posts.map(({ body }) => ({ threadId: bot.threadId, queueId: `q-${body.text}`, sendId: body.sendId, text: body.text }));
      return (async () => {
        FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "queue.cancelled", botId: bot.id, sends: returned }), lastEventId: "" });
        await vi.waitFor(() => expect(ui.store().state.pendingQueued[bot.threadId]).toBeUndefined());
        return Response.json({ ok: true, returned });
      })();
    });
    await ui.send("use this one");
    await ui.send("and this one");
    await vi.waitFor(() => expect(ui.store().state.pendingQueued[bot.threadId]).toHaveLength(2), { timeout: 5000 });
    expect(ui.posts.map((post) => post.body.replyToId)).toEqual(["asked", "asked"]);
    await ui.stop();
    await vi.waitFor(() => expect(ui.box.value).toBe("use this one"), { timeout: 5000 });
    expect(replyDraft(bot.threadId)).toBe("asked");
    expect(failedComposerSends(draftId).map(({ text, replyToId }) => ({ text, replyToId }))).toContainEqual({ text: "and this one", replyToId: "asked" });
  });

  it.each([["Stop", "frame"], ["Stop", "answer"], ["an edit", "frame"], ["an edit", "answer"]])("gives a reply that waited through a reload back with its quote after %s, the %s first", async (by, first) => {
    const asked: Message = { id: "asked", role: "bot", kind: "text", text: "which one?", at: 1 };
    const chat: Bot = { ...bot, threadId: `thread-reloaded-${by}-${first}`, messages: [asked] };
    queueSteeredMessage(chat.id, chat.threadId, "the second one", { sendId: `send_waited_${by}_${first}`, replyToId: asked.id });
    let returned: ReturnType<typeof cancelQueuedSends> = [];
    const cancelled = () => FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "queue.cancelled", botId: chat.id, sends: returned }), lastEventId: "" });
    const ui = await mount({ bot: chat }, (path) => {
      if (!path.endsWith(by === "Stop" ? "/interrupt" : "/messages/corrected/edit")) return undefined;
      returned = cancelQueuedSends(chat.id, chat.threadId);
      return (async () => {
        if (first === "frame") {
          cancelled();
          await vi.waitFor(() => expect(ui.store().state.pendingQueued[chat.threadId]).toBeUndefined());
        }
        return Response.json({ ok: true, returned });
      })();
    });
    expect(ui.store().state.pendingQueued[chat.threadId]).toHaveLength(1);
    if (by === "Stop") await ui.stop();
    else await act(async () => ui.store().dispatch({ type: "editMessage", botId: chat.id, messageId: "corrected", text: "which two?" }));
    await vi.waitFor(() => expect(ui.box.value).toBe("the second one"), { timeout: 5000 });
    if (first === "answer") await act(async () => cancelled());
    expect(replyDraft(chat.threadId)).toBe(asked.id);
  });

  it("returns the queue only once when Regenerate is pressed three times", async () => {
    const returned = [{ threadId: bot.threadId, queueId: "next", text: "Only once" }];
    const ui = await mount({ bot }, (path) => path.endsWith("/edit") ? Response.json({ ok: true, returned }) : undefined);
    await act(async () => {
      for (let i = 0; i < 3; i++) ui.store().dispatch({ type: "editMessage", botId: bot.id, messageId: "again", text: "repeat" });
    });
    expect(ui.box.value).toBe("Only once");
  });

  it("keeps the indentation of what is already typed", async () => {
    const ui = await mount({ bot });
    await ui.send("first");
    await vi.waitFor(() => expect(ui.store().state.pendingQueued[bot.threadId]).toHaveLength(1), { timeout: 5000 });
    await ui.type("    indented();\n");
    await ui.stop();
    await vi.waitFor(() => expect(ui.box.value).toBe("first\n\n    indented();\n"), { timeout: 5000 });
  });

  it("clears a queued row when another client's Stop hands it back", async () => {
    const ui = await mount({ bot });
    await ui.send("from phone");
    await vi.waitFor(() => expect(ui.store().state.pendingQueued[bot.threadId]).toHaveLength(1), { timeout: 5000 });
    await ui.frame({
      kind: "queue.cancelled",
      botId: bot.id,
      sends: [{ threadId: bot.threadId, queueId: "q-from phone", text: "from phone" }],
    });
    expect(ui.store().state.pendingQueued[bot.threadId]).toBeUndefined();
    expect(ui.box.value).toBe("");
    expect(ui.posts.map((post) => post.path)).toEqual([`/api/bots/${bot.id}/messages`]);
  });

  it.each(["posted", "cancelled", "newer turn", "receipt first"])("stops a group send before its new turn key arrives (%s)", async outcome => {
    const group = { ...room, busyBotId: null, working: false, dispatchKey: "previous" };
    let finish!: (receipt: Response) => void;
    const posting = new Promise<Response>(resolve => { finish = resolve; });
    let sendId = "";
    let stop: unknown;
    const ui = await mount({ group }, (path, init) => {
      if (path.endsWith("/messages") && init?.method === "POST") {
        sendId = JSON.parse(String(init.body)).sendId;
        return posting;
      }
      if (path.endsWith("/interrupt")) {
        stop = JSON.parse(String(init?.body));
        return Response.json({ ok: true, stopped: outcome !== "newer turn" });
      }
    });
    await ui.send("next");
    expect(sendId).toBeTruthy();
    const message = { id: "current", role: "user", kind: "text", at: 2, text: "next", sendId };
    const cancelled = outcome === "cancelled";
    const receipt = () => act(async () => finish(Response.json({ ok: true, threadId: group.threadId, ...(cancelled ? { cancelled } : { message }) })));
    if (outcome === "receipt first") await receipt();
    await ui.stop();
    if (outcome !== "receipt first") await receipt();
    expect(ui.box.value).toBe(cancelled ? "next" : "");
    expect(ui.store().state.groups[0]?.messages.filter(row => row.sendId === sendId)).toEqual(cancelled ? [] : [message]);
    expect(stop).toMatchObject({ threadId: group.threadId, sendId });
  });

  it("returns a room line held by another window that is still open", async () => {
    const ui = await mount({ group: room });
    const id = `group:${room.id}:${room.threadId}`;
    setRoomHolds(localStorage, id, [{ text: "Next", requestText: "Next", threadId: room.threadId, sendId: "other", revision: 0, attachments: [] }]);
    await ui.stop();
    expect(getRoomHolds(localStorage, id)).toEqual([]);
    expect(ui.box.value).toBe("Next");
  });

  it("hands held room lines back instead of flushing them when the room settles", async () => {
    const ui = await mount({ group: room });
    await ui.send("held one", true);
    await ui.send("held two", true);
    expect(getRoomHolds(localStorage, `group:${room.id}:${room.threadId}`)).toHaveLength(2);
    await ui.stop();
    expect(ui.box.value).toBe("held one");
    expect(failedComposerSends(`group:${room.id}:${room.threadId}`).map((failed) => failed.text)).toEqual(["held two"]);
    expect(getRoomHolds(localStorage, `group:${room.id}:${room.threadId}`)).toEqual([]);
    await act(async () => ui.store().dispatch({ type: "groupPatched", group: { ...room, working: false, busyBotId: null } }));
    expect(ui.posts.map((post) => post.path)).toEqual([`/api/groups/${room.id}/interrupt`]);
  });

  it("keeps each held room line's own label and quote when Stop hands them back", async () => {
    const asked: Message = { id: "asked", role: "bot", kind: "text", text: "which one?", at: 1 };
    const quoted = { ...room, id: "room-quoted", threadId: "room-thread-quoted" };
    const draftId = `group:${quoted.id}:${quoted.threadId}`;
    const ui = await mount({ group: quoted, replyTo: asked });
    await ui.send("held one", true);
    await ui.send("held two", true);
    await ui.send("held three", true);
    await ui.stop();
    expect(ui.box.value).toBe("held one");
    expect(failedComposerSends(draftId).map(({ text, requestText, replyToId }) => ({ text, requestText, replyToId }))).toEqual([
      { text: "held two", requestText: "held two", replyToId: "asked" },
      { text: "held three", requestText: "held three", replyToId: "asked" },
    ]);
    expect(ui.host.textContent).toContain("Not sent: “held two”");
  });
});
