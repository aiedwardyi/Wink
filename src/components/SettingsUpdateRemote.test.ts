// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider } from "@/lib/i18n";

const { devices } = vi.hoisted(() => ({
  devices: [{ deviceId: "a", name: "Studio PC", host: "a.wink.test", current: true, offline: false }],
}));

vi.mock("@/lib/updater", async (original) => ({
  ...(await original<typeof import("@/lib/updater")>()),
  useUpdaterState: () => ({ status: "downloaded", version: "2.0.0" }),
}));
vi.mock("./DeviceSwitcher", async (original) => ({
  ...(await original<typeof import("./DeviceSwitcher")>()),
  useDevices: () => [devices, async () => undefined, true] as const,
}));

import * as stats from "@/lib/usage-stats";
import { UpdatesRow } from "./SettingsModal";

applyLocale("en");

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete window.ogb;
});

const render = () => act(async () => root.render(createElement(I18nProvider, null, createElement(UpdatesRow))));

it("names the PC that restarts when a phone installs the update", async () => {
  await render();
  expect(host.querySelector("button")!.textContent).toBe("Restart Wink on Studio PC");
});

it("keeps the plain label on the PC itself", async () => {
  Object.defineProperty(window, "ogb", { value: { updater: { check: async () => undefined, download: async () => undefined, install: async () => undefined, onState: () => () => {} } }, configurable: true });
  await render();
  expect(host.querySelector("button")!.textContent).toBe("Restart and Install");
  const press = vi.spyOn(stats, "trackButton");
  await act(async () => host.querySelector("button")!.click());
  expect(press).toHaveBeenCalledExactlyOnceWith("update-install", "2.0.0");
  press.mockRestore();
});
