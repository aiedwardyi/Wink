// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";

import { applyLocale, I18nProvider } from "@/lib/i18n";
import type { UpdaterState } from "@/lib/updater";

import { UpdateBanner } from "./UpdateBanner";

afterEach(() => {
  Reflect.deleteProperty(window, "ogb");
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
