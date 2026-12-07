// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usageStatsSwitched } from "@/lib/usage-stats";

import App from "./App";

vi.mock("@/lib/usage-stats", async (original) => ({ ...(await original<typeof import("@/lib/usage-stats")>()), usageStatsSwitched: vi.fn() }));

let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let instances: object[];
// The PC's saved stats choice: null until someone answers.
let saved: boolean | null;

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
const setupOpen = () => document.querySelector('[aria-labelledby="onboarding-title"]') !== null;
const ON = { enabled: true, ifUnchosen: true };

beforeEach(() => {
  localStorage.clear();
  vi.mocked(usageStatsSwitched).mockClear();
  saved = null;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.startsWith("/api/instances")) return Promise.resolve(new Response(JSON.stringify({ instances })));
    if (url === "/api/bots?messages=0") return Promise.resolve(new Response(JSON.stringify({ bots: [] })));
    if (url === "/api/analytics" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { enabled: boolean; ifUnchosen?: boolean };
      if (!body.ifUnchosen || saved === null) saved = body.enabled;
      return Promise.resolve(new Response(JSON.stringify({ enabled: saved, capture: saved, period: 7 })));
    }
    if (url === "/api/analytics") return Promise.resolve(new Response(JSON.stringify({ enabled: saved ?? false, chosen: saved !== null, capture: saved === true, period: 7 })));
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
  await act(async () => root.render(createElement(App)));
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
  expect(vi.mocked(usageStatsSwitched).mock.calls).toEqual([[true, 7]]);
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
  await act(async () => root.render(createElement(App)));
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

it("turns stats on at start for an install that left setup with no saved choice", async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  instances = [];
  await act(async () => root.render(createElement(App)));
  expect(await until(() => puts().length)).toBe(1);
  expect(setupOpen()).toBe(false);
  expect(puts()).toEqual([ON]);
  expect(saved).toBe(true);
  expect(vi.mocked(usageStatsSwitched).mock.calls).toEqual([[true, 7]]);
});

it("keeps a saved Off at start", async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  saved = false;
  instances = [];
  await act(async () => root.render(createElement(App)));
  expect(await until(() => vi.mocked(usageStatsSwitched).mock.calls.length)).toBe(1);
  await wait(100);
  expect(puts()).toEqual([ON]);
  expect(saved).toBe(false);
  expect(vi.mocked(usageStatsSwitched).mock.calls).toEqual([[false, 7]]);
});
