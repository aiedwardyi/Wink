// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider, persistPreference } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { EngineConnect } from "./EngineConnect";
import { EngineSetup } from "./EngineSetup";
import { landFold, spyReveal } from "./Fold.test-land";

let roots: Root[] = [];
const refreshSpy = vi.fn(async () => "ok" as const);
let instances: InstanceInfo[] = [];

vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({
      state: { instances },
      dispatch: vi.fn(),
      refreshInstances: refreshSpy,
      instancesVersion: { current: 0 },
    }),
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
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  persistPreference("en");
  instances = missingFleet();
  refreshSpy.mockClear();
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("FL-016: browser Connect an AI Install buttons and Did not answer Retry", () => {
  it("reveals and marks Codex's command (never Claude's first) when commands were hidden", async () => {
    const scrolled = spyReveal();
    try {
      const host = await mount(createElement(EngineConnect, { instances, onRefresh: refreshSpy }));
      const hide = [...host.querySelectorAll("button")].find((b) => b.textContent === "Hide Commands")!;
      await act(async () => hide.click());

      const codexBtn = host.querySelector<HTMLButtonElement>('[data-engine-connect="codex"] button')!;
      await act(async () => codexBtn.click());
      await landFold(host.querySelector("[data-engine-connect-commands]")!);

      const codexCard = host.querySelector('[data-engine-command="codex"]');
      const claudeCard = host.querySelector('[data-engine-command="claude"]');
      expect(codexCard).not.toBeNull();
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]).toBe(codexCard);
      expect(codexCard?.hasAttribute("data-engine-command-marked")).toBe(true);
      expect(claudeCard?.hasAttribute("data-engine-command-marked")).toBe(false);
    } finally {
      scrolled.mockRestore();
    }
  });

  it("scrolls to and marks the clicked AI's command when commands are already open in a browser", async () => {
    const scrolled = spyReveal();
    try {
      const host = await mount(createElement(EngineConnect, { instances, onRefresh: refreshSpy }));
      const codexCard = host.querySelector('[data-engine-command="codex"]');
      const grokCard = host.querySelector('[data-engine-command="grok"]');
      expect(codexCard).not.toBeNull();
      expect(grokCard).not.toBeNull();

      await act(async () => host.querySelector<HTMLButtonElement>('[data-engine-connect="codex"] button')!.click());
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]).toBe(codexCard);
      const firstMark = codexCard?.getAttribute("data-engine-command-marked");
      expect(firstMark).toBeTruthy();

      await act(async () => host.querySelector<HTMLButtonElement>('[data-engine-connect="grok"] button')!.click());
      expect(scrolled).toHaveBeenCalledTimes(2);
      expect(scrolled.mock.contexts[1]).toBe(grokCard);
      expect(grokCard?.hasAttribute("data-engine-command-marked")).toBe(true);
      expect(codexCard?.hasAttribute("data-engine-command-marked")).toBe(false);

      await act(async () => host.querySelector<HTMLButtonElement>('[data-engine-connect="codex"] button')!.click());
      expect(scrolled).toHaveBeenCalledTimes(3);
      expect(scrolled.mock.contexts[2]).toBe(codexCard);
      expect(codexCard?.getAttribute("data-engine-command-marked")).not.toBe(firstMark);
    } finally {
      scrolled.mockRestore();
    }
  });

  it("offers Try Again beside Did not answer in both EngineConnect and EngineSetup", async () => {
    const silent: InstanceInfo = {
      ...instances[1]!,
      snapshot: { state: "unavailable", cliMissing: false, reason: "`codex` did not answer --version" },
    };
    const connectHost = await mount(createElement(EngineConnect, { instances: [silent], onRefresh: refreshSpy }));
    expect(connectHost.textContent).toContain("Did not answer");
    const rowRetry = [...connectHost.querySelectorAll("button")].find((b) => b.textContent === "Try Again");
    expect(rowRetry).toBeDefined();
    await act(async () => rowRetry!.click());
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    const setupHost = await mount(createElement(EngineSetup, { instance: silent }));
    expect(setupHost.textContent).toContain("Did not answer");
    const cardRetry = [...setupHost.querySelectorAll("button")].find((b) => b.textContent === "Try Again");
    expect(cardRetry).toBeDefined();
    await act(async () => cardRetry!.click());
    expect(refreshSpy).toHaveBeenCalledTimes(2);
  });
});
