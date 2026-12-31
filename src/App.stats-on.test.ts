// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let instances: object[];
// The PC's saved stats choice: null until someone answers.
let saved: boolean | null;
let period: number;
// The PC's collector before its after-paint start captures even under a saved Off.
let capturing: () => boolean;
// Runs as the setup PUT reaches the PC; its reply waits on `held`.
let beforePut: () => void;
let held: Promise<void> | undefined;
let stats: typeof import("@/lib/usage-stats");
let hide: () => void;
interface Stream { onmessage: ((event: { data: string; lastEventId: string }) => void) | null; close: () => void }
let stream: Stream;
// Every /api/analytics reply the PC owes, so a test can check what follows once they have all landed.
let replies: Promise<Response>[];

const engine = (state: string, authenticated?: boolean) => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state, ...(authenticated === undefined ? {} : { authenticated }) }, models: { default: "", options: [] }, install: { docsUrl: "https://example.invalid", login: { args: ["auth", "login"] } },
});
const until = <T>(found: () => T | null | undefined) => vi.waitFor(async () => {
  await act(async () => {});
  const value = found();
  if (!value) throw new Error("not yet");
  return value;
}, { timeout: 3000, interval: 20 });
// Waits until every analytics reply asked for so far, and any asked for as they land, has landed and rendered.
const settle = () => act(async () => {
  for (let seen = -1; seen !== replies.length;) {
    seen = replies.length;
    await Promise.allSettled(replies);
    await new Promise<void>((done) => setTimeout(done, 0));
  }
});
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
const button = (text: string) => buttons().find((node) => node.textContent === text && !node.disabled);
const puts = () => fetchMock.mock.calls.filter(([url, init]) => url === "/api/analytics" && init?.method === "PUT").map(([, init]) => JSON.parse(String(init.body)));
const posts = () => fetchMock.mock.calls.filter(([url]) => url === "/api/stats").length;
const setupOpen = () => document.querySelector('[aria-labelledby="onboarding-title"]') !== null;
const ON = { enabled: true, ifUnchosen: true };

// A feature used, then the page hidden: true when this screen sent it to the PC.
async function counted() {
  const before = posts();
  stats.trackFeature("attach.add");
  hide();
  return posts() > before;
}

// A fresh App whose stats read the PC's switch at once, as they do after the first paint.
async function mount() {
  vi.resetModules();
  const [{ default: App }, lib] = await Promise.all([import("./App"), import("@/lib/usage-stats")]);
  stats = lib;
  lib.startStatsJourney();
  lib.startUsageStats(() => ({}), () => false, {
    requestIdleCallback(run: () => void) { run(); return 1; }, setInterval() { return 1; },
    addEventListener(name: string, run: () => void) { if (name === "pagehide") hide = run; }, document: { addEventListener() {} },
  } as unknown as Window);
  await act(async () => root.render(createElement(App)));
}

