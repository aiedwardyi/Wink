// @vitest-environment happy-dom
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadAnalyticsChoice, loadAnalyticsConsent, saveAnalyticsConsent } from "../../server/analytics-consent.ts";
import { createUsageStats } from "../../server/usage-stats.ts";

const disk = vi.hoisted(() => ({ full: false }));
vi.mock("../../server/atomic.ts", async (load) => {
  const real = await load<typeof import("../../server/atomic.ts")>();
  return { ...real, writeFileAtomic: (...args: Parameters<typeof real.writeFileAtomic>) => {
    if (disk.full) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    real.writeFileAtomic(...args);
  } };
});

const settle = () => new Promise<void>((done) => setImmediate(done));
async function until<T>(found: () => T | null | undefined) {
  for (let tries = 0; tries < 150 && !found(); tries++) await act(() => new Promise<void>((done) => setTimeout(done, 20)));
  return found();
}
const ENGINE = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", authenticated: true }, models: { default: "", options: [] }, install: { login: { args: ["auth", "login"] } },
};
const later = () => {
  let release!: (r: Response) => void;
  const response = new Promise<Response>((done) => { release = done; });
  return { response, release };
};
let cleanup: (() => Promise<void>) | undefined;

beforeEach(() => {
  vi.resetModules();
  disk.full = false;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
});

afterEach(async () => {
  try { await cleanup?.(); } finally {
    cleanup = undefined;
    vi.unstubAllGlobals();
  }
});

