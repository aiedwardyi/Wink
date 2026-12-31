import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";

import type { MapSnapshot } from "../shared/map-pane.ts";
import { paneLines, paneReason } from "../shared/pane-note.ts";
import { placed, sortRows } from "../shared/path-rows.ts";
import { createWorkerMap } from "./map-pane.ts";
import { closeMessageDb } from "./message-db.ts";
import { Store, type Message, type StoreChange } from "./store.ts";
import { removeRows } from "./testing/remove-rows.ts";

afterEach(() => vi.unstubAllGlobals());

const session = (index: number) => index.toString(16).padStart(8, "0") + "-pane";

async function open(store: Store, count: number, botId = "bot") {
  const panes = Array.from({ length: count }, (_, i) => ({ sessionId: session(i), cwd: "", host: "fixture" }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => url.endsWith("/map-events")
    ? new Response(new ReadableStream({ start(controller) { init.signal!.addEventListener("abort", () => controller.close()); } }))
    : Response.json({ panes }));
  const feature = createWorkerMap(store, () => ({ url: "https://fixture.invalid", token: "fixture" }));
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(this: EventEmitter, data: string) { this.emit("snapshot", JSON.parse(data.slice(6))); },
  });
  const next = () => new Promise<MapSnapshot>(resolve => {
    const listen = (data: MapSnapshot) => { if (!data.reading) { res.off("snapshot", listen); resolve(data); } };
    res.on("snapshot", listen);
  });
  const first = next();
  await feature.handle({ method: "GET" } as IncomingMessage, res as unknown as ServerResponse, botId, "live", new URL("https://fixture.invalid/live"));
  expect((await first).workers).toHaveLength(count);
  return { next, panes, close: () => res.emit("close") };
}

async function loaded(messages: Message[], count: number, countVisits: boolean) {
  let reads = 0, visits = 0;
  const rows = countVisits ? new Proxy(messages, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) visits++;
      return Reflect.get(target, key, receiver);
    },
  }) : messages;
  sortRows(rows, 0);
  let notify: (change: StoreChange) => void;
  const store = {
    bot: () => ({ id: "bot", name: "Teacher", threadId: "thread" }),
    taskByThread: () => undefined,
    loaded: () => true,
    messagesFor: () => { reads++; return rows; },
    onChange: (listener: typeof notify) => { notify = listener; return () => {}; },
  } as unknown as Store;
  const { panes, next, close } = await open(store, count);
  reads = 0;
  const append = async (message: Message) => {
    messages.push(message);
    placed(rows, messages.length - 1);
    visits = 0;
    const updated = next();
    notify({ type: "message", threadId: "thread", message });
    const { workers } = await updated;
    return { workers, reads, visits };
  };
  return { append, panes, close };
}

async function refresh(count: number, size: number, labeled = false) {
  const messages = Array.from({ length: size }, (_, i): Message => ({
    id: `old${i}`, role: "bot", at: i, parentId: i ? `old${i - 1}` : null,
    ...(i % 20 ? { kind: "text", text: "ok" } : { kind: "note", text: `[pane ffffffff] [earlier] Finished check ${i}` }),
  }));
  if (labeled) for (let i = 1; i < count; i++) {
    messages[i] = { ...messages[i], kind: "note", text: `[pane ${session(i).slice(0, 8)}] DONE task sha=abc\nPlain: File ${i}\nDetails` };
  }
  if (labeled && count > 1) messages[25] = { ...messages[25], at: 0, text: "[pane 0000001] Earlier clock" };
  const { append, panes, close } = await loaded(messages, count, labeled);
  let matches = 0;
  const startsWith = String.prototype.startsWith;
  try {
    const message: Message = { id: "new", role: "bot", at: size, parentId: messages.at(-1)!.id, kind: "note", text: "[pane 00000000] [active] Latest work" };
    const lines = [...paneLines([message, ...messages.toReversed()], 0)];
    const expected = panes.map(pane => paneReason(lines, pane.sessionId, 0));
    if (labeled) String.prototype.startsWith = function (prefix, at) {
      if (this.endsWith("-pane")) matches++;
      return startsWith.call(this, prefix, at);
    };
    const start = performance.now();
    const turn = new Promise<number>(resolve => setImmediate(() => resolve(Math.round(performance.now() - start))));
    const { workers, reads, visits } = await append(message);
    expect(workers.map(worker => worker.reason)).toEqual(expected);
    return { reads, visits, matches, ms: await turn };
  } finally {
    String.prototype.startsWith = startsWith;
    close();
  }
}

it("shares one loaded chat read across Code's helper labels when one note arrives", async () => {
  const short = await refresh(40, 500);
  const one = await refresh(1, 120_000);
  const twenty = await refresh(20, 120_000);
  const forty = await refresh(40, 120_000);
  expect(forty.reads, JSON.stringify({ short, one, twenty, forty })).toBeLessThanOrEqual(one.reads);
});

it("stops at the latest matching note and shares the walk for all other helpers", async () => {
  const one = await refresh(1, 2_000, true);
  expect(one.visits).toBe(1);
  const many = await refresh(1_700, 2_000, true);
  expect(many.visits).toBeLessThanOrEqual(2_000);
  expect(many.matches).toBeLessThan(4_000);
});

it("reads only the new note even when another helper has no label", async () => {
  const messages = Array.from({ length: 2_000 }, (_, i): Message => ({
    id: `m${i}`, role: "bot", at: i + 1, parentId: i ? `m${i - 1}` : null,
    kind: "note", text: `[pane 00000001] [Step] Historical note ${i}`,
  }));
  const { append, close } = await loaded(messages, 2, true);
  try {
    const { workers, visits } = await append({ id: "new", role: "bot", at: 3_000, parentId: "m1999", kind: "note", text: "[pane 00000001] [Step] Latest" });
    expect(workers[1]?.reason).toBe("Latest");
    expect(workers[0]?.reason).toBeUndefined();
    expect(visits).toBeLessThan(100);
  } finally {
    close();
  }
});

it.each(["edit", "delete", "restart"])("keeps the right helper label after %s", async (change) => {
  const fresh = () => new Store(() => ({ instanceId: "test", model: "test" }));
  let store = fresh();
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const note = (text: string) => store.appendMessage(threadId, { role: "bot", kind: "note", text });
  note("[pane 00000001] Earlier");
  store.messagesFor(threadId);
  let live = await open(store, 2, id);
  try {
    const first = live.next();
    const last = note("[pane 00000001] Latest");
    expect((await first).workers[1]?.reason).toBe("Latest");

    if (change === "restart") {
      live.close();
      store.flushSaves();
      closeMessageDb();
      store = fresh();
      store.messagesFor(threadId);
      live = await open(store, 2, id);
    }
    const updated = live.next();
    if (change === "edit") store.patchMessage(threadId, last.id, { text: "[pane 00000001] Edited" });
    else {
      if (change === "delete") removeRows(store, threadId, [last.id]);
      note("[pane 00000000] Next");
    }
    expect((await updated).workers[1]?.reason).toBe(change === "edit" ? "Edited" : change === "delete" ? "Earlier" : "Latest");
  } finally {
    live.close();
    closeMessageDb();
  }
});
