// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Bot, type ModelSelection } from "./store";
import { readSnapshotCache } from "./snapshot-cache";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
}

const running: ModelSelection = { instanceId: "claude", model: "claude-opus-5-5", mode: "pinned" };
const botOf = (busy: boolean, pending: ModelSelection | null = null): Bot => ({
  id: "b1",
  threadId: "t-b1",
  name: "b1",
  title: "",
  description: "",
  color: "green",
  notifications: false,
  unread: false,
  busy,
  messages: [],
  modelSelection: running,
  pendingModelSelection: pending,
});

let store: ReturnType<typeof useStore>;
let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(deleted: () => Response | Promise<Response>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const bot = botOf(false);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [{ id: "g1", threadId: "tg", messages: [], name: "group" }], computerControl: {} });
    if (["/api/bots/b1", "/api/groups/g1"].includes(String(url)) && init?.method === "DELETE") return deleted();
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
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
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.bots).toHaveLength(1));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

describe("deleting a bot", () => {
  it("keeps the second fallback when another window deletes the first", async () => {
    let finish!: (response: Response) => void;
    await mount(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => {
      for (const id of ["b2", "b3", "b4"]) store.dispatch({ type: "botAdded", bot: { ...botOf(false), id, threadId: "t-" + id }, activate: false });
      store.dispatch({ type: "reorderBots", botIds: ["b1", "b4", "b3", "b2"] });
      store.dispatch({ type: "select", id: "b1" });
    });
    await act(async () => store.dispatch({ type: "deleteBot", botId: "b1" }));
    expect(store.state.selectedId).toBe("b4");
    await act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "bot.deleted", botId: "b4" }), lastEventId: "" }));
    expect(store.state.selectedId).toBe("b3");
    await act(async () => store.dispatch({ type: "reorderBots", botIds: ["b2", "b3", "b1"] }));
    await act(async () => finish(Response.json({ error: "refused" }, { status: 403 })));
    expect(store.state.selectedId).toBe("b3");
  });

  it.each(["bot", "group"])("keeps the next chat through a reorder and refused %s deletion", async (kind) => {
    let finish!: (response: Response) => void;
    await mount(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => {
      for (const id of ["b2", "b3"]) store.dispatch({ type: "botAdded", bot: { ...botOf(false), id, threadId: "t-" + id }, activate: false });
      store.dispatch({ type: "select", id: kind === "bot" ? "b1" : "g1" });
    });
    await act(async () => store.dispatch(kind === "bot" ? { type: "deleteBot", botId: "b1" } : { type: "deleteGroup", groupId: "g1" }));
    const next = store.state.selectedId;
    expect(next).toBe("b3");
    await act(async () => store.dispatch({ type: "reorderBots", botIds: ["b2", "b3", "b1"] }));
    expect(store.state.selectedId).toBe(next);
    await act(async () => finish(Response.json({ error: "refused" }, { status: 403 })));
    expect(store.state.selectedId).toBe(next);
  });

  it.each(["bots", "groups"] as const)("hides %s during the request and restores on link failure", async (list) => {
    let fail!: (error: Error) => void;
    await mount(() => new Promise((_, reject) => { fail = reject; }));
    await act(async () => store.dispatch(list === "bots" ? { type: "deleteBot", botId: "b1" } : { type: "deleteGroup", groupId: "g1" }));
    expect(store.state[list]).toEqual([]);
    await act(async () => fail(new TypeError("offline")));
    expect(store.state[list]).toHaveLength(1);
    expect(store.state.error).toBeTruthy();
  });

  it("does not resurrect a bot deleted on the other PC when the reply gets lost", async () => {
    let fail!: (error: Error) => void;
    await mount(() => new Promise((_, reject) => { fail = reject; }));
    await act(async () => store.dispatch({ type: "deleteBot", botId: "b1" }));
    await act(async () => {
      FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "bot.deleted", botId: "b1" }), lastEventId: "" });
      fail(new TypeError("offline"));
    });
    expect(store.state.bots).toEqual([]);
  });

  it("keeps a confirmed group deletion through pagehide without a live event", async () => {
    await mount(() => Response.json({ ok: true }));
    await act(async () => store.dispatch({ type: "deleteGroup", groupId: "g1" }));
    window.dispatchEvent(new Event("pagehide"));
    expect(store.state.groups).toEqual([]);
    expect(readSnapshotCache()?.groups).toEqual([]);
  });

  it("keeps the bot and offers no Undo when the PC refuses", async () => {
    await mount(() => Response.json({ error: "delete its Local VM first" }, { status: 409 }));
    const onDeleted = vi.fn();
    await act(async () => store.dispatch({ type: "deleteBot", botId: "b1", onDeleted }));
    await settle();
    expect(store.state.bots.map((bot) => bot.id)).toEqual(["b1"]);
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("drops the bot and offers Undo once the PC deletes it", async () => {
    await mount(() => Response.json({ ok: true }));
    const onDeleted = vi.fn();
    await act(async () => store.dispatch({ type: "deleteBot", botId: "b1", onDeleted }));
    await settle();
    expect(store.state.bots).toEqual([]);
    expect(onDeleted).toHaveBeenCalledOnce();
  });
});
