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
import { EngineRow, EnginesSettings } from "./EnginesSettings";
import { SignInAfterInstall } from "./EngineSetup";

applyLocale("en");

// One sign-in per install that ends well on a Mac, and none from an install that fails.
const ENGINES = [["claude", "claudeAgent", "Claude"], ["codex", "codex", "Codex"], ["grok", "grokAgent", "Grok"],
  ["antigravity", "antigravityAgent", "Gemini (Antigravity)"], ["muse", "museAgent", "Meta Muse"]] as const;
const IDS = ENGINES.map(([id]) => id);
const signedOut = { state: "available", authenticated: false, authChecked: true, version: "1.0" } as const;

const engine = ([instanceId, driverKind, displayName]: readonly [string, string, string]): InstanceInfo => ({
  instanceId, driverKind, displayName, snapshot: { state: "unavailable" }, models: { default: "", options: [] },
  install: { command: { darwin: `install-${instanceId}` }, signInCommand: `${instanceId} login`, login: { args: ["login"] } },
});

let host: HTMLDivElement;
let root: Root;
let finish: ((result: string) => void) | undefined;
let signIns: string[];
const previous = window.ogb;

const flush = async () => {
  for (let index = 0; index < 5; index++) await act(() => new Promise<void>((done) => setTimeout(done, 0)));
};
const show = async (view?: ReactElement) => {
  await act(async () => root.render(createElement(I18nProvider, null, view ?? null, createElement(SignInAfterInstall))));
  await flush();
};
const setEngine = (id: string, snapshot: InstanceInfo["snapshot"]) => {
  state.instances = state.instances.map((row) => row.instanceId === id ? { ...row, snapshot } : row);
};
const row = (id: string) => host.querySelector(`[data-engine-connect="${id}"]`)!;
const end = async (result: string) => {
  const done = finish!;
  finish = undefined;
  await act(async () => done(result));
  await flush();
};
const installFromNoEngines = async (id: string) => {
  await show(createElement(NoEngines));
  await act(async () => row(id).querySelector("button")!.click());
  await flush();
};

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  signIns = [];
  state.instances = ENGINES.map(engine);
  Object.assign(window, { ogb: { platform: "darwin", openEngineInstall: vi.fn(() => new Promise((resolve) => { finish = resolve; })) } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/sign-in") && init?.method === "POST") { signIns.push(String(url)); return Response.json({ url: "https://example.invalid/login" }); }
    if (String(url).startsWith("/api/instances")) return Response.json({ instances: state.instances });
    return Response.json({});
  }));
});

afterEach(async () => {
  if (finish) await act(async () => finish!("installed"));
  finish = undefined;
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  window.ogb = previous;
});

