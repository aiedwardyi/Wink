// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { botDraftId, storedDraft, useDraft } from "@/lib/drafts";
import { chatSendOrder, roomSendOrder, withAcceptedMessages } from "@/lib/send-accept";
import { StoreProvider, useStore, visibleMessages, type Bot, type Group, type Message } from "./store";

const botIds = ["ada", "lee", ...Array.from({ length: 62 }, (_, i) => "bot-" + i)];
const tasks = ["t-ada", "t-trip"];
const room = "t-team";
const listTime = 6_000;
const missing = () => Response.json({ error: "not found" }, { status: 404 });
const invalid = () => Response.json({ error: "invalid page" }, { status: 400 });

// Freeze the answer when the PC reads it. More lines can arrive on the way to the phone.
function deliver(body: object, ms: number, signal?: AbortSignal | null) {
  const reply = Response.json(body);
  return new Promise<Response>((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => resolve(reply), ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

class Pc {
  active = "t-ada";
  rows = new Map<string, Message[]>();
  read = new Map<string, number>();
  queued = { "t-lee": [{ queueId: "q1", text: "after this turn", sendId: "waiting", at: Date.now() }] };
  frames: object[] = [];
  floor = 0;
  lines = new Set<Line>();
  cursor = (seq = this.frames.length) => "stream01:" + seq;

  constructor() {
    for (const threadId of [...botIds.map(id => "t-" + id), "t-trip", room]) {
      this.rows.set(threadId, [{ id: threadId + "-0", parentId: null, at: Date.now(), kind: "text", role: "user", text: "Start " + threadId }]);
    }
  }

  emit(frame: object) {
    const numbered = { ...frame, seq: this.frames.length + 1 };
    this.frames.push(numbered);
    for (const line of this.lines) line.frame(numbered, this.cursor());
  }

  write(threadId: string, text: string, fields: Partial<Message> = {}) {
    const rows = this.rows.get(threadId)!;
    const message: Message = {
      id: threadId + "-" + rows.length, parentId: rows.at(-1)!.id, at: Date.now(), role: "bot", kind: "text", text,
      ...(threadId === room && !fields.sendId && { from: { botId: "ada", name: "Ada", color: "blue" } }), ...fields,
    };
    rows.push(message);
    this.emit({ kind: "message", threadId, message });
    return message;
  }

  page(threadId: string, count: number, end = this.rows.get(threadId)!.length) {
    return { messages: this.rows.get(threadId)!.slice(Math.max(0, end - count), end), hasMore: end > count };
  }

  bot(id: string, count = 200): Bot {
    const threadId = id === "ada" ? this.active : "t-" + id;
    return {
      id, threadId, name: id, title: "", description: "", color: "blue", unread: false, readAt: this.read.get(threadId), notifications: true,
      busy: id === "lee", modelSelection: { instanceId: "inst", model: "m" },
      tasks: (id === "ada" ? tasks : [threadId]).map(threadId => ({ threadId, title: threadId, createdAt: 1 })),
      activeLeafId: this.rows.get(threadId)!.at(-1)!.id, ...this.page(threadId, count),
    };
  }

  group(count = 200): Group {
    return {
      id: "team", threadId: room, name: "Team", memberIds: ["ada", "lee"], defaultResponder: { kind: "mentions" },
      bulletin: "", createdAt: 1, unread: false, readAt: this.read.get(room), tasks: [{ threadId: room, title: "Team", createdAt: 1 }],
      ...this.page(room, count),
    };
  }

  answer = async (input: string, init?: RequestInit): Promise<Response> => {
    const { pathname, searchParams } = new URL(input, location.href);
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (pathname === "/api/instances") return Response.json({ instances: [{
        instanceId: "inst", displayName: "Local", driverKind: "fake", snapshot: { state: "available" }, models: { default: "m", options: [] },
      }] });
      if (pathname === "/api/routines") return Response.json({ routines: [], runs: [] });
      if (pathname === "/api/config") return Response.json({
        composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
        rooms: { turnTimeoutMinutes: 30 }, localVm: { mode: "shared", maxInstances: 1 },
      });
      if (pathname === "/api/bots/worker-status") return Response.json({ threads: {} });
      if (/^\/api\/catching-up\/[\w-]+$/.test(pathname)) return Response.json({ catchingUp: false });
      if (pathname === "/api/bots") {
        const size = Number(searchParams.get("messages") ?? 200);
        if (!Number.isInteger(size) || size < 0) return invalid();
        const count = Math.min(200, size);
        return deliver({
          bots: botIds.map(id => this.bot(id, count)), groups: [this.group(count)], queued: this.queued,
          createdSections: [], computerControl: Object.fromEntries(botIds.map(id => [id, { held: false, helpReason: null }])),
          turnSteps: {}, cursor: this.cursor(),
        }, listTime, init?.signal);
      }
      const threadId = /^\/api\/threads\/([\w-]+)\/messages$/.exec(pathname)?.[1];
      if (!threadId || !this.rows.has(threadId)) return missing();
      const rows = this.rows.get(threadId)!;
      const size = Number(searchParams.get("limit") ?? 50);
      const pages = Number(searchParams.get("pages") ?? 1);
      const before = searchParams.get("before");
      const around = searchParams.get("around");
      if (!Number.isInteger(size) || size < 0 || (before && around)) return invalid();
      if (!Number.isInteger(pages) || pages < 1 || pages > 5 || (pages > 1 && !before)) return invalid();
      const count = Math.min(200, size) * pages;
      const index = rows.findIndex(row => row.id === (before ?? around));
      if ((before || around) && index < 0) return missing();
      const end = before ? index : around ? Math.min(rows.length, Math.max(count, index + Math.floor(count / 2) + 1)) : rows.length;
      return deliver(this.page(threadId, count, end), 250, init?.signal);
    }
    const target = /^\/api\/(bot|group)s\/([\w-]+)(?:\/(messages|tasks\/([\w-]+)))?$/.exec(pathname);
    if (!target) return missing();
    const [, kind, id, action, task] = target;
    const chat = kind === "bot" ? botIds.includes(id) && this.bot(id) : id === "team" && this.group();
    if (!chat) return missing();
    if (task && method === "POST") {
      if (!chat.tasks?.some(row => row.threadId === task)) return missing();
      if (id === "ada") this.active = task;
      const fresh = kind === "bot" ? this.bot(id) : this.group();
      this.emit({ kind, [kind]: fresh });
      const { messages: _, hasMore: __, ...record } = fresh;
      return Response.json({ [kind]: searchParams.get("messages") === "0" ? record : fresh });
    }
    if (!action && method === "PATCH") {
      const { readAt } = JSON.parse(String(init?.body));
      if (readAt !== undefined) this.read.set(chat.threadId, readAt);
      const { messages: _, hasMore: __, ...record } = chat;
      return Response.json({ [kind]: { ...record, readAt: this.read.get(chat.threadId) } });
    }
    if (action === "messages" && method === "POST") {
      const { threadId, text, sendId, actedAt, sendSeq, sentAfterId } = JSON.parse(String(init?.body));
      if (threadId !== chat.threadId) return Response.json({ error: "wrong task" }, { status: 409 });
      const message = (sendId && chat.messages.find(row => row.sendId === sendId))
        ?? this.write(threadId, text, { role: "user", sendId, actedAt, sendSeq, sentAfterId });
      return Response.json({ ok: true, threadId, message }, { status: 202 });
    }
    return missing();
  };
}

let pc: Pc;
class Line {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor(url: string) {
    const { pathname, searchParams } = new URL(url, location.href);
    queueMicrotask(() => {
      if (!this.onopen) return;
      if (pathname !== "/api/events") return this.onerror?.();
      pc.lines.add(this);
      this.onopen();
      const since = Number(/^stream01:(\d+)$/.exec(searchParams.get("since") ?? "")?.[1]);
      const resumed = since >= pc.floor && since <= pc.frames.length;
      this.frame({ kind: "hello", cursor: pc.cursor(), resumed, now: Date.now() });
      if (resumed) pc.frames.slice(since).forEach((frame, i) => this.frame(frame, pc.cursor(since + i + 1)));
    });
  }
  frame(frame: object, lastEventId = "") { this.onmessage?.({ data: JSON.stringify(frame), lastEventId }); }
  close() { pc.lines.delete(this); }
}

let store: ReturnType<typeof useStore>;
let draft: ReturnType<typeof useDraft>;
let root: ReturnType<typeof createRoot>;
const advance = (ms: number) => act(async () => void await vi.advanceTimersByTimeAsync(ms));
const show = (state: DocumentVisibilityState) => act(async () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
});
const select = (id: string) => act(async () => store.dispatch({ type: "select", id }));
const switchTask = (threadId: string) => act(async () => store.dispatch({ type: "switchTask", botId: "ada", threadId }));
const draftId = (threadId: string) => threadId === room ? "group:team:" + room : botDraftId("ada", threadId);
const selected = () => [...store.state.bots, ...store.state.groups].find(chat => chat.id === store.state.selectedId);

function Probe() {
  store = useStore();
  draft = useDraft(draftId(selected()?.threadId ?? ""));
  return null;
}

const words = (rows: Message[]) => rows.map(row => [row.from?.name ?? row.role, row.text]);
function screen() {
  const chat = selected()!;
  const accepted = store.state.acceptedSends[chat.threadId];
  const shown = "memberIds" in chat ? roomSendOrder(chat.messages, accepted)
    : chatSendOrder(withAcceptedMessages(visibleMessages(chat), accepted, store.state.pendingQueued[chat.threadId]));
  return { thread: chat.threadId, lines: words(shown.messages) };
}

function expected(thread: string) {
  const rows = pc.rows.get(thread)!;
  return { thread, lines: words(thread === room ? roomSendOrder(rows).messages : chatSendOrder(rows).messages) };
}

afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function returnTo(threadId: string, replay: boolean) {
  vi.useFakeTimers();
  pc = new Pc();
  const alerts: string[] = [];
  window.location.href = "https://phone.example/";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { userAgent: "Mobile", onLine: true });
  vi.stubGlobal("Notification", class { static permission = "granted"; constructor(title: string) { alerts.push(title); } });
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.stubGlobal("fetch", pc.answer);
  vi.stubGlobal("EventSource", Line);
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await advance(listTime);
  await select(threadId === room ? "team" : "ada");
  if (threadId === "t-trip") await switchTask(threadId);
  await advance(250);
  await act(async () => draft[1]("half written"));
  expect(screen()).toEqual(expected(threadId));
  expect(store.state.pendingQueued).toEqual(pc.queued);

  await show("hidden");
  pc.lines.clear();
  // The phone suspends its timers and loses the socket while the PC keeps working.
  for (const hour of [1, 2, 3]) {
    vi.setSystemTime(Date.now() + 3_600_000);
    for (const id of [...tasks, "t-lee"]) pc.write(id, id + " hour " + hour);
    pc.write(room, "team hour " + hour, hour === 2 ? { from: { botId: "lee", name: "Lee", color: "blue" } } : {});
  }
  if (!replay) pc.floor = pc.frames.length;
  expect(screen().lines).toEqual([["user", "Start " + threadId]]);
  await show("visible");
  return alerts;
}

