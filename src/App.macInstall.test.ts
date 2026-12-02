// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "./App";

// The first install on a Mac whose setup was skipped, in the whole app: the install's one sign-in
// must start even when the screen that asked for it goes away as soon as the engine shows up.
const store = vi.hoisted(() => ({ dispatch: null as null | ((action: unknown) => void) }));
vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return { ...actual, useStore: () => { const state = actual.useStore(); store.dispatch = state.dispatch as (action: unknown) => void; return state; } };
});

const KINDS: Record<string, string> = { claude: "claudeAgent", codex: "codex", grok: "grokAgent", antigravity: "antigravityAgent", muse: "museAgent" };
const rowFor = (id: string) => ({ instanceId: id, driverKind: KINDS[id], displayName: id, snapshot: { state: "unavailable" },
  models: { default: "default", options: [] }, install: { command: { darwin: `install-${id}` }, login: { args: ["login"] }, signInCommand: `${id} login` } });
const signedOut = { state: "available", authenticated: false, authChecked: true, version: "1.0" };

let rows: ReturnType<typeof rowFor>[];
let finish: (result: string) => void;
let bridge: ReturnType<typeof vi.fn>;
let signIns: string[];
let host: HTMLDivElement;
let root: Root;
const originalOgb = window.ogb;

async function settleUntil(check: () => unknown) {
  for (let index = 0; index < 150 && !check(); index++) await act(() => new Promise<void>((done) => setTimeout(done, 20)));
  expect(check()).toBeTruthy();
}
const button = (label: RegExp) => [...host.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
const installButton = (id: string) => host.querySelector<HTMLButtonElement>(`[data-engine-connect="${id}"] button`);

async function startApp(onboarded: boolean) {
  if (onboarded) localStorage.setItem("omb-onboarding-done", "true");
  await act(async () => root.render(createElement(App)));
  await act(async () => {
    store.dispatch!({ type: "instances", instances: rows });
    store.dispatch!({ type: "connected", value: true });
    store.dispatch!({ type: "hydrate", bots: [], groups: [], botsUnreadable: false, computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
  });
}
async function install(id: string) {
  await settleUntil(() => installButton(id));
  await act(async () => installButton(id)!.click());
  expect(bridge).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(host.querySelector("[data-install-tiles]")).toBeTruthy();
}
// The installer ends well and the engine's next check finds it signed out.
async function installerSucceeds(id: string) {
  rows = rows.map((row) => row.instanceId === id ? { ...row, snapshot: signedOut } : row);
  await act(async () => finish("sign-in"));
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
  rows = Object.keys(KINDS).map(rowFor);
  signIns = [];
  bridge = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
  Object.assign(window, { ogb: { platform: "darwin", openEngineInstall: bridge } });
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (String(url).endsWith("/sign-in") && init?.method === "POST") { signIns.push(String(url)); return Promise.resolve(Response.json({ url: "https://example.invalid/login" })); }
    if (String(url).startsWith("/api/instances")) return Promise.resolve(Response.json({ instances: rows }));
    if (url === "/api/bot-trash") return Promise.resolve(Response.json({ bots: [] }));
    return new Promise<Response>(() => {});
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  Object.assign(window, { ogb: originalOgb });
});

it.each(Object.keys(KINDS))("the first %s install from the no-engines screen signs in once, after that screen gives way to the new bot", async (id) => {
  await startApp(true);
  await install(id);
  await installerSucceeds(id);
  await settleUntil(() => host.querySelector("#create-bot-title"));
  await settleUntil(() => signIns.length > 0);
  vi.useFakeTimers();
  await act(async () => vi.advanceTimersByTimeAsync(125_000));
  expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
});

it.each(Object.keys(KINDS))("a %s install started in setup signs in once when setup stays open", async (id) => {
  await startApp(false);
  await settleUntil(() => button(/^(Connect an AI|Continue)$/));
  await act(async () => button(/^(Connect an AI|Continue)$/)!.click());
  await install(id);
  await installerSucceeds(id);
  await settleUntil(() => signIns.length > 0);
  vi.useFakeTimers();
  await act(async () => vi.advanceTimersByTimeAsync(125_000));
  expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
});

it.each(Object.keys(KINDS))("a %s install started in setup signs in once when the user steps back while it runs", async (id) => {
  await startApp(false);
  await settleUntil(() => button(/^(Connect an AI|Continue)$/));
  await act(async () => button(/^(Connect an AI|Continue)$/)!.click());
  await install(id);
  await settleUntil(() => button(/^Back$/));
  await act(async () => button(/^Back$/)!.click());
  await installerSucceeds(id);
  vi.useFakeTimers();
  await act(async () => vi.advanceTimersByTimeAsync(121_000));
  vi.useRealTimers();
  await settleUntil(() => button(/^(Connect an AI|Continue)$/));
  await act(async () => button(/^(Connect an AI|Continue)$/)!.click());
  await settleUntil(() => signIns.length > 0);
  await act(() => new Promise<void>((done) => setTimeout(done, 200)));
  expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
});
