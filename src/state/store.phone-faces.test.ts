// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as keep from "@/lib/avatar-keep";
import { StoreProvider, useStore, type Bot } from "./store";

vi.mock("@/lib/avatar-keep", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  // every export but the retry round and the sign-out drop is face bookkeeping
  return Object.fromEntries(Object.entries(real).map(([name, value]) =>
    // SAFETY: only functions are wrapped, and vi.fn calls them through unchanged
    [name, typeof value === "function" && !/round|retry|drop/i.test(name) ? vi.fn(value as (...args: unknown[]) => unknown) : value]));
});

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() { FakeEventSource.last = this; }
}

const PHOTO = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp";
const SWITCHED = "/api/attachments/223e4567-e89b-12d3-a456-426614174000.webp";
// SAFETY: the store reads only these fields from a hydrated bot here
const bot = (id: string, face: Partial<Bot>): Bot => ({ id, threadId: `t${id}`, name: id, color: "blue", unread: false, messages: [], ...face }) as Bot;
// Only the first row is ever on screen: the others sit in a collapsed section.
const roster = [
  bot("photo", { avatarUrl: PHOTO, avatarCrop: "circle" }),
  bot("switched", { avatarUrl: SWITCHED, avatarCrop: "mascot", mascotStyle: "icon-31" }),
  bot("stock", {}),
];
let store: ReturnType<typeof useStore>;
let root: ReturnType<typeof createRoot>;
let postMessage: ReturnType<typeof vi.fn>;

async function open() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  postMessage = vi.fn();
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { controller: { postMessage } } });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.startsWith("/api/bots?")
    ? Response.json({ bots: roster, groups: [], cursor: "s:1" })    : Response.json({ instances: [], routines: [], runs: [] })));
  function Probe() { store = useStore(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await act(async () => FakeEventSource.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "" }));
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  delete window.ogb;
  localStorage.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const named = () => postMessage.mock.calls.filter(([message]) => message.type === "wink-faces").at(-1)?.[0].paths;

describe("bot faces a phone keeps", () => {
  it("names every bot's current face after the hydrate, shown on screen or not", async () => {
    await open();
    await vi.waitFor(() => expect(named()).toEqual([PHOTO, "/avatars/icon-31-wink.png", "/avatars/icon-35-wink-lavender.png"]));
  });

  it("names a bot switched to a stock icon by that icon, not the photo it used before", async () => {
    await open();
    await vi.waitFor(() => expect(named()).toContain("/avatars/icon-31-wink.png"));
    expect(named()).not.toContain(SWITCHED);
  });

  it("keeps no face bookkeeping in the desktop app", async () => {
    Object.defineProperty(window, "ogb", { configurable: true, value: {} });
    await open();
    const bookkeeping = Object.values(keep).filter((value) => vi.isMockFunction(value));
    expect(bookkeeping.length).toBeGreaterThan(0);
    for (const fn of bookkeeping) expect(fn).not.toHaveBeenCalled();
  });
});
