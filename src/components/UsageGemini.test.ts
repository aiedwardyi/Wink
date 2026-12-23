// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UsageBoard } from "@/lib/usage-board";
import { usageBoardFixture, usageBoardNow } from "@/lib/usage-board.fixture";

const h = vi.hoisted(() => ({ board: null as UsageBoard | null }));
vi.mock("@/state/store", () => ({
  api: vi.fn(async () => ({})),
  useStore: () => ({ state: { instances: [], bots: [], terminalPanes: {} }, dispatch: vi.fn(), refreshInstances: async () => {} }),
}));
vi.mock("@/lib/use-usage-board", () => ({ useUsageBoard: () => ({ board: h.board, status: "ready", pending: {}, failed: new Set() }) }));
import { checkAiUpdate, resetAiUpdates } from "@/lib/ai-updates";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { api, type InstanceInfo } from "@/state/store";
import { UsageDesk } from "./UsageDesk";
import { ChatPlanMeters } from "./ChatPlanMeters";

let host: HTMLDivElement;
let root: Root;
const render = async (node = createElement(UsageDesk)) => {
  await act(async () => root.render(createElement(I18nProvider, null, node)));
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: usageBoardNow });
  localStorage.clear();
  h.board = structuredClone(usageBoardFixture);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["en", "ko"] as const)("shows a signed-in Gemini account without quota windows in Usage, never in chat, in %s", async (locale) => {
  persistPreference(locale);
  const gemini = h.board!.engines.find((engine) => engine.engine === "gemini")!;
  gemini.accounts.forEach((account) => { account.windows = []; });
  await render();
  expect(host.querySelector('[data-usage-engine="gemini"] [data-account-row="gemini"]')).not.toBeNull();
  expect(host.querySelector('[data-usage-engine="gemini"] [data-cells]')).toBeNull();
  await act(async () => localStorage.setItem("openmausbot.usageFolds.v1", JSON.stringify({ gemini: true })));
  await act(async () => root.unmount());
  root = createRoot(host);
  await render();
  expect(host.querySelector('[data-usage-engine="gemini"] [data-engine-summary]')?.textContent).toBe(locale === "en" ? "No usage yet" : "아직 사용량 없음");
  await act(async () => root.render(createElement(I18nProvider, null, createElement(ChatPlanMeters, {
    windows: [], driverKind: "antigravityAgent", instanceId: "gemini", now: usageBoardNow, onOpenUsage: () => {},
  }))));
  expect(host.querySelector("[data-usage-meter], [data-usage-quick]")).toBeNull();
});

it.each(["en", "ko"] as const)("shows real Gemini quota bars in rows and folded headers in %s", async (locale) => {
  persistPreference(locale);
  await render();
  const section = host.querySelector('[data-usage-engine="gemini"]')!;
  expect(section).not.toBeNull();
  expect(section.querySelectorAll("[data-cells]")).toHaveLength(1);
  expect(section.querySelector("[data-left]")?.textContent).toContain("82%");
  await act(async () => section.querySelector<HTMLButtonElement>("[data-engine-fold]")!.click());
  expect(section.querySelectorAll("[data-engine-summary] [data-cells]")).toHaveLength(1);
  expect(section.querySelector("[data-engine-summary] [data-left]")?.textContent).toContain("82%");
});

it("shows an unread Gemini account beside one with quota, with no bars", async () => {
  const gemini = h.board!.engines.find((engine) => engine.engine === "gemini")!;
  gemini.accounts.push({ ...gemini.accounts[0]!, id: "gemini-plan", main: false });
  gemini.accounts[0]!.windows = [];
  await render();
  expect(host.querySelector('[data-account-row="gemini"]')).not.toBeNull();
  expect(host.querySelector('[data-account-row="gemini"] [data-cells]')).toBeNull();
  expect(host.querySelector('[data-account-row="gemini-plan"] [data-cells]')).not.toBeNull();
});

it.each([["signed-out", true], ["signed-out", false], ["cli-missing", true], ["unknown", true]] as const)("a Gemini account with sign-in %s and a held reading %s: signed out shows only that", async (signIn, held) => {
  const gemini = h.board!.engines.find((engine) => engine.engine === "gemini")!;
  expect(gemini.accounts[0]!.windows.length).toBeGreaterThan(0);
  gemini.accounts[0]!.signIn = signIn;
  if (!held) gemini.accounts[0]!.windows = [];
  await render();
  const section = host.querySelector('[data-usage-engine="gemini"]');
  expect(section).not.toBeNull();
  // A confirmed sign-out never shows the stale reading; an unconfirmed state keeps the last real one, as on base.
  if (signIn !== "signed-out") return;
  expect(section!.querySelector("[data-cells]")).toBeNull();
  expect(host.textContent).not.toContain("82%");
  expect(section!.querySelector('[data-account-row="gemini"]')?.textContent).toContain("Not signed in");
});

it("shows Gemini's Update button in Usage for an Antigravity update and posts to that AI", async () => {
  resetAiUpdates();
  Object.defineProperty(window, "ogb", { value: { platform: "win32" }, configurable: true });
  // SAFETY: the update check and Usage button read only these fields.
  const gemini = { instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini", snapshot: { state: "available", version: "1.5.29" } } as InstanceInfo;
  const calls: { path: string; method?: string }[] = [];
  vi.mocked(api).mockImplementation((async (path: string, init?: RequestInit) => {
    calls.push({ path, method: init?.method });
    if (!path.includes("/update")) return {};
    return { update: init?.method === "POST"
      ? { status: "updated", installed: "1.5.30", latest: "1.5.30" }
      : { status: "available", installed: "1.5.29", latest: "1.5.30" } };
  }) as typeof api);
  await act(async () => { await checkAiUpdate(gemini); });
  await render();
  const slot = host.querySelector('[data-usage-engine="gemini"] [data-usage-update]');
  expect(slot).not.toBeNull();
  const button = slot!.querySelector<HTMLButtonElement>("button")!;
  expect(button.title).toBe("Update Gemini to 1.5.30");
  await act(async () => button.click());
  await act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
  expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/instances/antigravity/update"]);
  expect(slot!.textContent).toContain("v1.5.30");
  resetAiUpdates();
  Reflect.deleteProperty(window, "ogb");
});
