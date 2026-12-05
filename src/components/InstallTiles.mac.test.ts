import "./ProfileFields.test-dom.ts";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

const { state, refreshInstances, dispatch } = vi.hoisted(() => ({
  state: { instances: [] as InstanceInfo[] },
  refreshInstances: vi.fn(async () => undefined),
  dispatch: vi.fn(),
}));

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state, refreshInstances, dispatch }),
  useOptionalStoreDispatch: () => dispatch,
}));

import { NoEngines } from "./NoEngines";
import { EngineSetup } from "./EngineSetup";
import { EngineRow } from "./EnginesSettings";

applyLocale("en");

const ENGINES = [["claude", "claudeAgent", "Claude"], ["codex", "codex", "Codex"], ["grok", "grokAgent", "Grok"],
  ["antigravity", "antigravityAgent", "Gemini (Antigravity)"], ["muse", "museAgent", "Meta Muse"]] as const;

const engine = ([instanceId, driverKind, displayName]: readonly [string, string, string], platform: string): InstanceInfo => ({
  instanceId, driverKind, displayName, snapshot: { state: "unavailable" }, models: { default: "", options: [] },
  // Every built-in engine has a docs link, as the drivers set it.
  install: { command: { [platform]: `install-${instanceId}` }, signInCommand: `${instanceId} login`, docsUrl: `https://example.com/${instanceId}` },
});

// Every place an engine installs from, outside onboarding: the screen with no engine yet,
// the setup card in the pickers and chat, and Settings > Engines.
const SURFACES: Record<string, (row: InstanceInfo, host: HTMLElement) => { view: ReactElement; button: () => HTMLButtonElement }> = {
  "no engines": (row, host) => ({ view: createElement(NoEngines), button: () => host.querySelector(`[data-engine-connect="${row.instanceId}"] button`)! }),
  "setup card": (row, host) => ({ view: createElement(EngineSetup, { instance: row }), button: () => [...host.querySelectorAll("button")].find((node) => /Install/.test(node.textContent!))! }),
  settings: (row, host) => ({ view: createElement(EngineRow, { instance: row }), button: () => [...host.querySelectorAll("button")].find((node) => node.textContent === "Install")! }),
};

let host: HTMLDivElement;
let root: Root;
let finish: (result: string) => void;
const previous = window.ogb;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
});

afterEach(async () => {
  await act(async () => { finish?.("installed"); });
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  window.ogb = previous;
});

const install = async (surface: string, platform: string, id: string) => {
  const row = engine(ENGINES.find(([instanceId]) => instanceId === id)!, platform);
  state.instances = ENGINES.map((entry) => entry[0] === id ? row : engine(entry, platform));
  Object.assign(window, { ogb: { platform, openEngineInstall: vi.fn(() => new Promise((resolve) => { finish = resolve; })), openEngineSignIn: vi.fn(async () => "running") } });
  const { view, button } = SURFACES[surface]!(row, host);
  await act(async () => root.render(createElement(I18nProvider, null, view)));
  await act(async () => button().click());
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(window.ogb!.openEngineInstall).toHaveBeenCalledTimes(1);
};

const tiles = () => host.querySelector("[data-install-tiles]");

describe("the install clips on a Mac", () => {
  it.each(Object.keys(SURFACES).flatMap((surface) => ENGINES.map(([id]) => [surface, id])))("play on the %s while %s installs, until it ends", async (surface, id) => {
    await install(surface, "darwin", id);
    expect(tiles()).not.toBeNull();
    expect(tiles()!.closest("[data-fold]")!.getAttribute("data-fold")).not.toBe("closing");
    await act(async () => finish("installed"));
    expect(tiles()?.closest("[data-fold]")?.getAttribute("data-fold") ?? "gone").not.toBe("open");
  });

  it.each(ENGINES.map(([id]) => id))("play on the %s setup card until it ends, found early or not", async (id) => {
    await install("setup card", "darwin", id);
    const playing = tiles();
    const found = { ...state.instances.find((row) => row.instanceId === id)!, snapshot: { state: "available" as const, authenticated: false } };
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineSetup, { instance: found }))));
    expect(tiles()).toBe(playing);
    expect(playing!.closest("[data-fold]")!.getAttribute("data-fold")).not.toBe("closing");
    await act(async () => finish("installed"));
    expect(tiles()?.closest("[data-fold]")?.getAttribute("data-fold") ?? "gone").not.toBe("open");
  });

  it.each(Object.keys(SURFACES))("leave the Windows %s as it was", async (surface) => {
    await install(surface, "win32", "claude");
    expect(tiles()).toBeNull();
  });
});

// A download that fails or runs out of time ends the same way: "failed", and Wink can try again.
describe("a failed install on a Mac", () => {
  it.each(ENGINES.map(([id]) => id))("keeps the %s row in Settings on its failure and its own Install", async (id) => {
    await install("settings", "darwin", id);
    await act(async () => finish("failed"));
    expect(host.textContent).toContain("Install failed. Try again, or install it from a terminal.");
    expect([...host.querySelectorAll("a")].some((node) => node.textContent === "Install")).toBe(false);
    await act(async () => SURFACES.settings!(state.instances.find((row) => row.instanceId === id)!, host).button().click());
    expect(window.ogb!.openEngineInstall).toHaveBeenCalledTimes(2);
  });

  it.each(ENGINES.map(([id]) => id))("keeps the %s setup card on its failure and its own Install", async (id) => {
    await install("setup card", "darwin", id);
    await act(async () => finish("failed"));
    expect(host.textContent).toContain("Install failed. Try again, or install it from a terminal.");
    expect(SURFACES["setup card"]!(state.instances.find((row) => row.instanceId === id)!, host).button()).toBeDefined();
  });
});