beforeEach(() => {
  localStorage.clear();
  saved = null;
  period = 7;
  capturing = () => saved === true;
  beforePut = () => {};
  held = undefined;
  replies = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const serve = async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/instances")) return new Response(JSON.stringify({ instances }));
    if (url === "/api/bots?messages=0") return new Response(JSON.stringify({ bots: [] }));
    if (url === "/api/analytics" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { enabled: boolean; ifUnchosen?: boolean };
      if (body.ifUnchosen) beforePut();
      if (!body.ifUnchosen || saved === null) saved = body.enabled;
      const reply = JSON.stringify({ enabled: saved, capture: capturing(), period });
      if (body.ifUnchosen) await held;
      return new Response(reply);
    }
    if (url === "/api/analytics") return new Response(JSON.stringify({ enabled: saved ?? false, chosen: saved !== null, capture: capturing(), period }));
    return new Promise<Response>(() => {});
  };
  fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const reply = serve(url, init);
    if (url === "/api/analytics") replies.push(reply);
    return reply;
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("EventSource", function () { return (stream = { onmessage: null, close: vi.fn() }); });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function toConnectAnAi() {
  instances = [engine("unavailable")];
  await mount();
  const connect = await until(() => button("Connect an AI"));
  await act(async () => connect!.click());
  expect(await until(() => button("Skip for now"))).toBeDefined();
  expect(puts()).toEqual([]);
}

it("records setup controls in order with the last step when Skip closes it", async () => {
  await toConnectAnAi();
  await act(async () => button("Back")!.click());
  await act(async () => button("Connect an AI")!.click());
  await act(async () => button("Skip for now")!.click());
  await act(async () => button("Open Wink")!.click());
  await settle();
  const rows = fetchMock.mock.calls.filter(([url]) => url === "/api/stats").flatMap(([, init]) => JSON.parse(init.body).events);
  expect(rows.filter((row) => row.e === "action" || row.e === "exit")).toMatchObject([
    { name: "setup-continue", attempt: 1 },
    { name: "setup-back" },
    { name: "setup-continue", attempt: 2 },
    { name: "setup-skip" },
    { what: "onboard-exit", step: "finish" },
  ]);
});

it("does not upload setup presses made while another screen had stats explicitly Off", async () => {
  await toConnectAnAi();
  await settle();
  // The initial GET found no choice. Another screen now saves Off, advancing the PC's period.
  saved = false;
  period++;
  await act(async () => button("Back")!.click());
  await act(async () => button("Connect an AI")!.click());
  expect(posts()).toBe(0);
  // On reuses that new period. The setup PUT returns the saved choice without changing it.
  saved = true;
  await act(async () => button("Skip for now")!.click());
  await act(async () => button("Open Wink")!.click());
  await settle();
  expect(puts()).toEqual([ON]);
  const batches = fetchMock.mock.calls.filter(([url]) => url === "/api/stats").map(([, init]) => JSON.parse(init.body));
  const rows = batches.filter((batch) => batch.period === period).flatMap((batch) => batch.events);
  expect(rows.filter((row) => row.e === "action" && row.name === "setup-back")).toEqual([]);
});

it("discards setup presses when Off was saved before the first read and its reply arrives after On", async () => {
  saved = false;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  // SAFETY: beforeEach installs the async fetch function with this signature.
  const serve = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const response = serve(url, init);
    if (url === "/api/analytics" && !init?.method) await waiting;
    return response;
  });
  await toConnectAnAi();
  await act(async () => button("Back")!.click());
  await act(async () => button("Connect an AI")!.click());
  saved = true;
  await act(async () => button("Skip for now")!.click());
  await act(async () => button("Open Wink")!.click());
  await settle();
  expect(puts()).toEqual([ON]);
  await act(async () => release());
  await settle();
  expect(posts()).toBe(0);
  expect(await counted()).toBe(true);
});

it("turns stats on when a new user leaves setup through Skip for now", async () => {
  await toConnectAnAi();
  await act(async () => button("Skip for now")!.click());
  await act(async () => button("Open Wink")!.click());
  expect(await until(() => puts().length)).toBe(1);
  expect(setupOpen()).toBe(false);
  expect(puts()).toEqual([ON]);
  expect(saved).toBe(true);
  expect(await counted()).toBe(true);
});

it("turns stats on when setup finishes with no ready engine", async () => {
  await toConnectAnAi();
  // A click that lands after the engine dropped out: finish() closes setup without the finish screen.
  const open = buttons().find((node) => node.hasAttribute("data-engine-connect-primary"))!;
  const props = (open as unknown as Record<string, { onClick: () => void }>)[Object.keys(open).find((key) => key.startsWith("__reactProps"))!]!;
  await act(async () => props.onClick());
  expect(await until(() => puts().length)).toBe(1);
  expect(setupOpen()).toBe(false);
  expect(button("Open Wink")).toBeUndefined();
  expect(puts()).toEqual([ON]);
  expect(saved).toBe(true);
});