it.each([
  { name: "one bot" },
  { name: "a group", opened: room },
  { name: "the same bot's other task", opened: "t-trip" },
  { name: "a live reply", live: true },
  { name: "my send", send: true },
  { name: "a chat switch", switchTo: room },
  { name: "a task switch", switchTo: "t-trip" },
  { name: "an intact replay", replay: true },
])("catches up within a second after three hours away and stays live with $name", async ({ opened = "t-ada", switchTo, live, send, replay }) => {
  const alerts = await returnTo(opened, Boolean(replay));
  const current = switchTo ?? opened;
  await advance(100);
  if (live) await act(async () => { pc.write(opened, "still working"); });
  if (send) {
    await act(async () => {
      const [text, change] = draft;
      change("");
      store.dispatch({ type: "send", botId: "ada", threadId: opened, sendId: "sent", text, keep: { draftId: draftId(opened), text } });
    });
    await act(async () => draft[1]("next draft"));
  }
  if (switchTo) {
    if (current === room) await select("team");
    else await switchTask(current);
    await act(async () => { pc.write(opened, "only for the old chat"); });
  }
  await advance(900);
  expect.soft(screen(), "one second after the PC answered").toEqual(expected(current));
  if (send) expect(screen().lines.filter(([, text]) => text === "half written")).toEqual([["user", "half written"]]);
  const kept = send ? "next draft" : "half written";
  expect(draft[0]).toBe(switchTo ? "" : kept);
  expect(store.state.pendingQueued).toEqual(pc.queued);

  await act(async () => {
    pc.write(current, "next reply");
    pc.write("t-lee", "ready");
    pc.emit({ kind: "notify", at: Date.now(), notification: { kind: "done", botId: "lee", threadId: "t-lee", title: "Lee finished", body: "ready" } });
  });
  await advance(1_000);
  expect.soft(screen(), "live while the full list is still in flight").toEqual(expected(current));
  await advance(listTime - 2_000);
  expect(screen()).toEqual(expected(current));
  await advance(1_000);
  await act(async () => { pc.write(current, "after the list"); });
  expect(screen()).toEqual(expected(current));
  expect(alerts).toEqual(["Lee finished"]);
  expect(store.state.pendingQueued).toEqual(pc.queued);
  expect(storedDraft(draftId(opened))).toBe(kept);
  expect(store.state.bots.map(bot => [bot.id, bot.threadId, words(visibleMessages(bot))])).toEqual(
    botIds.map(id => {
      const thread = id === "ada" ? pc.active : "t-" + id;
      return [id, thread, words(pc.rows.get(thread)!)];
    }),
  );
  expect(store.state.groups.map(group => [group.id, group.threadId, words(group.messages)])).toEqual([["team", room, words(pc.rows.get(room)!)]]);
  if (send) expect(words(pc.rows.get(opened)!.filter(row => row.sendId === "sent"))).toEqual([["user", "half written"]]);
  if (switchTo) {
    if (current === room) await select("ada");
    else await switchTask(opened);
    expect(screen()).toEqual(expected(opened));
    expect(draft[0]).toBe(kept);
  }
});
