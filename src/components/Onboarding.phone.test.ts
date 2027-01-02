// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider, persistPreference, translate } from "@/lib/i18n";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import type { InstanceInfo } from "@/state/store";
import { Onboarding } from "./Onboarding";
import { NoEngines } from "./NoEngines";
import { EngineConnect } from "./EngineConnect";
import { inStore, stubSetupFetch } from "./Onboarding.test-store";

let roots: Root[] = [];
let instances: InstanceInfo[] = [];
const dispatched: unknown[] = [];
const refreshSpy = vi.fn(async () => "ok" as const);

vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => {
      try {
        return actual.useStore();
      } catch {
        return {
          state: { instances, createBotOpen: false },
          dispatch: (action: unknown) => { dispatched.push(action); },
          refreshInstances: refreshSpy,
          instancesVersion: { current: 0 },
        };
      }
    },
  };
});

function missingFleet(): InstanceInfo[] {
  return [
    ["claude", "claudeAgent", "Claude", "irm https://claude.ai/install.ps1 | iex"],
    ["codex", "codex", "Codex", "npm install -g @openai/codex"],
    ["grok", "grokAgent", "Grok", "irm https://x.ai/cli/install.ps1 | iex"],
  ].map(([instanceId, driverKind, displayName, win32]) => ({
    instanceId,
    driverKind,
    displayName,
    models: { default: "", options: [] },
    snapshot: { state: "unavailable", reason: "CLI not found", cliMissing: true },
    install: { command: { win32 }, signInCommand: `${instanceId} login`, docsUrl: `https://example.com/${instanceId}` },
  }));
}

function setPhoneViewport() {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const matches = query === PHONE_QUERY || query === "(pointer: coarse)";
    return Object.defineProperty(matchMedia(query), "matches", { value: matches });
  });
}

async function mount(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(createElement(I18nProvider, null, node)));
  return host;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(window, { ogb: undefined });
  persistPreference("en");
  instances = missingFleet();
  dispatched.length = 0;
  refreshSpy.mockClear();
  setPhoneViewport();
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("FL-006: phone setup when no AI is connected on the PC", () => {
  it.each([
    ["en", "Set one up in Wink on your PC."],
    ["ko", "PC의 Wink에서 설정하세요."],
  ] as const)("shows PC instructions with zero Windows commands on phone (%s)", async (locale, pcLine) => {
    persistPreference(locale);
    stubSetupFetch(async (url) => Response.json(url.startsWith("/api/bots") ? { bots: [] } : { instances }));
    const host = await mount(inStore(createElement(Onboarding, { onDone: vi.fn() })));
    const connectLabel = translate(locale, "noEngines.title");
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent === connectLabel);
    expect(btn).toBeDefined();
    await act(async () => btn!.click());
    expect(host.textContent).toContain(pcLine);
    expect(host.textContent).not.toContain("irm https://claude.ai/install.ps1");
    expect(host.textContent).not.toContain("npm install -g @openai/codex");
    expect(host.querySelector("[data-engine-connect-commands]")).toBeNull();
  });

  it("advances automatically on phone once an AI is connected on the PC", async () => {
    vi.useFakeTimers();
    let current = missingFleet();
    stubSetupFetch(async (url) => Response.json(url.startsWith("/api/bots") ? { bots: [] } : { instances: current }));
    const onDone = vi.fn();
    const host = await mount(inStore(createElement(Onboarding, { onDone })));
    const connectBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Connect an AI")!;
    await act(async () => connectBtn.click());
    expect(host.textContent).toContain("Set one up in Wink on your PC.");

    // PC connects Claude without the phone tapping anything.
    current = current.map((row) => row.instanceId === "claude"
      ? { ...row, snapshot: { state: "available", authenticated: true, version: "2.1.0" } }
      : row);
    await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
    expect(host.textContent).toContain("You're all set");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("Skip on phone leads to NoEngines with working Try Again and Settings buttons (no dead end)", async () => {
    stubSetupFetch(async (url) => Response.json(url.startsWith("/api/bots") ? { bots: [] } : { instances }));
    const onDone = vi.fn();
    const onboardingHost = await mount(inStore(createElement(Onboarding, { onDone })));
    await act(async () => [...onboardingHost.querySelectorAll("button")].find((b) => b.textContent === "Connect an AI")!.click());
    await act(async () => [...onboardingHost.querySelectorAll("button")].find((b) => b.textContent === "Skip for now")!.click());
    expect(onDone).toHaveBeenCalledOnce();

    const noEnginesHost = await mount(createElement(NoEngines));
    const buttons = [...noEnginesHost.querySelectorAll("button")];
    const retry = buttons.find((b) => b.textContent === "Try Again");
    const settings = buttons.find((b) => b.textContent === "Settings");
    expect(retry, "Try Again button on phone NoEngines").toBeDefined();
    expect(settings, "Settings button on phone NoEngines").toBeDefined();
    await act(async () => retry!.click());
    expect(refreshSpy).toHaveBeenCalledOnce();
    await act(async () => settings!.click());
    expect(dispatched).toContainEqual({ type: "toggleAppSettings", open: true });
  });

  it("never shows Windows install commands inside EngineConnect on a phone even when one AI is installed", async () => {
    const mixed = missingFleet().map((row) => row.instanceId === "claude"
      ? { ...row, snapshot: { state: "available" as const, authenticated: false } }
      : row);
    const host = await mount(createElement(EngineConnect, { instances: mixed, onRefresh: vi.fn() }));
    expect(host.textContent).not.toContain("npm install -g @openai/codex");
    expect(host.querySelector("[data-engine-connect-commands]")).toBeNull();
  });
});
