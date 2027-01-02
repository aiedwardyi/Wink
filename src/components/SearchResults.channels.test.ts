import "./ProfileFields.test-dom";
import type { ServerResponse } from "node:http";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { DATA_DIR } from "../../server/config";
import { Store as ServerStore } from "../../server/store";
import { deferred } from "../../server/testing/fragile";
import { createThreadRoutes } from "../../server/thread-routes";
import { I18nProvider } from "@/lib/i18n";
import { listedGroups } from "@/lib/sidebar-order";
import { writeSnapshotCache } from "@/state/snapshot-cache";
import { StoreProvider, useStore, type Group } from "@/state/store";
import { SearchResults } from "./SearchResults";

const orders = ["list first", "search first", "pending", "already listed", "unchanged", "message", "group frame", "pending message"];
it.each(orders)("finds the older line in a newly visible channel after %s", async order => {
  const query = order === "pending message" ? "서울" : "jeju";
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("sessionStorage", window.sessionStorage);
  const store = new ServerStore(() => ({ instanceId: "fake", model: "test" }));
  const members = ["Ada", "Bea"].map(name => store.createBot({ name }, { seedMessages: false }).id);
  const dm = store.createGroup("Tea", members, true);
  const group = store.createGroup("Notes", members, false);
  const threadId = dm.threadId;
  const target = store.appendMessage(threadId, { role: "bot", kind: "text", text: query + " orchard" });
  const stable = store.appendMessage(group.threadId, { role: "user", kind: "text", text: query + " travel" });
  const frame = (g: typeof dm) => ({ ...g, messages: [...store.messagesFor(g.threadId)] } as unknown as Group);
  const groups = () => [frame(group), frame(dm)];
  const join = () => store.appendMessage(threadId, { role: "user", kind: "text", text: "Thanks" });
  if (order === "already listed") join();
  writeSnapshotCache({ bots: [], groups: groups(), selectedId: "" });
  const late = order === "message" || order === "group frame" || order === "pending message";
  if (!late && order !== "already listed" && order !== "unchanged") join();
  store.flushSaves();
  const route = createThreadRoutes({ store, dataDir: DATA_DIR, clientMessage: (row: unknown) => row } as unknown as Parameters<typeof createThreadRoutes>[0]);
  const list = deferred<Response>();
  const gate = deferred<void>();
  const pending = order.startsWith("pending");
  if (!pending) gate.resolve();
  const requests: string[] = [];
  const work: Promise<Response>[] = [];
  const search = async (path: string) => {
    let body = "";
    const res = { writeHead() {}, end(text: string) { body = text; } } as unknown as ServerResponse;
    await route.search(res, new URL(path, "http://example.test"));
    return JSON.parse(body);
  };
  let ui!: ReturnType<typeof useStore>;
  function Screen({ query }: { query: string }) {
    ui = useStore();
    return createElement(SearchResults, { query, onLanded() {} });
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  class Source {
    static last: Source;
    onmessage?: (frame: { data: string; lastEventId: string }) => void;
    constructor() { Source.last = this; }
    close() {}
  }
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.startsWith("/api/bots?")) return list.promise;
    if (path.startsWith("/api/search?")) {
      requests.push(path);
      const result = search(path).then(async body => { await gate.promise; return Response.json(body); });
      work.push(result);
      return result;
    }
    return new Promise<Response>(() => {});
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  const draw = (q: string) => act(async () => root.render(createElement(I18nProvider, null,
    createElement(StoreProvider, null, createElement(Screen, { query: q })))));
  const hit = (thread: string, id: string) => host.querySelector('[data-list-press="' + thread + ':' + id + '"]');
  const settle = async () => {
    for (let i = 0; i < work.length; i++) await act(async () => { expect((await work[i]!).ok).toBe(true); });
  };
  try {
    await draw("");
    expect(listedGroups(ui.state.groups).some(g => g.id === dm.id)).toBe(order === "already listed");
    const hydrate = () => act(async () => list.resolve(Response.json({ bots: [], groups: groups(), computerControl: {} })));
    if (late || order === "list first") await hydrate();
    await draw(query);
    expect(requests.length).toBe(1);
    if (!pending) await settle();
    const seen = hit(group.threadId, stable.id);
    if (!pending) expect(Boolean(seen)).toBe(true);
    if (late) {
      expect(listedGroups(ui.state.groups).some(g => g.id === dm.id)).toBe(false);
      const message = join();
      store.flushSaves();
      const update = order === "group frame" ? { kind: "group", group: frame(dm) } : { kind: "message", threadId, message };
      await act(async () => Source.last.onmessage!({ data: JSON.stringify({ ...update, seq: 1 }), lastEventId: "stream00:1" }));
    } else if (order !== "list first") await hydrate();
    expect(listedGroups(ui.state.groups).some(g => g.id === dm.id)).toBe(order !== "unchanged");
    if (seen) expect(hit(group.threadId, stable.id) === seen).toBe(true);
    gate.resolve();
    await settle();
    expect(Boolean(hit(group.threadId, stable.id))).toBe(true);
    if (seen) expect(hit(group.threadId, stable.id) === seen).toBe(true);
    if (["already listed", "unchanged", "list first"].includes(order)) expect(requests.length).toBe(1);
    if (order !== "unchanged") {
      const check = await search("/api/search?q=" + encodeURIComponent(query) + "&limit=40&channels=" + dm.id);
      expect(check.hits.some((h: { messageId: string }) => h.messageId === target.id)).toBe(true);
    }
    const found = Boolean(hit(threadId, target.id));
    const calls = requests.length;
    if (late) {
      await draw("");
      await draw(query);
      await settle();
      expect(Boolean(hit(threadId, target.id))).toBe(true);
    }
    expect(found, "searches before retyping " + calls).toBe(order !== "unchanged");
  } finally {
    gate.resolve();
    await act(async () => root.unmount());
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  }
}, 20_000);