it("still turns stats on once at the finish screen", async () => {
  instances = [engine("available", true)];
  await mount();
  const next = await until(() => button("Continue"));
  await act(async () => next!.click());
  const open = await until(() => button("Open Wink"));
  expect(puts()).toEqual([]);
  await act(async () => open!.click());
  expect(await until(() => puts().length)).toBe(1);
  await settle();
  expect(puts()).toEqual([ON]);
  expect(saved).toBe(true);
});

it("turns stats on at the finish screen when the first read of the switch failed", async () => {
  const serve = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
  let failed = false;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/analytics" && !init?.method && !failed) {
      failed = true;
      return new Response("{}", { status: 503 });
    }
    return serve(url, init);
  });
  instances = [engine("available", true)];
  await mount();
  const next = await until(() => button("Continue"));
  await act(async () => next!.click());
  const open = await until(() => button("Open Wink"));
  expect(failed).toBe(true);
  await act(async () => open!.click());
  expect(await until(() => puts().length)).toBe(1);
  expect(puts()).toEqual([ON]);
  expect(saved).toBe(true);
  expect(await counted()).toBe(true);
});

it("turns stats on at start for an install that left setup with no saved choice", async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  instances = [];
  await mount();
  expect(await until(() => puts().length)).toBe(1);
  expect(setupOpen()).toBe(false);
  expect(puts()).toEqual([ON]);
  expect(saved).toBe(true);
  expect(await counted()).toBe(true);
});

it.each([true, false])("keeps a saved Off at start with no request to change it (PC collector started: %s)", async (started) => {
  localStorage.setItem("omb-onboarding-done", "true");
  saved = false;
  capturing = () => !started;
  instances = [];
  await mount();
  await settle();
  expect(puts()).toEqual([]);
  expect(saved).toBe(false);
  expect(await counted()).toBe(false);
});

it("keeps capture off when an Off is saved between the read and the setup request", async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  // Saved on another screen; the PC's collector has not started, so it still reports capture.
  beforePut = () => { saved = false; };
  capturing = () => true;
  instances = [];
  await mount();
  expect(await until(() => puts().length)).toBe(1);
  await settle();
  expect(saved).toBe(false);
  expect(await counted()).toBe(false);
});

it("stops counting on this screen as soon as the PC says another one switched Off", async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  saved = true;
  instances = [];
  await mount();
  await settle();
  const frame = (data: { kind: string; resumed?: boolean; cursor?: string; capture?: boolean }) => act(async () => stream.onmessage!({ data: JSON.stringify(data), lastEventId: "" }));
  await frame({ kind: "hello", resumed: false, cursor: "c1" });
  await settle();
  expect(await counted()).toBe(true);
  // Only the frame says so: nothing is asked in between.
  const asked = replies.length;
  await frame({ kind: "stats.switch", capture: false });
  expect(await counted()).toBe(false);
  expect(replies).toHaveLength(asked);
});

it("keeps Off from Settings when the setup request's On reply lands later", async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  let release!: () => void;
  held = new Promise<void>((done) => { release = done; });
  instances = [];
  await mount();
  expect(await until(() => puts().length)).toBe(1);
  const [{ AnalyticsRow }, { I18nProvider }] = await Promise.all([import("@/components/AnalyticsRow"), import("@/lib/i18n")]);
  const rowHost = document.body.appendChild(document.createElement("div"));
  const row = createRoot(rowHost);
  try {
    await act(async () => row.render(createElement(I18nProvider, null, createElement(AnalyticsRow))));
    const toggle = await until(() => rowHost.querySelector<HTMLButtonElement>('[role="switch"]'));
    expect(toggle!.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle!.click());
    expect(await until(() => toggle!.getAttribute("aria-checked") === "false")).toBe(true);
    await act(async () => release());
    await settle();
    expect(saved).toBe(false);
    expect(await counted()).toBe(false);
  } finally {
    await act(async () => row.unmount());
    rowHost.remove();
  }
});
