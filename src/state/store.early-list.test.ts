// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SNAPSHOT_CACHE_KEY } from "./snapshot-cache";
import { StoreProvider, useStore, type Bot, type Message } from "./store";

class FakeEventSource {
  static all: FakeEventSource[] = [];
  static get last() { return FakeEventSource.all.at(-1)!; }
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) { FakeEventSource.all.push(this); }
}

const message = (id: string): Message => ({ id, at: Number(id.slice(1)), role: "user", kind: "text", text: id });
const bot = (messages = [message("m1")]): Bot => ({ id: "b1", threadId: "tb1", name: "Scout", color: "blue", unread: false, messages }) as Bot;
let store: ReturnType<typeof useStore>;
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let lists: Array<(response: Response) => void>;

async function mount() {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  window.location.href = "https://phone.example/";
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [bot()], groups: [], selectedId: "b1" }));
  FakeEventSource.all = [];
  lists = [];
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => url.startsWith("/api/bots?")
    ? new Promise<Response>((resolve, reject) => {
      lists.push(resolve);
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    })
    : Promise.resolve(Response.json({ instances: [], routines: [], runs: [] }))));
  function Probe() { store = useStore(); return null; }
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
}

const rows = () => store.state.bots.find(({ id }) => id === "b1")!.messages.map(({ id }) => id);
const answer = (index: number, cursor: string, messages: Message[]) => act(async () => lists[index]!(Response.json({ bots: [bot(messages)], groups: [], cursor })));
const wait = (ms: number) => act(async () => void await vi.advanceTimersByTimeAsync(ms));

afterEach(async () => {
  await act(async () => root?.unmount()); host?.remove();
  localStorage.clear(); sessionStorage.clear();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("phone opens on the newest messages", () => {
  it("shows the newest messages within two seconds once they are on the phone, also while the live line is still opening", async () => {
    await mount();
    await answer(0, "s:1", [message("m1"), message("m2")]);
    await wait(2_000);
    expect(rows()).toEqual(["m1", "m2"]);
  });

  it("shows them too while the live line keeps failing", async () => {
    await mount();
    await answer(0, "s:1", [message("m1"), message("m2")]);
    for (let tries = 0; tries < 2; tries++) {
      await act(async () => FakeEventSource.last.onerror!());
      await wait(1_000);
    }
    expect(rows()).toEqual(["m1", "m2"]);
  });
});
