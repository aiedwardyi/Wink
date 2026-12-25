// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { Bot, InstanceInfo, Message } from "@/state/store";
import { CODEX_ASTRA_FALLBACK, CODEX_ASTRA_UPDATE } from "../../shared/codex-astra";

let mockState = { bots: [] as Bot[], instances: [] as InstanceInfo[] };
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return { ...actual, useStore: () => ({ state: mockState, dispatch: () => {}, refreshInstances: async () => {} }) };
});

import { AI_PROGRESS_MS, resetAiUpdates } from "@/lib/ai-updates";
import { I18nProvider, translate } from "@/lib/i18n";
import { ErrorRow } from "./ChatView";
import { RoomToolChip } from "./GroupView";

const codex = (version: string): InstanceInfo => ({
  instanceId: "codex",
  driverKind: "codex",
  displayName: "Codex",
  models: { default: "gpt-6.3-astra", options: [] },
  snapshot: { state: "available", authenticated: true, version },
  install: { command: { win32: "npm install -g @openai/codex" } },
  installHost: "win32",
});
const notice = (name: string): Message => ({ id: name, at: 1, role: "bot", kind: "activity", tool: { name, updateInstanceId: "codex" } });

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  delete (window as { ogb?: unknown }).ogb;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetAiUpdates();
  localStorage.clear();
});

async function render(message: Message) {
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(RoomToolChip, { message }))));
  return host;
}
const frame = (el: Element) => el.querySelector(".bg-inset")!;

it.each(["en", "ko"] as const)("shows the update notice as the chat guide with Update as its button in %s", async (locale) => {
  localStorage.setItem("omb-locale", locale);
  mockState = { bots: [], instances: [codex("0.177.0")] };
  const el = await render(notice(CODEX_ASTRA_UPDATE));
  expect(frame(el).textContent).toContain(translate(locale, "chat.codexAstraUpdate"));
  const buttons = el.querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  expect(buttons[0].textContent?.trim()).toBe(translate(locale, "chat.codexAstraUpdateAction"));
  expect(el.querySelector("a, .underline")).toBeNull();
});

/** The PC's own update route; `answer` is what the hidden update ends with. */
function updates(answer: "updated" | "failed", offer: object | null = { installed: "0.177.0", latest: "0.177.3", status: "available" }) {
  const posts: string[] = [];
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json({ update: offer });
    posts.push(url);
    await done;
    return Response.json({ update: { installed: answer === "updated" ? "0.177.3" : "0.177.0", latest: "0.177.3", status: answer } });
  });
  const openEngineInstall = vi.fn(async () => "running" as const);
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall } });
  return { posts, openEngineInstall, finish: () => act(async () => finish()) };
}

it.each(["codex", "work"])("updates Codex once, hidden, from the notice of %s, then shows the ready line", async (id) => {
  const pc = updates("updated");
  const rows = (version: string) => [codex(version), { ...codex(version), instanceId: "work", accountOf: "codex" }];
  mockState = { bots: [], instances: rows("0.177.0") };
  const message = { ...notice(CODEX_ASTRA_UPDATE), tool: { name: CODEX_ASTRA_UPDATE, updateInstanceId: id } };
  const el = await render(message);
  const button = el.querySelector("button")!;
  await act(async () => { button.click(); button.click(); });
  expect(pc.posts).toEqual(["/api/instances/codex/update"]);
  expect(button.disabled).toBe(true);
  expect(button.textContent).toBe(translate("en", "engines.updating"));
  await pc.finish();
  mockState = { bots: [], instances: rows("0.177.3") };
  await render({ ...message });
  expect(el.textContent).toContain("Codex is ready");
  expect(el.querySelector("button")).toBeNull();
  expect(pc.openEngineInstall).not.toHaveBeenCalled();
});

it("frees Update when the update has ended but its own answer never comes", async () => {
  vi.useFakeTimers();
  try {
    let update = { installed: "0.177.0", latest: "0.177.3", status: "available" };
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => init?.method === "POST" ? new Promise(() => {}) : Response.json({ update }));
    Object.assign(window, { ogb: { platform: "win32" } });
    mockState = { bots: [], instances: [codex("0.177.0")] };
    const el = await render(notice(CODEX_ASTRA_UPDATE));
    const button = el.querySelector("button")!;
    await act(async () => button.click());
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(AI_PROGRESS_MS); });
    await tick();
    expect(button.disabled).toBe(true);
    update = { installed: "0.177.3", latest: "0.177.3", status: "updated" };
    await tick();
    expect(button.disabled).toBe(false);
    expect(el.textContent).not.toContain(translate("en", "engines.didntFinish"));
  } finally {
    vi.useRealTimers();
  }
});

it.each(["en", "ko"] as const)("shows no ready line or Update while the updated Codex is signed out, then one ready line once signed in in %s", async (locale) => {
  localStorage.setItem("omb-locale", locale);
  const signedOut = { ...codex("0.177.3"), snapshot: { state: "available" as const, authenticated: false, version: "0.177.3" } };
  mockState = { bots: [], instances: [signedOut] };
  const el = await render(notice(CODEX_ASTRA_UPDATE));
  const ready = translate(locale, "chat.engineReady", { name: "Codex" });
  expect(el.textContent).not.toContain(ready);
  expect(el.querySelector("button")).toBeNull();
  mockState = { bots: [], instances: [codex("0.177.3")] };
  await render(notice(CODEX_ASTRA_UPDATE));
  expect(el.textContent!.split(ready)).toHaveLength(2);
});

it.each(["the update fails", "no update can be read"])("shows one plain line and Update again when %s", async (why) => {
  const pc = updates("failed", why === "the update fails" ? undefined : null);
  mockState = { bots: [], instances: [codex("0.177.0")] };
  const el = await render(notice(CODEX_ASTRA_UPDATE));
  await act(async () => el.querySelector("button")!.click());
  await pc.finish();
  expect(el.querySelectorAll("button")).toHaveLength(1);
  expect(el.querySelector("button")!.textContent?.trim()).toBe("Update");
  expect(el.querySelector("[aria-live] > span")!.textContent).toBe(translate("en", "engines.didntFinish"));
  expect(pc.openEngineInstall).not.toHaveBeenCalled();
});

it.each(["en", "ko"] as const)("shows the rollout fallback in the same guide as the update notice and the model error in %s", async (locale) => {
  localStorage.setItem("omb-locale", locale);
  mockState = { bots: [], instances: [codex("0.177.3")] };
  const fallback = frame(await render(notice(CODEX_ASTRA_FALLBACK))).cloneNode(true) as Element;
  expect(fallback.textContent).toBe(translate(locale, "chat.codexAstraFallback"));
  const update = frame(await render(notice(CODEX_ASTRA_UPDATE)));
  expect(update.className).toBe(fallback.className);
  expect(update.firstElementChild!.innerHTML.replace(/>[^<]*<\/span>$/, "")).toBe(fallback.firstElementChild!.innerHTML.replace(/>[^<]*<\/span>$/, ""));
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(ErrorRow, { botId: "bot", message: "model is unavailable", onRetry: () => {} }))));
  expect(frame(host!).className).toBe(fallback.className);
});
