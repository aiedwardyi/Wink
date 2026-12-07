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
// The PC's collector before its after-paint start captures even under a saved Off.
let capturing: () => boolean;
// Runs as the setup PUT reaches the PC; its reply waits on `held`.
let beforePut: () => void;
let held: Promise<void> | undefined;
let stats: typeof import("@/lib/usage-stats");
let hide: () => void;
let tick: () => void;

const engine = (state: string, authenticated?: boolean) => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state, ...(authenticated === undefined ? {} : { authenticated }) }, models: { default: "", options: [] }, install: { docsUrl: "https://example.invalid", login: { args: ["auth", "login"] } },
});
const wait = (ms: number) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
async function until<T>(found: () => T | null | undefined) {
  for (let tries = 0; tries < 150 && !found(); tries++) await wait(20);
  return found();
}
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
  await wait(20);
  return posts() > before;
}

// A fresh App whose stats read the PC's switch at once, as they do after the first paint.
async function mount() {
  vi.resetModules();
  const [{ default: App }, lib] = await Promise.all([import("./App"), import("@/lib/usage-stats")]);
  stats = lib;
  lib.startUsageStats(() => ({}), () => false, {
    requestIdleCallback(run: () => void) { run(); return 1; }, setInterval(run: () => void) { tick = run; return 1; },
    addEventListener(name: string, run: () => void) { if (name === "pagehide") hide = run; }, document: { addEventListener() {} },
  } as unknown as Window);
  await act(async () => root.render(createElement(App)));
}

beforeEach(() => {
  localStorage.clear();
  saved = null;
  capturing = () => saved === true;
  beforePut = () => {};
  held = undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/instances")) return new Response(JSON.stringify({ instances }));
    if (url === "/api/bots?messages=0") return new Response(JSON.stringify({ bots: [] }));
    if (url === "/api/analytics" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { enabled: boolean; ifUnchosen?: boolean };
      if (body.ifUnchosen) beforePut();
      if (!body.ifUnchosen || saved === null) saved = body.enabled;
      const reply = JSON.stringify({ enabled: saved, capture: capturing(), period: 7 });
      if (body.ifUnchosen) await held;
      return new Response(reply);
    }
    if (url === "/api/analytics") return new Response(JSON.stringify({ enabled: saved ?? false, chosen: saved !== null, capture: capturing(), period: 7 }));
    return new Promise<Response>(() => {});
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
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

it("turns stats on when a new user leaves setup through Skip for now", async () => {
  await toConnectAnAi();
  await act(async () => button("Skip for now")!.click());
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
  await wait(100);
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
  await wait(100);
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
  await wait(50);
  expect(saved).toBe(false);
  expect(await counted()).toBe(false);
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
    await wait(20);
    expect(saved).toBe(false);
    expect(await counted()).toBe(false);
  } finally {
    await act(async () => row.unmount());
    rowHost.remove();
  }
});

it("counts a session after another screen turns stats on while setup waits at Open Wink", async () => {
  saved = false;
  instances = [engine("available", true)];
  await mount();
  const next = await until(() => button("Continue"));
  await act(async () => next!.click());
  const open = await until(() => button("Open Wink"));
  expect(fetchMock.mock.calls.some(([url, init]) => url === "/api/analytics" && !init?.method)).toBe(true);
  // Settings on a phone or another window saves On while this screen still holds the Off it read.
  saved = true;
  await act(async () => open!.click());
  expect(setupOpen()).toBe(false);
  await wait(30);
  const sent = () => fetchMock.mock.calls.filter(([url]) => url === "/api/stats")
    .flatMap(([, init]) => (JSON.parse(String(init.body)) as { events: { e: string; name?: string }[] }).events)
    .filter((event) => event.e === "feature" && event.name === "attach.add").length;
  for (let minute = 1; minute <= 10; minute++) {
    stats.trackFeature("attach.add");
    tick();
    await wait(4);
  }
  expect(puts()).toEqual([]);
  expect(saved).toBe(true);
  expect(sent()).toBe(10);
});
