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
  return { ...actual, useStore: () => ({ state: mockState, dispatch: () => {}, refreshInstances: () => {} }) };
});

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

it("calls the install bridge once, keeps Update disabled with the install state, then the ready line", async () => {
  const openEngineInstall = vi.fn(async () => "running" as const);
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall } });
  mockState = { bots: [], instances: [codex("0.177.0")] };
  const el = await render(notice(CODEX_ASTRA_UPDATE));
  const button = el.querySelector("button")!;
  await act(async () => { button.click(); button.click(); });
  expect(openEngineInstall).toHaveBeenCalledTimes(1);
  expect(openEngineInstall).toHaveBeenCalledWith("codex", true);
  expect(button.disabled).toBe(true);
  expect(button.textContent).toBe(translate("en", "engine.terminalOpened"));
  mockState = { bots: [], instances: [codex("0.177.3")] };
  await render(notice(CODEX_ASTRA_UPDATE));
  expect(el.textContent).toContain("Codex is ready");
  expect(el.querySelector("button")).toBeNull();
  expect(openEngineInstall).toHaveBeenCalledTimes(1);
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

it("shows one plain line and Update again when the install fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const openEngineInstall = vi.fn(async () => { throw new Error("install failed"); });
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall, openInstallTerminal: async () => { throw new Error("no terminal"); } } });
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("blocked"));
  mockState = { bots: [], instances: [codex("0.177.0")] };
  const el = await render(notice(CODEX_ASTRA_UPDATE));
  await act(async () => el.querySelector("button")!.click());
  expect(openEngineInstall).toHaveBeenCalledTimes(1);
  expect(el.querySelectorAll("button")).toHaveLength(1);
  expect(el.querySelector("button")!.textContent?.trim()).toBe("Update");
  expect(el.querySelector("[aria-live] > span")!.textContent).toBe(translate("en", "engines.didntFinish"));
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
