// @vitest-environment happy-dom
// Connections never reads usage: the Gemini row looks the same in every login mode whether or not a usage
// report is held, so showing or clearing Gemini's bars cannot move it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { persistPreference, I18nProvider } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

const { state, request, refreshInstances } = vi.hoisted(() => ({
  state: { bots: [{ modelSelection: { instanceId: "gemini" } }], instances: [] as InstanceInfo[] },
  request: vi.fn(),
  refreshInstances: vi.fn(async () => {}),
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: request,
  useStore: () => ({ state, dispatch: vi.fn(), refreshInstances }),
}));
import { EnginesSettings } from "./EnginesSettings";

let root: Root;
let host: HTMLDivElement;
const report = { observedAt: new Date(0).toISOString(), ageMs: 0, windows: [{ id: "five_hour", usedPercent: 30, resetsAt: null }, { id: "seven_day", usedPercent: 9, resetsAt: null }] };
const MODES = {
  plan: { state: "available", authChecked: true, authenticated: true, account: "person@example.test" },
  "API key": { state: "available", authChecked: true, authenticated: true },
  "ADC / Cloud": { state: "available", authChecked: true, authenticated: true, account: "service@project.example.test" },
  "signed out": { state: "available", authChecked: true, authenticated: false },
} satisfies Record<string, InstanceInfo["snapshot"]>;

const connections = async (snapshot: InstanceInfo["snapshot"], rateLimits: InstanceInfo["rateLimits"]) => {
  state.instances = [{
    instanceId: "gemini", driverKind: "antigravityAgent", displayName: "Gemini", snapshot, rateLimits,
    models: { default: "gemini-4-neon", options: [] },
  } as InstanceInfo];
  await act(async () => root.render(createElement(I18nProvider, null, createElement(EnginesSettings))));
  return host.innerHTML;
};

beforeEach(() => {
  persistPreference("en");
  vi.stubGlobal("ogb", undefined);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  request.mockReset().mockImplementation(async (path: string) => path === "/api/accounts" ? { accounts: [] } : {});
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(Object.entries(MODES))("the Gemini Connections row is the same with or without a usage report: %s", async (_mode, snapshot) => {
  const held = await connections(snapshot, report);
  const none = await connections(snapshot, undefined);
  expect(held).toContain("Gemini");
  expect(held).toBe(none);
});

it("the four login modes still read differently from one another", async () => {
  const rows = new Set<string>();
  for (const snapshot of Object.values(MODES)) rows.add(await connections(snapshot, undefined));
  expect(rows.size).toBeGreaterThan(1);
});

it("keeps the failed result when a check started before the update finishes late", async () => {
  vi.stubGlobal("ogb", { platform: "win32" });
  const offer = { installed: "1.5.1", latest: "1.5.10", status: "available" };
  request.mockResolvedValueOnce({ update: offer });
  await connections({ ...MODES.plan, version: "1.5.1" }, undefined);
  let finish!: () => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ update: offer }); }));
  await connections({ ...MODES.plan, version: "1.5.2" }, undefined);
  request.mockResolvedValueOnce({ update: { ...offer, status: "failed" } });
  await act(async () => host.querySelector<HTMLButtonElement>("[data-engine-head] button[aria-label^='Update ']")!.click());
  expect(host.textContent).toContain("The update didn't finish.");
  await act(async () => finish());
  expect(host.textContent).toContain("The update didn't finish.");
});

it("keeps a verified label only for an exact version match", async () => {
  vi.stubGlobal("ogb", { platform: "win32" });
  request.mockResolvedValueOnce({ update: { installed: "1.5.1", latest: "1.5.1", status: "updated" } });
  await connections({ ...MODES.plan, version: "1.5.0" }, undefined);
  request.mockResolvedValueOnce({ update: null });
  await connections({ ...MODES.plan, version: "tool v1.5.1" }, undefined);
  expect(host.querySelector("[data-engine-head] [role=status]")?.textContent).toBe("v1.5.1");
  request.mockResolvedValueOnce({ update: null });
  await connections({ ...MODES.plan, version: "tool v1.5.10" }, undefined);
  expect(host.querySelector("[data-engine-head] [role=status]")?.textContent).not.toBe("v1.5.1");
});

it("offers a desktop update only for a newer CLI and replaces it with the verified version", async () => {
  vi.stubGlobal("ogb", { platform: "win32" });
  const offer = { installed: "1.5.1", latest: "1.5.10", status: "available" };
  const path = "/api/instances/gemini/update";
  const button = () => host.querySelector<HTMLButtonElement>('[aria-label="Update Gemini to 1.5.10"]');
  request.mockResolvedValueOnce({ update: null });
  await connections({ ...MODES.plan, version: "1.5.10" }, undefined);
  expect(button()).toBeNull();
  request.mockResolvedValueOnce({ update: offer });
  await connections({ ...MODES.plan, version: "1.5.1" }, undefined);
  expect(button()?.closest("[data-engine-head]")).toBeTruthy();
  refreshInstances.mockClear();
  request.mockResolvedValueOnce({ update: { ...offer, status: "failed" } });
  await act(async () => button()!.click());
  expect(host.textContent).toContain("The update didn't finish.");
  expect(host.textContent).not.toContain("In use");
  refreshInstances.mockClear();
  request.mockResolvedValueOnce({ update: { ...offer, status: "updated", installed: offer.latest } });
  await act(async () => button()!.click());
  expect(request).toHaveBeenLastCalledWith(path, { method: "POST" });
  expect(refreshInstances).toHaveBeenCalledWith(true);
  expect(button()).toBeNull();
  expect(host.textContent).toContain("v1.5.10");
});
