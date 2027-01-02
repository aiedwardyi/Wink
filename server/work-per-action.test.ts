import { EventEmitter, once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MapSnapshot } from "../shared/map-pane.ts";
import { coldLoad } from "./cold-thread.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { createWorkerMap } from "./map-pane.ts";
import { applySyncedRows } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { chat, pane, sessionOf, SIZE } from "./testing/helper-chat.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const fresh = () => new Store(() => ({ instanceId: "fake", model: "m" }));

type Work = { cold: number; warm: number };

/** Rows this thread takes from the tables, and every line of each whole chat it asks for. */
function countServer(store: Store) {
  const rows = countRows();
  const whole = vi.spyOn(store, "messagesFor");
  return () => rows.rows + whole.mock.calls.length * SIZE;
}

async function codeLabels(helpers: number): Promise<Work> {
  const { id: botId, threadId } = fresh().createBot({}, { seedMessages: false });
  applySyncedRows(threadId, chat(helpers), `r${SIZE - 1}`);
  const store = fresh();
  const panes = Array.from({ length: helpers }, (_, i) => ({ sessionId: sessionOf(i), cwd: "", host: "fixture" }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => url.endsWith("/map-events")
    ? new Response(new ReadableStream({ start(controller) { init.signal!.addEventListener("abort", () => controller.close()); } }))
    : Response.json({ panes }));
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(this: EventEmitter, data: string) { this.emit("snapshot", JSON.parse(data.slice(6))); },
  });
  const shown = async (act: () => unknown): Promise<MapSnapshot> => {
    const next = async (): Promise<MapSnapshot> => {
      const [data]: MapSnapshot[] = await once(res, "snapshot");
      return data.reading ? next() : data;
    };
    const read = next();
    await act();
    return read;
  };
  const map = createWorkerMap(store, () => ({ url: "https://fixture.invalid", token: "fixture" }));
  try {
    let work = countServer(store);
    expect((await shown(() => map.handle({ method: "GET" } as IncomingMessage, res as unknown as ServerResponse, botId, "live", new URL("https://fixture.invalid/live")))).workers).toHaveLength(helpers);
    const cold = work();
    vi.restoreAllMocks();
    await coldLoad(store, threadId);
    work = countServer(store);
    const { workers } = await shown(() => store.appendMessage(threadId, { role: "bot", kind: "note", text: `[pane ${pane(0)}] [Job0] Newest step` }));
    expect(workers[0]!.reason).toBe("Newest step");
    expect(workers.every(({ reason }) => reason)).toBe(true);
    return { cold, warm: work() };
  } finally {
    res.emit("close");
    vi.restoreAllMocks();
  }
}

async function closeQuestion(helpers: number): Promise<Work> {
  const close = async (loaded: boolean) => {
    const maker = fresh();
    const member = maker.createBot({}, { seedMessages: false });
    const { id, threadId } = maker.createGroup("Garden", [member.id])!;
    const ask: Message = {
      id: "ask", parentId: `r${SIZE - 1}`, at: SIZE + 1, role: "bot", kind: "options", from: { botId: member.id, name: member.name, color: "blue" },
      card: { title: "Which one?", subtitle: "Pick a color", options: ["Red", "Blue"], askUser: true, staysOpen: true },
    };
    applySyncedRows(threadId, [...chat(helpers), ask], ask.id);
    const store = fresh();
    if (loaded) await coldLoad(store, threadId);
    const routes = createGroupRoutes({ store, clientMessage: (message: Message) => message } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const work = countServer(store);
    expect((await routes.closeCard(id, ask.id, { dismissed: true })).status).toBe(200);
    const count = work();
    vi.restoreAllMocks();
    expect(store.row(threadId, ask.id)?.card?.dismissed).toBe(true);
    return count;
  };
  return { cold: await close(false), warm: await close(true) };
}

// Passes over the whole chat, however many helpers it has.
describe.each<[string, (helpers: number) => Promise<Work>, number]>([
  ["the labels of the Code tab", codeLabels, 3],
  ["closing a question in a group", closeQuestion, 1.1],
])("%s", (_, act, passes) => {
  it.each([1, 20, 40])("reads the chat a few times at most with %i helpers, cold and warm", async (helpers) => {
    const { cold, warm } = await act(helpers);
    expect.soft(cold / SIZE, "cold").toBeLessThanOrEqual(passes);
    expect(warm / SIZE, "warm").toBeLessThanOrEqual(passes);
  });
});
