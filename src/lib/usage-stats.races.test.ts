import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { loadAnalyticsChoice, saveAnalyticsConsent } from "../../server/analytics-consent.ts";
import { createFixtureHome } from "../../server/testing/test-home.ts";
import { createUsageStats, type StatsState } from "../../server/usage-stats.ts";

// Keep real queue I/O. Observe the extra quit write and control when an in-flight write completes.
// oxlint-disable-next-line anti-slop/no-module-mocking -- observes the quit's writes while keeping the real filesystem.
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, appendFileSync: vi.fn(fs.appendFileSync) };
});
// oxlint-disable-next-line anti-slop/no-module-mocking -- holds a real write so the quit can land inside it.
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return { ...fs, appendFile: vi.fn(fs.appendFile), writeFile: vi.fn(fs.writeFile) };
});

const state: StatsState = {
  engines: [], keys: [],
  counts: { bots: 1, rooms: 0, joinedRooms: 0, archived: 0, routines: 0, skills: 0, mcp: 0, phones: 1, pcs: 1 },
  on: { tailscale: false, relay: false, push: false, sync: false, syncChats: false, team: false, chief: false },
};
const windowClose = { what: "window-close", reason: "clean", source: "user" } as const;
const quit = { what: "app-close", reason: "quit", source: "user" } as const;
const session = { e: "session", c: "desktop", t: 0, seq: 1, source: "user" };
const picker = { e: "action", c: "desktop", t: 9, seq: 2, name: "model-picker-open", outcome: "ok", attempt: 1 };
const instances: ReturnType<typeof createUsageStats>[] = [];

function fixture(status = 503, dataDir = createFixtureHome("stats-races-")) {
  saveAnalyticsConsent(dataDir, true, 0);
  const queue = join(dataDir, "stats-queue.ndjson");
  const queued = () => existsSync(queue) ? readFileSync(queue, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const pc = createUsageStats({
    dataDir, app: "1.0.348", desktop: true, url: "https://example.invalid/stats",
    fetch: async () => new Response(null, { status }), state: () => state, busy: () => false, turn: () => null,
  });
  instances.push(pc);
  pc.start();
  return { pc, queue, queued, dataDir };
}

afterEach(() => {
  for (const pc of instances.splice(0)) pc.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([false, true])("never transmits a phone press made after the PC opted out (On again before flush %s)", async again => {
  const { pc, dataDir } = fixture();
  const posts: { accepted: boolean; period: number; events: { e: string; name?: string }[] }[] = [];
  let minute!: () => void;
  const document = { visibilityState: "visible", documentElement: { dataset: {} }, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", {
    document, requestIdleCallback(run: () => void) { run(); },
    setInterval(run: () => void) { minute = run; }, addEventListener() {},
  });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/analytics") {
      const { enabled } = loadAnalyticsChoice(dataDir);
      return Response.json({ enabled, chosen: enabled !== null, capture: pc.capturing(), period: pc.period() });
    }
    if (url !== "/api/stats") throw new Error("unexpected request");
    const body = JSON.parse(String(init?.body));
    const accepted = pc.ingest(body);
    posts.push({ ...body, accepted });
    return Response.json({}, { status: accepted ? 200 : 409 });
  });
  const screen = await import("./usage-stats");
  screen.startStatsJourney();
  screen.startUsageStats(() => ({}), () => true);
  await new Promise(resolve => setImmediate(resolve));
  minute();
  expect(posts.splice(0)).toMatchObject([{ accepted: true, events: [{ e: "session", c: "phone" }] }]);
  pc.setEnabled(false);
  expect(pc.capturing()).toBe(false);
  screen.trackButton("model-picker-open", "bot", "ok");
  if (again) pc.setEnabled(true);
  minute();
  await new Promise(resolve => setImmediate(resolve));
  expect(posts.some(post => post.accepted)).toBe(false);
  expect(posts.flatMap(post => post.events).filter(row => row.e === "action")).toEqual([]);
});