describe("signing in after a Mac install", () => {
  it.each(IDS)("a %s sign-in started while the installer runs takes its place, and Cancel stays canceled", async (id) => {
    await installFromNoEngines(id);
    // The installer has put the CLI in place and the engine's check sees it, but the install has not ended yet.
    setEngine(id, signedOut);
    await show(createElement(NoEngines));
    await act(async () => row(id).querySelector<HTMLButtonElement>("[data-sign-in]")!.click());
    await flush();
    expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
    await end("sign-in");
    const cancel = [...row(id).querySelectorAll("button")].find((node) => node.textContent === "Cancel");
    expect(cancel).toBeDefined();
    await act(async () => cancel!.click());
    await flush();
    expect(signIns).toHaveLength(1);
    expect(row(id).querySelector("[data-sign-in]")).not.toBeNull();
  });

  it.each(IDS)("a %s install that fails starts no sign-in, even once the engine shows up", async (id) => {
    await installFromNoEngines(id);
    setEngine(id, signedOut);
    await show(createElement(NoEngines));
    await end("failed");
    await show(createElement(NoEngines));
    expect(signIns).toEqual([]);
  });

  it.each(IDS)("a failed %s install also drops the sign-in an earlier install was still waiting to start", async (id) => {
    // The first install ends well, but the engine's check has not found it yet.
    await installFromNoEngines(id);
    await end("sign-in");
    // Installed again from Settings, and this time it fails.
    await show(createElement(EngineRow, { instance: state.instances.find((entry) => entry.instanceId === id)! }));
    await act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent === "Install")!.click());
    await flush();
    await end("failed");
    setEngine(id, signedOut);
    await show(createElement(NoEngines));
    expect(signIns).toEqual([]);
  });

  it("signs in the Main account copy once when the install row unmounts before detection", async () => {
    const mainId = "acct_22222222-2222-2222-2222-222222222222";
    const base = { ...state.instances[0]!, accountOf: "claude", accountState: "ready" as const };
    state.instances = [base, { ...base, instanceId: mainId, accountMain: true }, ...state.instances.slice(1)];
    await installFromNoEngines("claude");
    await end("sign-in");
    state.instances = state.instances.map((entry) => entry.accountOf === "claude" ? { ...entry, snapshot: signedOut } : entry);
    await show();
    expect(signIns).toEqual([`/api/instances/${mainId}/sign-in`]);
  });

  // Claude, Codex and Grok keep more than one account; the Main one signs in, on its own status.
  const MULTI = ["claude", "codex", "grok"] as const;
  const ids = (id: string) => ({ main: `acct_main_${id}`, spare: `acct_spare_${id}` });
  const withAccounts = (id: string) => {
    state.instances = state.instances.flatMap((entry) => entry.instanceId !== id ? [entry] : [
      { ...entry, accountOf: id, accountMain: false, accountState: "ready" as const },
      { ...entry, instanceId: ids(id).spare, accountOf: id, accountMain: false, accountState: "ready" as const },
      { ...entry, instanceId: ids(id).main, accountOf: id, accountMain: true, accountState: "ready" as const },
    ]);
  };
  const discover = (id: string, base: boolean, main: boolean) => {
    const auth = (instanceId: string) => instanceId === id ? base : instanceId === ids(id).main ? main : false;
    state.instances = state.instances.map((entry) => (entry.accountOf === id
      ? { ...entry, snapshot: { ...signedOut, authenticated: auth(entry.instanceId) } } : entry));
  };
  const states = MULTI.flatMap((id) => [false, true].flatMap((base) => [false, true].map((main) => [id, base, main] as const)));

  it.each(states)("away from the install row, %s signs in by Main's own status (original signed in %s, Main %s)", async (id, base, main) => {
    withAccounts(id);
    await installFromNoEngines(id);
    await end("sign-in");
    discover(id, base, main);
    await show();
    expect(signIns).toEqual(main ? [] : [`/api/instances/${ids(id).main}/sign-in`]);
  });

  it.each(states)("in setup, %s signs in by Main's own status (original signed in %s, Main %s)", async (id, base, main) => {
    withAccounts(id);
    await installFromNoEngines(id);
    discover(id, base, main);
    state.instances = state.instances.map((entry) => entry.instanceId === id ? { ...entry, pickerSnapshot: { ...signedOut, authenticated: main } } : entry);
    await show(createElement(NoEngines));
    await end("sign-in");
    await show(createElement(NoEngines));
    expect(signIns).toEqual(main ? [] : [`/api/instances/${ids(id).main}/sign-in`]);
  });

  const installFromSettings = async (id: string) => {
    await show(createElement(EnginesSettings));
    await act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent === "More Engines")!.click());
    await flush();
    await act(async () => [...host.querySelector(`[data-engine-row="${id}"]`)!.querySelectorAll("button")].find((node) => node.textContent === "Install")!.click());
    await flush();
  };

  it.each(states.flatMap((row) => ["before", "after"].map((when) => [...row, when] as const)))("in Settings, %s signs in by Main's own status (original signed in %s, Main %s, found %s the install ends)", async (id, base, main, when) => {
    withAccounts(id);
    await installFromSettings(id);
    if (when === "after") await end("sign-in");
    discover(id, base, main);
    await show(createElement(EnginesSettings));
    if (when === "before") {
      expect(host.querySelector(`[data-connection-account="${ids(id).main}"]`)).not.toBeNull();
      expect(signIns).toEqual([]);
      await end("sign-in");
    }
    await show(createElement(EnginesSettings));
    expect(signIns).toEqual(main ? [] : [`/api/instances/${ids(id).main}/sign-in`]);
  });

  it.each(["antigravity", "muse"].flatMap((id) => ["before", "after"].map((when) => [id, when] as const)))("in Settings, %s signs in its one account (found %s the install ends)", async (id, when) => {
    await installFromSettings(id);
    if (when === "after") await end("sign-in");
    setEngine(id, signedOut);
    await show(createElement(EnginesSettings));
    if (when === "before") await end("sign-in");
    await show(createElement(EnginesSettings));
    expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
  });

  it.each(IDS)("in Settings, a %s sign-in started while the installer runs takes its place, and Cancel stays canceled", async (id) => {
    await installFromSettings(id);
    setEngine(id, signedOut);
    await show(createElement(EnginesSettings));
    const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label);
    await act(async () => button("Sign In")!.click());
    await flush();
    expect(signIns).toEqual([`/api/instances/${id}/sign-in`]);
    await end("sign-in");
    expect(button("Cancel")).toBeDefined();
    await act(async () => button("Cancel")!.click());
    await flush();
    expect(signIns).toHaveLength(1);
    expect(button("Sign In")).toBeDefined();
  });

  it.each(IDS)("Settings plays the %s clip until the installer exits, found early or not", async (id) => {
    await installFromSettings(id);
    await act(async () => { await vi.dynamicImportSettled(); });
    const playing = host.querySelector("[data-install-tiles]");
    expect(playing).not.toBeNull();
    if (id !== "antigravity" && id !== "muse") withAccounts(id);
    state.instances = state.instances.map((entry) => entry.instanceId === id || entry.accountOf === id ? { ...entry, snapshot: signedOut } : entry);
    await show(createElement(EnginesSettings));
    expect(host.querySelector("[data-install-tiles]")).toBe(playing);
    expect(playing!.closest("[data-fold]")!.getAttribute("data-fold")).not.toBe("closing");
    await end("sign-in");
  });

  it("in Settings, a failed install found early shows the failure and an Install that runs again", async () => {
    await installFromSettings("codex");
    setEngine("codex", signedOut);
    await show(createElement(EnginesSettings));
    await end("failed");
    await show(createElement(EnginesSettings));
    const engineRow = host.querySelector('[data-engine-row="codex"]');
    expect(engineRow?.textContent).toContain("Install failed");
    const again = [...engineRow!.querySelectorAll("button")].find((node) => node.textContent === "Install" && !node.disabled);
    expect(again).toBeDefined();
    await act(async () => again!.click());
    expect(window.ogb!.openEngineInstall).toHaveBeenCalledTimes(2);
    expect(signIns).toEqual([]);
  });
});
