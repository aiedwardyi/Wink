// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import * as stats from "@/lib/usage-stats";
import { resetAiUpdates } from "@/lib/ai-updates";

import { applyLocale, I18nProvider } from "@/lib/i18n";
import type { UpdaterState } from "@/lib/updater";

import { UpdateBanner } from "./UpdateBanner";

afterEach(() => {
  vi.restoreAllMocks();
  resetAiUpdates();
  Reflect.deleteProperty(window, "ogb");
});

it.each(["dismiss", "later", "install"])("records the correct update control for %s", async (control) => {
  applyLocale("en");
  const button = vi.spyOn(stats, "trackButton");
  const state: UpdaterState = { status: "downloaded", version: "1.0.320" };
  const updater = { install: vi.fn(), onState: (cb: (s: UpdaterState) => void) => { cb(state); return () => {}; } };
  Object.defineProperty(window, "ogb", { value: { updater }, configurable: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdateBanner))));
    const buttons = [...host.querySelectorAll("button")];
    const target = control === "dismiss" ? buttons.find((item) => item.title)
      : buttons.find((item) => item.textContent?.includes(control === "install" ? "Restart" : "Later"));
    await act(async () => target!.click());
    if (control === "dismiss") expect(button).not.toHaveBeenCalled();
    else expect(button.mock.calls.map(([name]) => name)).toEqual(["update-" + control]);
  } finally { await act(async () => root.unmount()); }
});

it("leads the update card with the Wink logo, not a sparkle", async () => {
  applyLocale("en");
  const state: UpdaterState = { status: "available", version: "1.0.320" };
  const updater = { check: async () => {}, download: async () => {}, install: async () => {}, onState: (cb: (s: UpdaterState) => void) => { cb(state); return () => {}; } };
  Object.defineProperty(window, "ogb", { value: { updater }, configurable: true, writable: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdateBanner))));
  const card = host.firstElementChild!.firstElementChild!;
  expect(card.firstElementChild!.getAttribute("src")).toBe("/app-icon.svg?v=2");
  expect(host.querySelector(".lucide-sparkles")).toBeNull();
  await act(async () => root.unmount());
});