async function fixture(
  initial: boolean | (() => boolean),
  startupRead = (current: () => Response, _request: number): Response | Promise<Response> => current(),
) {
  const dir = mkdtempSync(join(tmpdir(), "phone-report-"));
  if (typeof initial === "boolean") saveAnalyticsConsent(dir, initial, 1);
  const crashReports = typeof initial === "function" ? initial : undefined;
  const outbound = vi.fn(async () => { throw new Error("Unexpected fixture upload"); });
  const makePc = () => createUsageStats({
    dataDir: dir, url: "https://example.invalid/stats", app: "test",
    fetch: outbound, crashReports, busy: () => true, turn: () => null,
    state: () => ({ engines: [], keys: [],
      counts: { bots: 0, rooms: 0, joinedRooms: 0, archived: 0, routines: 0, skills: 0, mcp: 0, phones: 1, pcs: 1 },
      on: { tailscale: false, relay: false, push: false, sync: false, syncChats: false, team: false, chief: false },
    }),
  });
  let pc = makePc();
  pc.start();
  // The /api/analytics routes in server/index.ts.
  const state = () => ({ enabled: loadAnalyticsConsent(dir, crashReports?.() === true), chosen: loadAnalyticsChoice(dir).enabled !== null, capture: pc.capturing(), period: pc.period() });
  const reports: boolean[] = [];
  const save = (enabled: boolean, ifUnchosen = false) => {
    if (ifUnchosen && loadAnalyticsChoice(dir).enabled !== null) return Response.json(state());
    try { pc.setEnabled(enabled); } catch { return Response.json({ error: "save failed" }, { status: 500 }); }
    reports.push(enabled);
    return Response.json(state());
  };
  const restart = async () => {
    pc.stop();
    pc = makePc();
    pc.start();
  };
  const reads: Array<() => Response | Promise<Response>> = [];
  const writes: Array<(enabled: boolean, ifUnchosen?: boolean) => Response | Promise<Response>> = [];
  const calls: string[] = [];
  let statsReads = 0;
  const posts: { period: number; status: number; events: unknown[] }[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/analytics" && init?.method === "PUT") {
      const { enabled: value, ifUnchosen } = JSON.parse(String(init.body));
      calls.push("PUT " + value);
      return (writes.shift() ?? save)(value, ifUnchosen);
    }
    if (path === "/api/analytics") {
      if (!init) { calls.push("stats GET"); return startupRead(() => Response.json(state()), ++statsReads); }
      calls.push("row GET");
      return (reads.shift() ?? (() => Response.json(state())))();
    }
    if (path === "/api/stats" && init?.method === "POST") {
      const batch = JSON.parse(String(init.body));
      const status = pc.ingest(batch) ? 200 : 409;
      posts.push({ period: batch.period, status, events: batch.events });
      return Response.json({}, { status });
    }
    throw new Error("Unexpected fixture request " + path);
  });
  const [{ AnalyticsRow }, { I18nProvider }, phone] = await Promise.all([
    import("@/components/AnalyticsRow"), import("@/lib/i18n"), import("@/lib/usage-stats"),
  ]);
  let flush!: () => void;
  let visible!: () => void;
  let emitStall!: () => void;
  vi.stubGlobal("PerformanceObserver", class {
    constructor(deliver: (list: { getEntries: () => { duration: number }[] }) => void) {
      emitStall = () => deliver({ getEntries: () => [{ duration: 1200 }] });
    }
    observe() {}
  });
  phone.startUsageStats(() => ({}), () => true, {
    document: { visibilityState: "visible", addEventListener(name: string, run: () => void) { if (name === "visibilitychange") visible = run; } }, addEventListener() {},
    requestIdleCallback(run: () => void) { run(); return 1; },
    setInterval(run: () => void) { flush = run; return 1; },
  } as unknown as Window);
  await settle();

  const container = document.createElement("div");
  let root: Root | undefined;
  const open = async () => {
    root = createRoot(container);
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(AnalyticsRow))));
  };
  const close = async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
  };
  const setup = document.createElement("div");
  let setupRoot: Root | undefined;
  const setupButton = (text: string) => Array.from(setup.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(node => node.textContent === text && !node.disabled);
  // Setup in the app, which sends its own first-run steps; the PC has a signed-in engine.
  const startFirstRun = async () => {
    const serve = globalThis.fetch;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path === "/api/analytics" || path === "/api/stats") return serve(path, init);
      if (String(path).startsWith("/api/instances")) return Response.json({ instances: [ENGINE] });
      if (path === "/api/bots?messages=0") return Response.json({ bots: [] });
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
    const { default: App } = await import("@/App");
    document.body.appendChild(setup);
    setupRoot = createRoot(setup);
    await act(async () => setupRoot!.render(createElement(App)));
    expect(await until(() => setupButton("Continue"))).toBeTruthy();
  };
  const completeFirstRun = async () => {
    if (!setupRoot) await startFirstRun();
    try {
      await act(async () => setupButton("Continue")!.click());
      const button = await until(() => setupButton("Open Wink"));
      expect(button).toBeTruthy();
      await act(async () => button!.click());
      expect(setup.querySelector('[aria-labelledby="onboarding-title"]')).toBeNull();
      await act(settle);
    } finally {
      await act(async () => setupRoot!.unmount());
      setupRoot = undefined;
      setup.remove();
    }
  };
  const reopen = async () => { await close(); await open(); };
  const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]');
  const retry = () => container.querySelector<HTMLButtonElement>('[role="alert"] button');
  const checked = () => toggle()?.getAttribute("aria-checked");
  const click = async (button: HTMLButtonElement | null) => {
    expect(button).toBeTruthy();
    await act(async () => button!.click());
  };
  const queuedStalls = async () => {
    await pc.flush();
    const file = join(dir, "stats-queue.ndjson");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(e => e.e === "stall");
  };
  const alert = () => container.querySelector('[role="alert"]');
  cleanup = async () => {
    await close();
    if (setupRoot) await act(async () => setupRoot!.unmount());
    setup.remove();
    disk.full = false;
    pc.setEnabled(false);
    rmSync(dir, { recursive: true, force: true });
    expect(outbound).toHaveBeenCalledTimes(0);
  };
  return { state, save, reports, restart, alert, visible: () => act(async () => { visible(); await settle(); }), reads, writes, calls, posts, phone, startFirstRun, completeFirstRun, open, reopen, toggle, retry, checked, click, emitStall,
    tick: async () => { flush(); await settle(); }, queuedStalls };
}

