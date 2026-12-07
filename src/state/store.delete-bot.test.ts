// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Bot, type ModelSelection } from "./store";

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

async function mount(deleted: () => Response) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const bot = botOf(false);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (String(url) === "/api/bots/b1" && init?.method === "DELETE") return deleted();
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