it("does not synchronously append at idle quit when the last window closes first", async () => {
  const { pc, queue, queued } = fixture();
  pc.ingest({ desktopSeconds: 5, events: [session] });
  await pc.flush();
  expect(queued()).toMatchObject([session]);
  vi.mocked(appendFileSync).mockClear();
  // main.mjs: closed, window-all-closed -> app.quit(), before-quit, utility shutdown.
  pc.desktopExit(windowClose);
  pc.desktopExit(quit);
  pc.stop();
  expect(vi.mocked(appendFileSync).mock.calls.filter(([path]) => path === queue)).toEqual([]);
});

it.each([false, true])("retains older unsent rows when quitting during a flush (picker %s)", async withPicker => {
  const { pc, queued } = fixture();
  pc.capture({ e: "open", c: "desktop", label: "warm" });
  pc.ingest({ desktopSeconds: 2, events: [session] });
  await pc.flush();
  const prior = queued();
  expect(prior).toMatchObject([{ e: "open" }, session]);
  if (!withPicker) {
    await pc.flush();
    pc.desktopExit(quit);
    pc.stop();
    expect(queued()).toEqual(prior);
    return;
  }
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  // Deliver the shutdown before the async append's completion callback runs.
  let completed = false;
  vi.mocked(appendFile).mockImplementationOnce(async (...args) => {
    const writing = actual.appendFile(...args);
    pc.desktopExit(quit);
    pc.stop();
    await writing;
    completed = true;
  });
  pc.ingest({ desktopSeconds: 12, events: [picker] });
  await pc.flush();
  expect(completed).toBe(true);
  expect(queued().slice(0, prior.length)).toEqual(prior);
});

const opened = { e: "open", c: "desktop", label: "warm" } as const;

it("keeps the rows a quit finds between their taking and their write", async () => {
  const { pc, queued } = fixture();
  pc.capture(opened);
  await pc.flush();
  for (let i = 0; i < 250; i++) pc.capture(opened);
  // Checking gives other work a turn every 100 rows: the quit lands in the first.
  const turn = new Promise(resolve => setImmediate(resolve));
  const writing = pc.flush();
  await turn;
  expect(queued()).toHaveLength(1);
  pc.stop();
  await writing;
  expect(queued()).toHaveLength(251);
});

it.each([false, true])("has the rows of a write the quit cut into once after the next start (write landed %s)", async landed => {
  const { pc, dataDir, queued } = fixture();
  pc.capture(opened);
  await pc.flush();
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(appendFile).mockImplementationOnce(async (...args) => {
    pc.stop();
    if (landed) await actual.appendFile(...args);
  });
  pc.ingest({ desktopSeconds: 12, events: [session, picker] });
  await pc.flush();
  expect(queued()).toHaveLength(landed ? 3 : 1);
  const next = fixture(503, dataDir);
  await next.pc.flush();
  await next.pc.flush();
  expect(next.queued()).toMatchObject([opened, session, picker]);
});

it("keeps what a quit adds while sent rows are being taken off the queue", async () => {
  const { pc, queued } = fixture(200);
  pc.capture(opened);
  await pc.flush();
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let midway: unknown[] = [];
  vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
    pc.capture({ ...opened, label: "open" });
    pc.stop();
    midway = queued();
    await actual.writeFile(...args);
  });
  await pc.upload();
  // Whole on disk at every moment, should the process end there.
  expect(midway).toMatchObject([opened, { label: "open" }]);
  expect(queued()).toMatchObject([{ label: "open" }]);
});

it("leaves nothing behind when Off lands while the queue is written", async () => {
  const { pc, dataDir } = fixture(200);
  pc.capture(opened);
  await pc.flush();
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
    pc.setEnabled(false);
    await actual.writeFile(...args);
  });
  await pc.upload();
  expect(readdirSync(dataDir).filter(name => name.startsWith("stats-"))).toEqual([]);
});

