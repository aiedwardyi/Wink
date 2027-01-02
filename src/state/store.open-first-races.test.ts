// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { botDraftId, useDraft } from "@/lib/drafts";
import { reloadHeld, workHeld } from "@/lib/reload-hold";
import { chatSendOrder, roomSendOrder, withAcceptedMessages } from "@/lib/send-accept";
import { SAME_BOT_SEND_PREFIX } from "../../shared/live-call";
import { speaker } from "@/lib/tts";
import { liveReply } from "@/lib/turn-stage";
import { workerRuns } from "@/lib/worker-runs";
import { StoreProvider, useStore, useStreaming, visibleMessages, type Bot, type Group, type Message } from "./store";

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
    const timer = Number.isFinite(ms) ? setTimeout(() => resolve(reply), ms) : undefined;
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

class Pc {
  active = "t-ada";
  listDelay = listTime;
  pageDelay = 250;
  readDelay = 0;
  legacy = false;
  unread = new Set<string>();
  permissions: Message[] = [];
  busy = false;
  notices: string[] = [];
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
      id: threadId + "-" + rows.length, parentId: rows.at(-1)?.id ?? null, at: Date.now(), role: "bot", kind: "text", text,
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
      id, threadId, name: id, title: "", description: "", color: "blue", unread: this.unread.has(threadId), readAt: this.read.get(threadId), notifications: true,
      busy: id === "lee" || (id === "ada" && this.busy), workingThreadId: id === "lee" || (id === "ada" && this.busy) ? threadId : null,
      modelSelection: { instanceId: "inst", model: "m" },
      tasks: (id === "ada" ? tasks : [threadId]).map(threadId => ({ threadId, title: threadId, createdAt: 1 })),
      activeLeafId: this.rows.get(threadId)!.at(-1)?.id ?? null, ...this.page(threadId, count),
      ...(threadId === "t-ada" && this.permissions.length ? { workerPermissions: this.permissions } : {}),
    };
  }

  group(count = 200): Group {
    return {
      id: "team", threadId: room, name: "Team", memberIds: ["ada", "lee"], defaultResponder: { kind: "mentions" },
      bulletin: "", createdAt: 1, unread: this.unread.has(room), readAt: this.read.get(room), tasks: [{ threadId: room, title: "Team", createdAt: 1 }],
      ...this.page(room, count),
    };
  }

  record(threadId: string) {
    const source = threadId === room ? this.group() : this.bot(tasks.includes(threadId) ? "ada" : threadId.slice(2));
    const { messages: _, hasMore: __, workerPermissions: ___, ...chat } = source;
    return chat;
  }

  announce(threadId: string) {
    if (threadId === room) return this.emit({ kind: "group", group: this.record(threadId) });
    const { activeLeafId: _, ...bot } = this.record(threadId) as Partial<Bot>;
    this.emit({ kind: "bot", bot });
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
        if (this.readDelay) await deliver({}, this.readDelay, init?.signal);
        const size = Number(searchParams.get("messages") ?? 200);
        if (!Number.isInteger(size) || size < 0) return invalid();
        const count = Math.min(200, size);
        return deliver({
          bots: botIds.map(id => this.bot(id, count)), groups: [this.group(count)], queued: this.queued,
          createdSections: [], computerControl: Object.fromEntries(botIds.map(id => [id, { held: false, helpReason: null }])),
          turnSteps: {}, cursor: this.cursor(),
        }, this.listDelay - this.readDelay, init?.signal);
      }
      const threadId = /^\/api\/threads\/([\w-]+)\/messages$/.exec(pathname)?.[1];
      if (!threadId || !this.rows.has(threadId)) return missing();
      if (this.readDelay) await deliver({}, this.readDelay, init?.signal);
      const rows = this.rows.get(threadId)!;
      const size = Number(searchParams.get("limit") ?? 50);
      const pages = Number(searchParams.get("pages") ?? 1);
      const before = searchParams.get("before");
      const around = searchParams.get("around");
      if (!Number.isInteger(size) || size < 0 || (before && around)) return invalid();
      if (!Number.isInteger(pages) || pages < 1 || pages > 5 || (pages > 1 && around)) return invalid();
      const count = Math.min(200, size) * pages;
      const index = rows.findIndex(row => row.id === (before ?? around));
      if ((before || around) && index < 0) return missing();
      const end = before ? index : around ? Math.min(rows.length, Math.max(count, index + Math.floor(count / 2) + 1)) : rows.length;
      const open = before || around || this.legacy ? {} : { cursor: this.cursor(), chat: this.record(threadId) };
      return deliver({ ...this.page(threadId, count, end), ...open }, this.pageDelay - this.readDelay, init?.signal);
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
      const { readAt, unread } = JSON.parse(String(init?.body));
      if (readAt !== undefined) this.read.set(chat.threadId, readAt);
      if (unread === false) this.unread.delete(chat.threadId);
      queueMicrotask(() => this.announce(chat.threadId));
      const { messages: _, hasMore: __, ...record } = kind === "bot" ? this.bot(id) : this.group();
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
let stream: ReturnType<typeof useStreaming>;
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
  stream = useStreaming();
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

