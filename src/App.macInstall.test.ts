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
let finishes: Record<string, (result: string) => void>;
let hold: Promise<void> | undefined;
let bridge: ReturnType<typeof vi.fn>;
let signIns: string[];
let cancels: string[];
let refuse: boolean;
let capture: { url: string; code?: string; inputGeneration?: number };
let host: HTMLDivElement;
let root: Root;
const originalOgb = window.ogb;

async function settleUntil(check: () => unknown) {
  for (let index = 0; index < 150 && !check(); index++) await act(() => new Promise<void>((done) => setTimeout(done, 20)));
  expect(check()).toBeTruthy();
}
const button = (label: RegExp) => [...host.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
// Setup opens over the first screen, so the row in view is the last one.
const connectRow = (id: string) => [...host.querySelectorAll(`[data-engine-connect="${id}"]`)].at(-1);
const installButton = (id: string) => connectRow(id)?.querySelector<HTMLButtonElement>("button");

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
  cancels = [];
  refuse = false;
  hold = undefined;
  finishes = {};
  capture = { url: "https://example.invalid/login" };
  bridge = vi.fn((id: string) => new Promise((resolve) => { finish = resolve; finishes[id] = resolve; }));
  Object.assign(window, { ogb: { platform: "darwin", openEngineInstall: bridge } });
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    const account = /^\/api\/(?:instances|accounts)\/([^/]+)\/sign-in$/.exec(String(url))?.[1];
    const login = (loginState: string) => { rows = rows.map((row) => row.instanceId === account ? { ...row, loginState } : row); };
    if (account && init?.method === "POST") {
      signIns.push(String(url));
      if (refuse) return (hold ?? Promise.resolve()).then(() => Response.json({ error: "busy", code: "login-busy" }, { status: 409 }));
      login("pending");
      return Promise.resolve(Response.json(capture));
    }
    if (account && init?.method === "DELETE") { cancels.push(String(url)); login("cancelled"); return Promise.resolve(Response.json({})); }
    if (account) return Promise.resolve(Response.json({ state: "pending", ...capture }));
    if (String(url).startsWith("/api/instances")) return Promise.resolve(Response.json({ instances: rows }));
    if (url === "/api/bot-trash") return Promise.resolve(Response.json({ bots: [] }));
    return new Promise<Response>(() => {});
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  for (const done of Object.values(finishes)) await act(async () => done("installed"));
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
  vi.useFakeTimers();
  await act(async () => vi.advanceTimersByTimeAsync(125_000));
  expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
});

const nameScreen = () => host.querySelector("#create-bot-title")?.closest<HTMLElement>('[role="dialog"]') ?? null;
const onNameScreen = (label: string) => [...nameScreen()?.querySelectorAll("button") ?? []].find((node) => node.textContent?.endsWith(label));
const clip = () => { const fold = host.querySelector("[data-install-tiles]")?.closest("[data-fold]")?.getAttribute("data-fold"); return Boolean(fold && fold !== "closing"); };
async function found(id: string) {
  rows = rows.map((row) => row.instanceId === id ? { ...row, snapshot: signedOut } : row);
  await act(async () => store.dispatch!({ type: "instances", instances: rows }));
}

it.each(Object.keys(KINDS).flatMap((id) => ["code", "paste"].map((kind) => [id, kind] as const)))("the name screen keeps a first %s install's sign-in steps (%s), Cancel and retry", async (id, kind) => {
  capture = kind === "code" ? { url: "https://example.invalid/device", code: "WINK-TEST" } : { url: "https://example.invalid/login", inputGeneration: 1 };
  await startApp(true);
  await install(id);
  await installerSucceeds(id);
  const link = () => [...nameScreen()?.querySelectorAll("a") ?? []].some((node) => node.getAttribute("href") === capture.url);
  await settleUntil(link);
  await settleUntil(() => kind === "code" ? nameScreen()!.textContent!.includes("WINK-TEST") : nameScreen()!.querySelector('input[type="password"]'));
  await act(async () => onNameScreen("Cancel")!.click());
  await settleUntil(() => onNameScreen("Sign In"));
  expect(cancels).toEqual([`/api/instances/${id}/sign-in`]);
  expect(signIns).toHaveLength(1);
  await act(async () => onNameScreen("Sign In")!.click());
  await settleUntil(link);
  expect(signIns).toEqual([`/api/instances/${id}/sign-in`, `/api/instances/${id}/sign-in`]);
});

