// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider } from "@/lib/i18n";
import { holdReloadOpen, onHoldReleased, reloadHeld } from "@/lib/reload-hold";
import { watchUiBuild } from "@/lib/stale-build";
import type { UpdaterState } from "@/lib/updater";

import { UpdatesRow } from "./SettingsModal";

applyLocale("en");

const devices = [{ deviceId: "shop", name: "Shop PC", host: "shop.wink.test", current: true, offline: false }];
const ready: UpdaterState = { status: "downloaded", version: "1.0.363", appVersion: "1.0.362" };

interface Frame { kind: string; resumed?: boolean; cursor?: string; state?: UpdaterState }

class Live {
  static all: Live[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  closed = false;
  constructor() {
    Live.all.push(this);
    queueMicrotask(() => {
      this.onopen?.();
      this.say({ kind: "hello", resumed: false, cursor: "s:1" });
    });
  }
  say(frame: Frame, lastEventId = "") {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId });
  }
  close() {
    this.closed = true;
  }
}
const everyStream = (does: (live: Live) => void) => Live.all.filter((live) => !live.closed).forEach(does);

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let state: UpdaterState;
let presses: number;
let answer: (init?: RequestInit) => Promise<Response>;

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const button = () => host.querySelector("button")!;
const words = () => host.textContent!.replace(button().textContent!, "");
const look = () => `${words()} [${button().textContent}] ${button().disabled ? "off" : "on"} ${button().getAttribute("aria-busy") ?? ""}${button().children.length}`;
const press = () => act(async () => button().click());
/** Pings keep the stream alive as a working line does. */
async function passOnAGoodLine(ms: number) {
  for (let gone = 0; gone < ms; gone += 10_000) {
    await pass(10_000);
    await act(async () => everyStream((live) => live.say({ kind: "ping" })));
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  Live.all = [];
  state = ready;
  presses = 0;
  vi.stubGlobal("EventSource", Live);
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/update/state") return Response.json(state);
    if (path.startsWith("/api/devices")) return Response.json({ devices });
    if (path !== "/api/update/install") return Response.json({});
    presses += 1;
    return answer(init);
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdatesRow))));
  await pass(1);
  expect(button().textContent).toBe("Restart Wink on Shop PC");
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  for (const stop of [...pending]) stop();
  await Promise.resolve();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pending = new Set<() => void>();
/** Honours an abort, as a real request does. */
const never = (init?: RequestInit) => new Promise<Response>((_, reject) => {
  const stop = () => { pending.delete(stop); reject(init?.signal?.reason ?? new TypeError("Failed to fetch")); };
  pending.add(stop);
  init?.signal?.addEventListener("abort", stop);
});

describe("a press on Restart Wink on another PC", () => {
  it("shows within 0.1 s that it counted, before that PC answers", async () => {
    answer = never;
    const before = look();
    await press();
    await pass(100);
    expect(look()).not.toBe(before);
  });

  it.each([
    ["the line is gone", async () => { throw new TypeError("Failed to fetch"); }],
    ["Wink's desktop part does not answer", async () => Response.json({ error: "update bridge unreachable" }, { status: 502 })],
    ["nothing there can update", async () => Response.json({ status: "unavailable" })],
    ["it is never answered", never],
  ])("says in words that it did not get through when %s, and can be pressed again", async (_, how) => {
    answer = how;
    const before = words();
    await press();
    await passOnAGoodLine(180_000);
    expect(words()).not.toBe(before);
    expect(words()).not.toMatch(/restarting/i);
    expect(button().disabled).toBe(false);
    const sent = presses;
    await press();
    await pass(100);
    expect(presses).toBeGreaterThan(sent);
  });

  it.each(["before", "after"])("delivers one press when Settings closes %s the clock reply on a stale page", async (order) => {
    vi.useRealTimers();
    let resolveClock!: (res: Response) => void;
    let resolveAck!: (res: Response) => void;
    const clock = new Promise<Response>((resolve) => { resolveClock = resolve; });
    const ack = new Promise<Response>((resolve) => { resolveAck = resolve; });
    const log: string[] = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path === "/api/update/state") return Response.json(state);
      if (path === "/api/update/now") return clock;
      if (path.startsWith("/api/devices")) return Response.json({ devices });
      if (path === "/api/update/install" && init?.method === "POST") {
        log.push("post");
        return ack;
      }
      return Response.json({});
    });
    const close = holdReloadOpen();
    const page = watchUiBuild({
      ownHtml: () => '<script src="/assets/index-old.js"></script>',
      fetchHtml: async () => '<script src="/assets/index-new.js"></script>',
      held: reloadHeld, onSettle: onHoldReleased, visible: () => true, typing: () => false,
      reload: () => { log.push("reload"); return true; },
    });
    try {
      expect(await page.check()).toBe("stale");
      await press();
      const time = () => act(async () => resolveClock(Response.json({ now: Date.now() })));
      if (order === "after") await time();
      await act(async () => { root.render(null); close(); });
      if (order === "before") await time();
      await vi.waitFor(() => expect(log).toEqual(["post"]));
      resolveAck(Response.json({ status: "installing", appVersion: "1.0.362" }));
      await vi.waitFor(() => expect(log).toEqual(["post", "reload"]));
    } finally {
      resolveClock(Response.json({ now: Date.now() }));
      resolveAck(Response.json({ status: "installing", appVersion: "1.0.362" }));
      page.stop();
      close();
    }
  });

  it("leaves nothing behind once that PC is back", async () => {
    answer = async () => Response.json({ status: "installing", appVersion: "1.0.362" });
    await press();
    await act(async () => everyStream((live) => live.say({ kind: "update.state", state: { status: "installing", appVersion: "1.0.362" } }, "s:2")));
    expect(words()).toMatch(/restarting/i);
    state = { status: "idle", checked: true, appVersion: "1.0.363" };
    await act(async () => everyStream((live) => live.onerror?.()));
    await pass(30_000);
    expect(words()).toMatch(/^Updatesv1\.0\.363 · /);
    expect(words()).not.toMatch(/restarting|couldn't/i);
    expect(button().disabled).toBe(false);
  });
});
