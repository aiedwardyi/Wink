import { EventEmitter, once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";

import type { MapSnapshot } from "../shared/map-pane.ts";
import { createWorkerMap } from "./map-pane.ts";
import type { Message, Store, StoreChange } from "./store.ts";

afterEach(() => vi.unstubAllGlobals());

async function refresh(count: number, size: number) {
  const session = (index: number) => index.toString(16).padStart(8, "0") + "-pane";
  const panes = Array.from({ length: count }, (_, i) => ({ sessionId: session(i), cwd: "", host: "fixture" }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => url.endsWith("/map-events")
    ? new Response(new ReadableStream({ start(controller) { init.signal!.addEventListener("abort", () => controller.close()); } }))
    : Response.json({ panes }));
  const messages = Array.from({ length: size }, (_, i): Message => ({
    id: `old${i}`, role: "bot", at: i, parentId: i ? `old${i - 1}` : null,
    ...(i % 20 ? { kind: "text", text: "ok" } : { kind: "note", text: `[pane ffffffff] [earlier] Finished check ${i}` }),
  }));
  let reads = 0;
  let notify: (change: StoreChange) => void;
  const store = {
    bot: () => ({ id: "bot", name: "Teacher", threadId: "thread" }),
    taskByThread: () => undefined,
    loaded: () => true,
    messagesFor: () => { reads++; return messages; },
    onChange: (listener: typeof notify) => { notify = listener; return () => {}; },
  } as unknown as Store;
  const feature = createWorkerMap(store, () => ({ url: "https://fixture.invalid", token: "fixture" }));
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(this: EventEmitter, data: string) { this.emit("snapshot", JSON.parse(data.slice(6))); },
  });
  const next = async (): Promise<MapSnapshot> => (await once(res, "snapshot"))[0];
  try {
    const first = next();
    await feature.handle({ method: "GET" } as IncomingMessage, res as unknown as ServerResponse, "bot", "live", new URL("https://fixture.invalid/live"));
    expect((await first).workers).toHaveLength(count);
    reads = 0;
    const message: Message = { id: "new", role: "bot", at: size, parentId: messages.at(-1)!.id, kind: "note", text: "[pane 00000000] [active] Latest work" };
    messages.push(message);
    const updated = next();
    const start = performance.now();
    const turn = new Promise<number>(resolve => setImmediate(() => resolve(Math.round(performance.now() - start))));
    notify!({ type: "message", threadId: "thread", message });
    expect((await updated).workers[0].reason).toBe("Latest work");
    return { reads, ms: await turn };
  } finally {
    res.emit("close");
  }
}

it("shares one loaded chat read across Code's helper labels when one note arrives", async () => {
  const short = await refresh(40, 500);
  const one = await refresh(1, 120_000);
  const twenty = await refresh(20, 120_000);
  const forty = await refresh(40, 120_000);
  expect(forty.reads, JSON.stringify({ short, one, twenty, forty })).toBeLessThanOrEqual(one.reads);
});
