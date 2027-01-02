import { afterEach, describe, expect, it, vi } from "vitest";

import { noteServerTime } from "../../shared/send-clock";
import type { LiveEventSourceLike, LiveEventsPlatform } from "./live-events";
import { onHoldReleased, reloadHeld } from "./reload-hold";
import { updaterActions, watchRemoteUpdater, type UpdaterState } from "./updater";

class FakeEventSource implements LiveEventSourceLike {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  close = vi.fn();

  message(frame: Record<string, unknown>, lastEventId = "") {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId });
  }
}

function platform() {
  const sources: FakeEventSource[] = [];
  const urls: string[] = [];
  const value: Partial<LiveEventsPlatform> = {
    createEventSource: (url) => {
      const source = new FakeEventSource();
      sources.push(source);
      urls.push(url);
      return source;
    },
    isOnline: () => true,
    isVisible: () => true,
    now: () => 0,
  };
  return { sources, urls, value };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
  noteServerTime();
  vi.unstubAllGlobals();
});

describe("remote updater fallback", () => {
  it("loads state on a fresh stream, then follows update.state frames", async () => {
    const seen: Array<UpdaterState | null> = [];
    const live = platform();
    const load = vi.fn(async () => ({ status: "available", version: "1.0.53", appVersion: "1.0.52" }) as UpdaterState);
    const stop = watchRemoteUpdater((s) => seen.push(s), load, live.value);
    live.sources[0].message({ kind: "hello", resumed: false, cursor: "a:1" });
    await flush();
    live.sources[0].message({ kind: "update.state", state: { status: "downloading", percent: 40 } }, "a:2");
    live.sources[0].message({ kind: "message", threadId: "t1" }, "a:3");
    expect(seen).toEqual([
      { status: "available", version: "1.0.53", appVersion: "1.0.52" },
      { status: "downloading", percent: 40 },
    ]);
    stop();
    expect(live.sources[0].close).toHaveBeenCalled();
  });

  it("hides the card when the desktop updater is unavailable", async () => {
    const seen: Array<UpdaterState | null> = [];
    const live = platform();
    const stop = watchRemoteUpdater((s) => seen.push(s), async () => ({ status: "unavailable" }), live.value);
    live.sources[0].message({ kind: "hello", resumed: false, cursor: "a:1" });
    await flush();
    expect(seen).toEqual([null]);
    stop();
  });

  it("keeps a pushed frame over a slower load", async () => {
    const seen: Array<UpdaterState | null> = [];
    const live = platform();
    let resolve: (s: UpdaterState) => void = () => {};
    const load = () => new Promise<UpdaterState>((done) => (resolve = done));
    const stop = watchRemoteUpdater((s) => seen.push(s), load, live.value);
    live.sources[0].message({ kind: "hello", resumed: false, cursor: "a:1" });
    live.sources[0].message({ kind: "update.state", state: { status: "installing" } }, "a:2");
    resolve({ status: "downloaded", version: "1.0.53" });
    await flush();
    expect(seen).toEqual([{ status: "installing" }]);
    stop();
  });

  it("retries the fresh stream when the snapshot load fails", async () => {
    vi.useFakeTimers();
    const seen: Array<UpdaterState | null> = [];
    const live = platform();
    const load = vi
      .fn<() => Promise<UpdaterState>>()
      .mockRejectedValueOnce(new Error("restarting"))
      .mockResolvedValueOnce({ status: "downloaded", version: "1.0.53" });
    const stop = watchRemoteUpdater((s) => seen.push(s), load, live.value);
    live.sources[0].message({ kind: "hello", resumed: false, cursor: "a:1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([]);
    expect(live.sources[0].close).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(live.urls[1]).not.toContain("since=");
    live.sources[1].message({ kind: "hello", resumed: false, cursor: "a:1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([{ status: "downloaded", version: "1.0.53" }]);
    stop();
  });

  it("keeps a newer load over a stale one from a dropped stream", async () => {
    vi.useFakeTimers();
    const seen: Array<UpdaterState | null> = [];
    const live = platform();
    const resolvers: Array<(s: UpdaterState) => void> = [];
    const load = () => new Promise<UpdaterState>((done) => resolvers.push(done));
    const stop = watchRemoteUpdater((s) => seen.push(s), load, live.value);
    live.sources[0].message({ kind: "hello", resumed: false, cursor: "a:1" });
    live.sources[0].onerror?.();
    await vi.advanceTimersByTimeAsync(60_000);
    live.sources[1].message({ kind: "hello", resumed: false, cursor: "b:1" });
    resolvers[1]({ status: "downloaded", version: "1.0.53" });
    await vi.advanceTimersByTimeAsync(0);
    resolvers[0]({ status: "available", version: "1.0.53" });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([{ status: "downloaded", version: "1.0.53" }]);
    stop();
  });

  it("routes actions to the server when the preload bridge is absent", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: "installing" })));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { ogb: undefined });
    await updaterActions().install();
    expect(fetchMock).toHaveBeenCalledWith("/api/update/install", expect.objectContaining({ method: "POST" }));
  });

  /** `/api/update/now` answers from question number `from` on, `/api/health` only when `awake`. */
  function farPc(from: number, awake: boolean) {
    vi.useFakeTimers();
    vi.stubGlobal("window", { ogb: undefined });
    const seen = { questions: 0, cut: 0, presses: [] as number[] };
    vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
      if (path === "/api/update/install") {
        seen.presses.push(JSON.parse(String(init.body)).before);
        return Promise.resolve(Response.json({ status: "downloaded" }));
      }
      if (path === "/api/health" && awake) return Promise.resolve(Response.json({ ok: true }));
      if (path === "/api/update/now" && (seen.questions += 1) >= from) return Promise.resolve(Response.json({ now: 5_000_000 }));
      return new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => { if (path === "/api/update/now") seen.cut += 1; reject(init.signal!.reason); });
      });
    });
    return seen;
  }

  it("drops a dead connection once that PC answers over another one, and sends the press once by that PC's clock", async () => {
    const seen = farPc(3, true);
    const press = updaterActions().install();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(seen.presses).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await press;
    expect(seen.cut).toBe(2);
    expect(seen.presses).toEqual([5_000_000 + 23_000]);
  });

  it("sends the press after waking and waiting 3 seconds for a PC that answers nowhere, and keeps its connection", async () => {
    const seen = farPc(Infinity, false);
    const pc = Date.now() - 60_000;
    noteServerTime(pc);
    vi.setSystemTime(Date.now() + 600_000);
    const end = pc + 600_000 + 25_000;
    const press = updaterActions().install();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(seen.presses).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await press;
    expect(seen).toMatchObject({ questions: 1, cut: 0, presses: [end] });
  });

  it("asks for that PC's clock again when the first connection is refused", async () => {
    vi.stubGlobal("window", { ogb: undefined });
    let questions = 0;
    const presses: number[] = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path !== "/api/update/now") return presses.push(JSON.parse(String(init!.body)).before), Response.json({ status: "downloaded" });
      if ((questions += 1) === 1) throw new TypeError("Failed to fetch");
      return Response.json({ now: 5_000_000 });
    });
    await updaterActions().install();
    expect(questions).toBe(2);
    expect(presses[0]! - 5_025_000).toBeLessThanOrEqual(0);
    expect(presses[0]!).toBeGreaterThan(5_015_000);
  });

  it("waits before retrying a refused clock connection and leaves no sixth question open", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { ogb: undefined });
    const started = Date.now();
    const presses: number[] = [];
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      const elapsed = Date.now() - started;
      if (path === "/api/update/now") {
        if (init?.signal) signals.push(init.signal);
        if (elapsed < 50) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve(Response.json({ now: 5_000_000 }));
      }
      if (elapsed < 50) return Promise.reject(new TypeError("Failed to fetch"));
      presses.push(JSON.parse(String(init!.body)).before);
      return Promise.resolve(Response.json({ status: "installing" }));
    });
    const brief = updaterActions().install();
    await vi.advanceTimersByTimeAsync(1_000);
    await brief;
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(presses).toEqual([5_000_000 + 24_000]);

    const refused: AbortSignal[] = [];
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (path === "/api/update/now") {
        if (init?.signal) refused.push(init.signal);
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return Promise.resolve(Response.json({ status: "installing" }));
    });
    const allRefused = updaterActions().install();
    await vi.advanceTimersByTimeAsync(8_000);
    await allRefused;
    expect(refused).toHaveLength(5);
    expect(refused.every((signal) => signal.aborted)).toBe(true);
  });

  it("sends the press at once to an older Wink that does not tell its clock", async () => {
    vi.stubGlobal("window", { ogb: undefined });
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (path: string) => {
      asked.push(path);
      return path === "/api/update/now" ? Response.json({ error: "not found" }, { status: 404 }) : Response.json({ status: "downloaded" });
    });
    await updaterActions().install();
    expect(asked).toEqual(["/api/update/now", "/api/update/install"]);
  });

  it("holds the update reload from the press until the action settles", async () => {
    vi.stubGlobal("window", { ogb: undefined });
    let resolveClock!: (res: Response) => void;
    let resolveAck!: (res: Response) => void;
    const clock = new Promise<Response>((resolve) => { resolveClock = resolve; });
    const ack = new Promise<Response>((resolve) => { resolveAck = resolve; });
    const events: string[] = [];
    const stop = onHoldReleased(() => events.push("released"));
    vi.stubGlobal("fetch", (path: string) => {
      if (path === "/api/update/now") return clock;
      events.push("post");
      return ack;
    });
    try {
      const press = updaterActions().install();
      expect(reloadHeld()).toBe(true);
      resolveClock(Response.json({ now: 5_000_000 }));
      await vi.waitFor(() => expect(events).toEqual(["post"]));
      expect(reloadHeld()).toBe(true);
      resolveAck(Response.json({ status: "installing" }));
      await press;
      expect(reloadHeld()).toBe(false);
      expect(events).toEqual(["post", "released"]);
    } finally {
      stop();
    }
  });

  it("keeps the preload bridge on desktop", () => {
    const bridge = { check: vi.fn(), download: vi.fn(), install: vi.fn(), onState: vi.fn() };
    vi.stubGlobal("window", { ogb: { updater: bridge } });
    expect(updaterActions()).toBe(bridge);
  });
});