it("gives a new window's session its own clock after the closed one's exit", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { pc, queued } = fixture();
  pc.ingest({ desktopSeconds: 5, events: [session] });
  await pc.flush();
  vi.setSystemTime(Date.now() + 5000);
  pc.desktopExit(windowClose);
  // Opened from the tray ten seconds later. The closed window had nothing left to send.
  vi.setSystemTime(Date.now() + 30_000);
  pc.ingest({ desktopSeconds: 20, events: [session, picker] });
  await pc.flush();
  expect(queued()).toMatchObject([session, { e: "exit", seq: 2, t: 10 }, session, picker]);
});

it("keeps the exit after a delayed final action even if a previous batch established the clock", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { pc, queued } = fixture();
  pc.ingest({ desktopSeconds: 5, events: [session] });
  await pc.flush();
  vi.setSystemTime(Date.now() + 5000);
  pc.desktopExit(windowClose);
  await pc.flush();
  pc.ingest({ desktopSeconds: 10, events: [picker] });
  await pc.flush();
  expect(queued().map(({ e, seq }) => [e, seq])).toEqual([["session", 1], ["action", 2], ["exit", 3]]);
});

it.each([false, true])("orders the exit after returning to the same window (close delivered first %s)", async portFirst => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { pc, queued } = fixture();
  pc.ingest({ desktopSeconds: 5, events: [session] });
  await pc.flush();
  // Hide, come back, open the picker and close. The first input after hiding starts a new session.
  vi.setSystemTime(Date.now() + 90_000);
  if (portFirst) pc.desktopExit(windowClose);
  pc.ingest({ desktopSeconds: 10, events: [session, picker] });
  if (!portFirst) pc.desktopExit(windowClose);
  await pc.flush();
  expect(queued().map(({ e, seq }) => [e, seq])).toEqual([["session", 1], ["session", 1], ["action", 2], ["exit", 3]]);
});

it("does not count the offline page's unattended recovery as a person returning", async () => {
  // The relay tab stays visible until the PC wakes, with no click on Retry.
  const html = readFileSync(join(process.cwd(), "public/offline.html"), "utf8");
  const saved = new Map<string, string>();
  const sessionStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  const localStorage = { getItem: (key: string) => key === "omb-stats-capture-period" ? "0" : null };
  const location = { hostname: "abcdefghijklmnop.wink.test", reload: vi.fn() };
  let awake = false;
  let check!: () => Promise<void>;
  for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    runInNewContext(script!, {
      location, sessionStorage, localStorage, navigator: { onLine: true, language: "en" },
      document: { documentElement: {}, getElementById: () => ({ addEventListener() {} }) },
      window: { addEventListener() {} }, setTimeout() {}, setInterval(tick: typeof check) { check = tick; },
      fetch: async () => Response.json({ online: awake }),
    });
  }
  await new Promise(resolve => setImmediate(resolve));
  expect(location.reload).not.toHaveBeenCalled();
  awake = true;
  await check();
  expect(location.reload).toHaveBeenCalledOnce();

  const events: { e: string; source?: string }[] = [];
  let minute!: () => void;
  const document = { visibilityState: "visible", documentElement: { dataset: {} }, addEventListener() {} };
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", {
    document, sessionStorage, requestIdleCallback(run: () => void) { run(); },
    setInterval(run: () => void) { minute = run; }, addEventListener() {},
  });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/analytics") return Response.json({ enabled: true, chosen: true, capture: true, period: 0 });
    if (url !== "/api/stats") throw new Error("unexpected request");
    events.push(...JSON.parse(String(init?.body)).events);
    return Response.json({});
  });
  const screen = await import("./usage-stats");
  screen.startStatsJourney();
  screen.startUsageStats(() => ({}), () => true);
  await new Promise(resolve => setImmediate(resolve));
  minute();
  expect(events.filter(row => row.e === "session" && row.source === "user")).toEqual([]);
});
