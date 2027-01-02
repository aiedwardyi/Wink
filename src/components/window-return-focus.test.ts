// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { startFocusRing } from "@/lib/focus-ring";
import { StoreProvider } from "@/state/store";
import { PluginsPanel } from "./PluginsPanel";
import { SettingsModal } from "./SettingsModal";

startFocusRing();
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([
  ["Settings", "terminal", SettingsModal],
  ["Settings", "message box", SettingsModal],
  ["Plugins", "terminal", PluginsPanel],
  ["Plugins", "message box", PluginsPanel],
] as const)("%s opened with the mouse gives the cursor back to the %s", async (_, from, view) => {
  const box = document.body.appendChild(document.createElement("textarea"));
  box.setAttribute("data-orbit-composer", "");
  const terminal = document.body.appendChild(document.createElement("textarea"));
  const button = document.body.appendChild(document.createElement("button"));
  const show = (open: boolean) => act(async () => root.render(createElement(StoreProvider, null, open && createElement(view))));
  await show(false);
  const typing = from === "terminal" ? terminal : box;
  typing.focus();
  await act(async () => button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" })));
  button.focus();
  await show(true);
  expect(document.querySelector('[aria-modal="true"]')?.contains(document.activeElement)).toBe(true);
  await show(false);
  expect(document.activeElement === typing).toBe(true);
});