it.each(Object.keys(KINDS))("a refused first %s sign-in says why on the name screen and can go again", async (id) => {
  refuse = true;
  await startApp(true);
  await install(id);
  await installerSucceeds(id);
  await settleUntil(() => nameScreen()?.textContent?.includes("Finish or cancel the other sign-in first."));
  expect(cancels).toEqual([]);
  refuse = false;
  await act(async () => onNameScreen("Sign In")!.click());
  await settleUntil(() => onNameScreen("Cancel"));
  expect(signIns).toHaveLength(2);
});

it.each(Object.keys(KINDS))("a first %s install found early keeps its screen and clip until the installer exits", async (id) => {
  await startApp(true);
  await install(id);
  const playing = host.querySelector("[data-install-tiles]");
  await found(id);
  await settleUntil(() => connectRow(id)?.querySelector("[data-sign-in]"));
  expect(clip()).toBe(true);
  expect(host.querySelector("[data-install-tiles]")).toBe(playing);
  expect(nameScreen()).toBeNull();
  await act(async () => finish("sign-in"));
  await settleUntil(nameScreen);
  await settleUntil(() => onNameScreen("Cancel"));
  expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
});

it.each(Object.keys(KINDS))("a %s Sign In pressed before the installer exits keeps its steps on the name screen", async (id) => {
  capture = { url: "https://example.invalid/device", code: "WINK-TEST" };
  await startApp(true);
  await install(id);
  await found(id);
  await settleUntil(() => connectRow(id)?.querySelector("[data-sign-in]"));
  await act(async () => connectRow(id)!.querySelector<HTMLButtonElement>("[data-sign-in]")!.click());
  await act(async () => finish("sign-in"));
  await settleUntil(() => nameScreen()?.textContent?.includes("WINK-TEST"));
  expect(onNameScreen("Cancel")).toBeDefined();
  expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
});

it.each(Object.keys(KINDS))("a %s install in setup plays its clip until the installer exits, found early or not, and shows its sign-in steps", async (id) => {
  capture = { url: "https://example.invalid/device", code: "WINK-TEST" };
  await startApp(false);
  await settleUntil(() => button(/^(Connect an AI|Continue)$/));
  await act(async () => button(/^(Connect an AI|Continue)$/)!.click());
  await install(id);
  const playing = host.querySelector("[data-install-tiles]");
  await found(id);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await settleUntil(() => connectRow(id)?.querySelector("[data-sign-in]"));
  expect(clip()).toBe(true);
  expect(host.querySelector("[data-install-tiles]")).toBe(playing);
  await act(async () => finish("sign-in"));
  await settleUntil(() => !clip());
  await settleUntil(() => connectRow(id)?.textContent?.includes("WINK-TEST"));
  expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
});

const REFUSED = "Finish or cancel the other sign-in first.";
const setup = () => host.querySelector<HTMLElement>('[role="dialog"][aria-labelledby="onboarding-title"]');
const playing = (scope: Element | null | undefined) => [...scope?.querySelectorAll("[data-install-tiles]") ?? []]
  .some((node) => ["open", "opening"].includes(node.closest("[data-fold]")?.getAttribute("data-fold") ?? ""));
const enabled = (scope: Element | null | undefined, label: RegExp) => [...scope?.querySelectorAll("button") ?? []].find((node) => !node.disabled && label.test(node.textContent ?? ""));
async function openSetup() {
  await settleUntil(() => button(/^(Connect an AI|Continue)$/));
  await act(async () => button(/^(Connect an AI|Continue)$/)!.click());
}
async function signInEarly(id: string) {
  await settleUntil(() => connectRow(id)?.querySelector("[data-sign-in]"));
  await act(async () => connectRow(id)!.querySelector<HTMLButtonElement>("[data-sign-in]")!.click());
}