it.each([false, true])("refuses an Off-period phone stall after re-enabling (PC restarts: %s)", async (restarts) => {
  const f = await fixture(true);
  const oldPeriod = f.state().period;
  f.save(false);
  const firstOff = f.state();
  f.save(false);
  const whenRecorded = f.state();
  f.emitStall();
  f.save(true);
  if (restarts) await f.restart();
  await f.tick();
  const queued = await f.queuedStalls();
  expect(firstOff.period).not.toBe(oldPeriod);
  expect(whenRecorded.period).not.toBe(firstOff.period);
  expect(whenRecorded.capture).toBe(false);
  expect(queued).toEqual([]);
});

it("ignores an old opt-in reply after another screen opts out during reopen", async () => {
  const f = await fixture(false);
  await f.open();
  const write = later();
  let old!: Response;
  f.writes.push(value => { old = f.save(value); return write.response; });
  await f.click(f.toggle());
  const read = later();
  f.reads.push(() => read.response);
  await f.reopen();
  expect(f.toggle()).toBeNull();
  f.save(false);

  await act(async () => write.release(old));
  expect(f.toggle()).toBeNull();
  expect(f.calls).toEqual(["stats GET", "row GET", "PUT true", "row GET"]);
  f.emitStall();
  await f.tick();
  await act(async () => read.release(Response.json(f.state())));
  f.emitStall();
  await f.tick();
  const queued = await f.queuedStalls();
  expect(f.checked()).toBe("false");
  expect(queued).toEqual([]);
});

it("lets Settings recover while an applied save never answers", async () => {
  const f = await fixture(true);
  await f.open();
  f.writes.push(value => { f.save(value); return new Promise<Response>(() => {}); });
  await f.click(f.toggle());
  await f.reopen();
  expect(f.state().enabled).toBe(false);
  expect(f.calls).toEqual(["stats GET", "row GET", "PUT false", "row GET"]);
  expect(f.checked()).toBe("false");
});

it.each([false, true])("does not queue an Off-period event after a failed startup read (startup endpoint recovers: %s)", async (recovers) => {
  const f = await fixture(false, (current, request) => recovers && request > 1 ? current() : Response.json({}, { status: 503 }));
  const whenRecorded = f.state();
  f.emitStall();
  f.save(true);
  await f.open();
  await f.tick();
  await f.tick();
  const queued = await f.queuedStalls();
  expect(whenRecorded.enabled).toBe(false);
  expect(whenRecorded.capture).toBe(false);
  expect(queued).toEqual([]);
});

it("keeps an older startup read from re-enabling capture after Settings confirmed Off", async () => {
  const startup = later();
  const f = await fixture(true, (_current, request) => request === 1 ? startup.response : Response.json(f.state()));
  const old = Response.json(f.state());
  f.save(false);
  await f.open();
  expect(f.checked()).toBe("false");
  await startup.release(old);
  await settle();
  f.emitStall();
  await f.tick();
  expect(f.posts.every((post) => post.status === 409)).toBe(true);
  expect(await f.queuedStalls()).toEqual([]);
});

it("keeps a successful Settings Retry from counting as the first-run answer", async () => {
  const f = await fixture(() => false);
  await f.startFirstRun();
  f.reads.push(() => Response.json({}, { status: 503 }));
  await f.open();
  await f.click(f.retry());
  const firstBeforeAnswer = localStorage.getItem(f.phone.FIRST_REPLY_KEY);
  await f.completeFirstRun();
  const postedEvents = f.posts.flatMap(post => post.events) as Array<{ e: string; step?: string }>;
  expect(firstBeforeAnswer).not.toBe("done");
  expect(postedEvents.filter(event => event.e === "onboard").map(event => event.step)).toEqual(["welcome", "ready", "finish"]);
});

it("does not upload while first run is open if another screen enabled reporting and Settings reads", async () => {
  const f = await fixture(false);
  await f.startFirstRun();
  await f.open();
  const whenRecorded = f.state();
  f.emitStall();
  f.save(true);
  await f.reopen();
  await f.tick();
  const queued = await f.queuedStalls();
  expect(whenRecorded.enabled).toBe(false);
  expect(queued).toEqual([]);
});