async function sleep(threadId = "t-ada", seed?: () => void) {
  vi.useFakeTimers();
  pc = new Pc();
  seed?.();
  window.location.href = "https://phone.example/";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { userAgent: "Mobile", onLine: true });
  vi.stubGlobal("Notification", class { static permission = "granted"; constructor(title: string) { pc.notices.push(title); } });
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
  if (!seed) expect(screen()).toEqual(expected(threadId));
  expect(store.state.pendingQueued).toEqual(pc.queued);

  await show("hidden");
  pc.lines.clear();
  // The phone suspends its timers and loses the socket while the PC keeps working.
  for (const hour of [1, 2, 3]) {
    vi.setSystemTime(Date.now() + 3_600_000);
    for (const id of [...tasks, "t-lee"]) pc.write(id, id + " hour " + hour);
    pc.write(room, "team hour " + hour, hour === 2 ? { from: { botId: "lee", name: "Lee", color: "blue" } } : {});
  }
  pc.floor = pc.frames.length;
}

async function wake() {
  pc.floor = pc.frames.length;
  await show("visible");
}

const ada = "t-ada";
const sent = (chat: string) => pc.rows.get(chat)!;
const currentBot = () => store.state.bots.find(b => b.id === "ada")!;
const now = () => screen().lines.map(([, text]) => text);
const byPc = (chat: string) => sent(chat).map(row => row.text);

const sessionId = "ab123456-0000-4000-a000-000000000000";
const waiting = () => workerRuns(visibleMessages(currentBot()), currentBot().workerPermissions).filter(run => run.state === "waiting").map(run => run.sessionId);
const work = () => act(async () => { pc.busy = true; pc.announce(ada); });
const type = (threadId: string, delta: string) => act(async () => pc.emit({ kind: "runtime", event: {
  type: "content.delta", threadId, turnId: "running", createdAt: new Date().toISOString(), streamKind: "assistant_text", delta,
} }));

/** A helper's question on a line above the page: only the list can bring it. */
function question() {
  const request = pc.write(ada, "[pane ab123456] [Report] PERMISSION: Review the request in the worker.", {
    kind: "note", workerSessionId: sessionId, workerPermission: "open",
  });
  pc.permissions = [request];
  for (let i = 0; i < 205; i++) pc.write(ada, "later " + i);
  return request;
}

function answered(request: Message) {
  const message: Message = { ...request, workerPermission: "closed" };
  sent(ada)[sent(ada).indexOf(request)] = message;
  pc.permissions = [];
  pc.emit({ kind: "message.patch", threadId: ada, message });
}

/** The list as a newer PC sends it, and what that PC answers besides. */
function listWith(change: (ada: Bot) => void, more: Record<string, object> = {}) {
  const answer = pc.answer;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input, location.href);
    if (more[pathname]) return Response.json(more[pathname]);
    const reply = await answer(input, init);
    if (pathname !== "/api/bots") return reply;
    const list = await reply.json();
    change(list.bots.find((bot: Bot) => bot.id === "ada"));
    return Response.json(list);
  });
}

it.each([ada, room])("acknowledges a reply seen while both reads are on their way in %s", async thread => {
  await sleep(thread);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  pc.readDelay = 150;
  await wake();
  await advance(50);
  let at = 0;
  await act(async () => {
    at = pc.write(thread, "seen in foreground").at;
    pc.unread.add(thread);
    pc.announce(thread);
  });
  await advance(6_950);
  expect(now()).toEqual(byPc(thread));
  expect({ unreadOnPC: pc.unread.has(thread), unreadOnPhone: selected()?.unread, readThroughReply: pc.read.get(thread) === at })
    .toEqual({ unreadOnPC: false, unreadOnPhone: false, readThroughReply: true });
});

it.each([ada, room])("keeps a reply unread if it comes to the background in %s", async thread => {
  await sleep(thread);
  pc.readDelay = 150;
  await wake();
  await advance(50);
  await act(async () => {
    pc.write(thread, "not seen");
    pc.unread.add(thread);
    pc.announce(thread);
  });
  await advance(6_950);
  expect(now()).toEqual(byPc(thread));
  expect({ unread: pc.unread.has(thread), readAt: pc.read.get(thread) }).toEqual({ unread: true, readAt: undefined });
});