it.each(["first screen", "setup"] as const)("a failed install found early on the %s shows the failure and a retry that installs again", async (where) => {
  await startApp(where === "first screen");
  if (where === "setup") await openSetup();
  await install("codex");
  await found("codex");
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await settleUntil(() => connectRow("codex")?.querySelector("[data-sign-in]"));
  await act(async () => finish("failed"));
  const scope = () => where === "setup" ? connectRow("codex") : nameScreen() ?? connectRow("codex");
  await settleUntil(() => scope()?.textContent?.includes("Didn't finish?"));
  const again = enabled(scope(), /^Try Again/);
  expect(again).toBeDefined();
  await act(async () => again!.click());
  expect(bridge).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(playing(scope())).toBe(true);
  expect(signIns).toEqual([]);
});

it("a code typed before the installer exits is still in the field on the name screen", async () => {
  capture = { url: "https://example.invalid/login", inputGeneration: 1 };
  await startApp(true);
  await install("claude");
  await found("claude");
  await signInEarly("claude");
  await settleUntil(() => connectRow("claude")?.querySelector('input[type="password"]'));
  const field = connectRow("claude")!.querySelector<HTMLInputElement>('input[type="password"]')!;
  await act(async () => { field.value = "typed-code-1234"; field.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => finish("sign-in"));
  await settleUntil(() => nameScreen()?.querySelector('input[type="password"]'));
  expect(nameScreen()!.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("typed-code-1234");
  expect(signIns).toEqual(["/api/instances/claude/sign-in"]);
});

it.each(["before", "after"] as const)("a refused Sign In pressed during the install still says why on the name screen, answered %s the installer exits", async (when) => {
  await startApp(true);
  await install("codex");
  await found("codex");
  refuse = true;
  let answer!: () => void;
  if (when === "after") hold = new Promise((done) => { answer = done; });
  await signInEarly("codex");
  if (when === "before") await settleUntil(() => connectRow("codex")?.textContent?.includes(REFUSED));
  await act(async () => finish("sign-in"));
  await settleUntil(nameScreen);
  if (when === "after") await act(async () => answer());
  await settleUntil(() => nameScreen()?.textContent?.includes(REFUSED));
  expect(signIns).toEqual(["/api/instances/codex/sign-in"]);
  expect(cancels).toEqual([]);
});

it("a second install still running when the first ends keeps the first screen and its clip, then shows its failure and retry", async () => {
  await startApp(true);
  await install("codex");
  await act(async () => installButton("muse")!.click());
  expect(bridge).toHaveBeenCalledTimes(2);
  rows = rows.map((row) => row.instanceId === "codex" ? { ...row, snapshot: signedOut } : row);
  await act(async () => finishes.codex!("sign-in"));
  await settleUntil(() => signIns.length > 0);
  expect(nameScreen()).toBeNull();
  expect(playing(connectRow("muse"))).toBe(true);
  await act(async () => finishes.muse!("failed"));
  await settleUntil(() => nameScreen()?.textContent?.includes("Didn't finish?"));
  const again = enabled(nameScreen(), /^Try Again/);
  expect(again).toBeDefined();
  await act(async () => again!.click());
  expect(bridge).toHaveBeenCalledTimes(3);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(playing(nameScreen())).toBe(true);
  expect(signIns).toEqual(["/api/instances/codex/sign-in"]);
});

it.each([false, true])("setup reopened while an install runs plays its clip and offers no second Install (found early: %s)", async (early) => {
  await startApp(false);
  await openSetup();
  await install("codex");
  await settleUntil(() => button(/^Back$/));
  await act(async () => button(/^Back$/)!.click());
  if (early) await found("codex");
  await openSetup();
  await settleUntil(() => setup()?.querySelector('[data-engine-connect="codex"]'));
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(playing(setup())).toBe(true);
  expect(enabled(connectRow("codex"), /^Install/)).toBeUndefined();
  await installerSucceeds("codex");
  await settleUntil(() => signIns.length > 0);
  expect(bridge).toHaveBeenCalledTimes(1);
  expect(signIns).toEqual(["/api/instances/codex/sign-in"]);
});