it("does not re-enable capture when the first-run opt-in reply arrives after a Settings opt-out", async () => {
  const f = await fixture(() => false);
  await f.startFirstRun();
  const reply = later();
  let old!: Response;
  f.writes.push(value => { old = f.save(value); return reply.response; });
  await f.completeFirstRun();
  await f.open();
  await f.click(f.toggle());
  expect(f.state().enabled).toBe(false);
  expect(f.checked()).toBe("false");
  await act(async () => reply.release(old));
  f.emitStall();
  await f.tick();
  const queued = await f.queuedStalls();
  expect(queued).toEqual([]);
  expect(f.posts.every((post) => post.status === 409)).toBe(true);
});

it("keeps an Off saved on the PC when setup runs again on the phone", async () => {
  const f = await fixture(false);
  await f.startFirstRun();
  await f.completeFirstRun();
  f.emitStall();
  await f.tick();
  expect(f.reports).toEqual([]);
  expect(f.state().enabled).toBe(false);
  expect(f.posts).toEqual([]);
  expect(await f.queuedStalls()).toEqual([]);
});

it.each(["before", "after"])("keeps stats and crash reports Off when Settings saves Off %s the finish screen's first reply", async (when) => {
  const f = await fixture(() => false);
  if (when === "before") f.save(false);
  const serve = globalThis.fetch;
  let first = true;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const reply = await serve(path, init);
    if (path === "/api/analytics" && first) {
      first = false;
      if (when === "after") f.save(false);
    }
    return reply;
  });
  await f.completeFirstRun();
  await act(settle);
  expect(f.state()).toMatchObject({ enabled: false, chosen: true, capture: false });
  expect(f.reports.at(-1)).toBe(false);
});

it("refuses a phone stall recorded while the default was Off between PC restarts", async () => {
  let defaultOn = true;
  const f = await fixture(() => defaultOn);
  const oldPeriod = f.state().period;
  defaultOn = false;
  await f.restart();
  expect(f.state().capture).toBe(false);
  f.emitStall();
  defaultOn = true;
  await f.restart();
  expect(f.state().capture).toBe(true);
  await f.tick();
  expect(await f.queuedStalls()).toEqual([]);
  expect(f.state().period).not.toBe(oldPeriod);
});

it("preserves the period and startup events when reporting stays On across a PC restart", async () => {
  const f = await fixture(true);
  const period = f.state().period;
  f.phone.trackOpen({ label: "warm", mount: 12 });
  await f.restart();
  await f.tick();
  expect(f.state().period).toBe(period);
  expect(f.posts).toEqual([{ period, status: 200, events: [{ e: "open", label: "warm", mountMs: 12, c: "phone" }] }]);
});
it("shows Off after an app switch during an Off save", async () => {
  const f = await fixture(true);
  await f.open();
  const put = later();
  f.writes.push(value => { const reply = f.save(value); return put.response.then(() => reply); });
  await f.click(f.toggle());
  expect(f.state().enabled).toBe(false);
  await f.visible();
  await act(async () => { put.release(new Response()); await settle(); });
  expect(f.checked()).toBe("false");
  expect(f.alert()).toBeNull();
});

it("shows the switch after an app switch while Settings reads", async () => {
  const f = await fixture(false);
  const read = later();
  f.reads.push(() => read.response);
  await f.open();
  await f.visible();
  await act(async () => { read.release(Response.json(f.state())); await settle(); });
  expect(f.checked()).toBe("false");
});

it("warns when an Off save fails, and this screen stops its stats while the PC stops recording", async () => {
  const f = await fixture(true);
  const period = f.state().period;
  await f.open();
  disk.full = true;
  await f.click(f.toggle());
  expect(f.toggle()).toBeNull();
  expect(f.alert()?.textContent).toContain("Could not confirm the change");
  expect(f.state()).toMatchObject({ capture: false });
  expect(f.state().period).not.toBe(period);
  f.emitStall();
  await f.tick();
  expect(f.posts).toEqual([]);
  expect(await f.queuedStalls()).toEqual([]);
});