it.each([
  { thread: ada, legacy: false, when: 200 }, { thread: room, legacy: false, when: 200 },
  { thread: ada, legacy: false, when: 500 }, { thread: room, legacy: false, when: 500 },
  { thread: ada, legacy: true, when: 50 }, { thread: room, legacy: true, when: 50 },
])("acknowledges a visible reply at $when ms in $thread (previous server = $legacy)", async ({ thread, when, legacy }) => {
  await sleep(thread);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  pc.legacy = legacy;
  pc.readDelay = 150;
  await wake();
  await advance(when);
  let at = 0;
  await act(async () => {
    at = pc.write(thread, "seen in foreground").at;
    pc.unread.add(thread);
    pc.announce(thread);
  });
  await advance(7_000 - when);
  expect(now()).toEqual(byPc(thread));
  expect({ unreadOnPC: pc.unread.has(thread), unreadOnPhone: selected()?.unread, readThroughReply: pc.read.get(thread) === at })
    .toEqual({ unreadOnPC: false, unreadOnPhone: false, readThroughReply: true });
});

/** An answer is read as the link goes, so its read mark never reaches the PC. */
async function readAsTheLinkGoes(thread: string) {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await wake();
  await advance(7_000);
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => init?.method === "PATCH" ? Promise.reject(new TypeError("offline")) : pc.answer(input, init));
  await act(async () => {
    pc.write(thread, "read as the link went");
    pc.unread.add(thread);
    pc.announce(thread);
  });
  expect(selected()?.unread).toBe(false);
  await show("hidden");
  pc.lines.clear();
  vi.setSystemTime(Date.now() + 3_600_000);
  pc.write("t-lee", "meanwhile");
  vi.stubGlobal("fetch", pc.answer);
}

it.each([ada, room])("sends a lost read mark again when the phone is back in %s", async thread => {
  await sleep(thread);
  await readAsTheLinkGoes(thread);
  await wake();
  await advance(7_000);
  expect({ unreadOnPC: pc.unread.has(thread), unreadOnPhone: selected()?.unread }).toEqual({ unreadOnPC: false, unreadOnPhone: false });
});

it.each([ada, room])("keeps the dot of a routine that asked after a lost read mark in %s", async thread => {
  await sleep(thread);
  const run = pc.write(thread, "", { kind: "routine.run", routineRun: { runId: "run", routineId: "tide", routineName: "Tide", status: "running" } });
  await readAsTheLinkGoes(thread);
  run.routineRun = { ...run.routineRun!, status: "waiting" };
  pc.unread.add(thread);
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await wake();
  await advance(7_000);
  expect({ unreadOnPC: pc.unread.has(thread), unreadOnPhone: selected()?.unread }).toEqual({ unreadOnPC: true, unreadOnPhone: true });
});

/** An answer comes in front of the reader, and the PC deals with its read mark as `reply` says. */
async function readWith(thread: string, reply: () => Promise<Response>) {
  const marks: string[] = [];
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await wake();
  await advance(7_000);
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => init?.method === "PATCH" ? (marks.push(input), reply()) : pc.answer(input, init));
  await act(async () => {
    pc.write(thread, "read in front");
    pc.unread.add(thread);
    pc.announce(thread);
  });
  expect(marks).toHaveLength(1);
  return marks;
}

it.each([ada, room])("sends a read mark the PC refused no second time in %s", async thread => {
  await sleep(thread);
  const marks = await readWith(thread, async () => Response.json({ error: "forbidden" }, { status: 403 }));
  for (const line of ["one", "two", "three"]) {
    await show("hidden");
    pc.lines.clear();
    vi.setSystemTime(Date.now() + 3_600_000);
    pc.write("t-lee", line);
    await wake();
    await advance(7_000);
  }
  expect(marks).toHaveLength(1);
});

it.each([ada, room])("lets an update reload past a read mark without an answer in %s", async thread => {
  await sleep(thread);
  await readWith(thread, () => new Promise(() => {}));
  expect({ reloadHeld: reloadHeld(), workHeld: workHeld() }).toEqual({ reloadHeld: false, workHeld: false });
});

it("keeps a helper's question that only the list can supply when the bot starts working", async () => {
  await sleep();
  question();
  await wake();
  await advance(500);
  await work();
  await advance(6_500);
  expect(waiting()).toEqual([sessionId]);
});

it.each([true, false])("a question answered before the list lands stays answered (bot works = %s)", async works => {
  await sleep();
  const request = question();
  await wake();
  await advance(500);
  await act(async () => answered(request));
  if (works) await work();
  await advance(6_500);
  expect(waiting()).toEqual([]);
});

it("a question answered between the reading of the list and of the page stays answered", async () => {
  await sleep();
  const request = question();
  const answer = pc.answer;
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
    const reply = answer(input, init);
    if (new URL(input, location.href).pathname === "/api/bots") answered(request);
    return reply;
  });
  await wake();
  await advance(7_000);
  expect(waiting()).toEqual([]);
});

it("a branch opened before the list lands keeps its own helpers", async () => {
  await sleep();
  question();
  await wake();
  await advance(500);
  await act(async () => pc.emit({ kind: "thread", threadId: ada, activeLeafId: sent(ada).at(-1)!.id, workerPermissions: [] }));
  await advance(6_500);
  expect(waiting()).toEqual([]);
});

it("the helpers' status that comes after the list reaches a chat opened meanwhile", async () => {
  await sleep(room);
  const request = question();
  listWith(bot => { delete bot.workerPermissions; bot.workerStatusLater = true; },
    { "/api/bots/worker-status": { threads: { [ada]: { workerPermissions: [request], open: [request.id] } } } });
  await wake();
  await advance(300);
  await select("ada");
  await advance(400);
  await work();
  await advance(7_500);
  expect(waiting()).toEqual([sessionId]);
});

it("keeps the list's count of unread replies above the page when the bot starts working", async () => {
  await sleep();
  const earlierReplies = { before: "above", count: 7 };
  listWith(bot => { bot.earlierReplies = earlierReplies; });
  await wake();
  await advance(500);
  await work();
  await advance(6_500);
  expect(currentBot().earlierReplies).toEqual(earlierReplies);
});

it("an older line shows its newest correction, not the one from before the phone slept", async () => {
  await sleep(ada, () => { for (let i = 1; i < 230; i++) pc.write(ada, "older " + i); });
  await wake();
  await advance(7_000);
  const first = { ...sent(ada)[2], text: "first correction" };
  await act(async () => pc.emit({ kind: "message.patch", threadId: ada, message: first }));
  await show("hidden");
  pc.lines.clear();
  vi.setSystemTime(Date.now() + 3_600_000);
  sent(ada)[2] = { ...first, text: "second correction" };
  pc.write(ada, "while away");
  await wake();
  await advance(7_000);
  const before = currentBot().messages[0].id;
  const messages = sent(ada).slice(0, sent(ada).findIndex(row => row.id === before));
  await act(async () => store.dispatch({ type: "olderMessages", threadId: ada, before, messages, hasMore: false }));
  expect(now()[2]).toBe("second correction");
});

it.each([ada, room])("keeps the place of a reader further up, with every line as it is now, in %s", async thread => {
  await sleep(thread, () => { for (let i = 1; i < 230; i++) pc.write(thread, "older " + i); });
  await wake();
  await advance(7_000);
  const scrollUp = () => act(async () => {
    const before = selected()!.messages[0].id;
    store.dispatch({ type: "olderMessages", threadId: thread, before, messages: sent(thread).slice(0, sent(thread).findIndex(row => row.id === before)), hasMore: false });
  });
  await scrollUp();
  expect(now()[2]).toBe("older 2");
  await show("hidden");
  pc.lines.clear();
  vi.setSystemTime(Date.now() + 3_600_000);
  sent(thread)[2] = { ...sent(thread)[2], text: "corrected" };
  pc.write(thread, "while away");
  await wake();
  await advance(500);
  expect(now()).toEqual(byPc(thread));
  await advance(6_500);
  expect(now()).toEqual(byPc(thread));
});

it("a group's reply types on while the list is on its way and after it", async () => {
  await sleep(room);
  await wake();
  await advance(500);
  await type(room, "first");
  await advance(200);
  const typed = () => liveReply(stream, room, store.state.groups[0].messages.at(-1)?.id)?.text;
  expect.soft(typed()).toBe("first");
  await advance(6_500);
  await type(room, " second");
  await advance(200);
  expect(typed()).toBe("first second");
});

it("a reply to a line said in a call is not read out", async () => {
  const speak = vi.spyOn(speaker, "speak").mockResolvedValue(undefined);
  await sleep();
  const bot = pc.bot.bind(pc);
  pc.bot = (id, count) => ({ ...bot(id, count), speakReplies: true });
  pc.write(ada, "asked in the call", { role: "user", sendId: SAME_BOT_SEND_PREFIX + "1" });
  pc.busy = true;
  await wake();
  await advance(500);
  await act(async () => { pc.write(ada, "answered in the call"); });
  await advance(6_500);
  expect(speak).not.toHaveBeenCalled();
});
