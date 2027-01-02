// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { usageBoardFixture } from "@/lib/usage-board.fixture";
import type { InstanceInfo } from "@/state/store";
import { usageInstances } from "@/state/usage-instances";

const { mockState, mockApi, settle, pendingPaths } = vi.hoisted(() => {
  const pending: { path: string; resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
  const state: { instances: InstanceInfo[]; bots: never[]; appSettingsSection: string; config: unknown } = {
    instances: [], bots: [], appSettingsSection: "account", config: null,
  };
  return {
    mockState: state,
    mockApi: vi.fn((path: string): Promise<unknown> => {
      if (path === "/api/accounts") return Promise.resolve({ accounts: [] });
      if (path.startsWith("/api/usage/board")) return new Promise(() => {});
      return new Promise((resolve, reject) => pending.push({ path, resolve, reject }));
    }),
    pendingPaths: () => pending.map(entry => entry.path),
    settle: (path: string, outcome: "ok" | "fail" | Record<string, unknown>, latest = false) => {
      const matches = (entry: { path: string }) => entry.path === path;
      const index = latest ? pending.findLastIndex(matches) : pending.findIndex(matches);
      if (index === -1) return;
      const [entry] = pending.splice(index, 1);
      if (outcome === "fail") return entry?.reject(new Error("offline"));
      if (typeof outcome === "object") return entry?.resolve(outcome);
      const observedAt = new Date().toISOString();
      const id = path.split("/").pop()!;
      entry?.resolve({ report: { windows: [{ id: "five_hour", usedPercent: 10, resetsAt: Date.now() + 3_600_000 }], observedAt, ageMs: 0 }, instanceId: id });
    },
  };
});

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    api: mockApi,
    useStore: () => ({
      state: mockState,
      dispatch: (action: { type: string; instanceId: string; report: NonNullable<InstanceInfo["rateLimits"]> }) => {
        mockState.instances = mockState.instances.map((instance) => instance.instanceId === action.instanceId
          ? { ...instance, rateLimits: action.report } : instance);
      },
    }),
  };
});

import { UsageSection } from "./UsageSection";
import { SettingsModal } from "./SettingsModal";
import { UsageQuickView } from "./UsageQuickView";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const freshReading = () => reading(new Date(Date.now() - 10_000).toISOString());
const reading = (observedAt: string, usedPercent = 90, ageMs = Date.now() - Date.parse(observedAt)) => ({
  observedAt, ageMs,
  windows: [{ id: "five_hour", usedPercent, resetsAt: Date.now() + 3_600_000 }],
});
const engine = (instanceId: string, driverKind: string, displayName: string, extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId, driverKind, displayName,
  snapshot: { state: "available", authenticated: true },
  models: { default: "default", options: [] },
  capabilities: { rateLimits: true },
  ...extra,
});

let tests = 0;
const suiteStart = Date.now();

describe("Usage auto refresh", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const open = (node: ReactElement = createElement(UsageSection)) => act(async () => root.render(createElement(I18nProvider, null, node)));
  const refreshed = () => mockApi.mock.calls.map(([path]) => path).filter((path) => /^\/api\/usage\/(refresh|check)\//.test(path)).sort();
  const settleAll = () => act(async () => { settle("/api/usage/refresh/claude", "ok"); settle("/api/usage/refresh/grok", "ok"); });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(suiteStart + ++tests * 24 * 3_600_000);
    vi.spyOn(performance, "now").mockImplementation(() => Date.now() - suiteStart);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockApi.mockClear();
    mockState.instances = [
      engine("claude", "claudeAgent", "Claude", { rateLimits: reading(minutesAgo(6)) }),
      engine("codex", "codex", "Codex", { rateLimits: freshReading() }),
      engine("grok", "grokAgent", "Grok"),
      engine("muse", "museAgent", "Meta Muse", { rateLimits: reading(minutesAgo(24 * 60)) }),
    ];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => { for (const path of pendingPaths()) settle(path, "ok"); });
    await act(async () => root.unmount());
    host.remove();
    mockState.appSettingsSection = "account";
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("refreshes stale readings on open and skips a fresh reading", async () => {
    await open();
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/grok"]);
  });

  it.each(["Usage page", "quick view"])("shows a managed account reset on the %s with the viewer clock 60 s ahead", async (surface) => {
    const id = "acct_managed_claude";
    const path = `/api/usage/refresh/${id}`;
    const board = structuredClone(usageBoardFixture);
    const view = board.engines[0]!;
    const account = view.accounts[0]!;
    account.id = id;
    mockState.instances = [engine(id, "claudeAgent", "Claude", {
      accountState: "ready", rateLimits: reading(minutesAgo(1), 100, 0),
    })];
    const anchor = host.appendChild(document.createElement("button"));
    await open(surface === "Usage page" ? createElement(UsageSection) : createElement(UsageQuickView, {
      engine: view, account, board, state: { board, status: "ready", pending: {}, failed: new Set<string>() },
      anchor: { current: anchor }, onClose: () => {},
    }));

    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(refreshed()).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(refreshed()).toEqual([path]);
    await act(async () => { settle(path, { report: reading(minutesAgo(1), 12, 0) }); });
    expect(mockState.instances[0]?.rateLimits?.windows[0]?.usedPercent).toBe(12);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(refreshed()).toEqual([path, path]);
  });

  it.each([true, false])("keeps a running read and its cooldown when the same login reopens (ok=%s)", async ok => {
    const path = "/api/usage/refresh/claude";
    mockState.instances = [engine("claude", "claudeAgent", "Claude")];
    await open();
    await open(createElement("div"));
    await open();
    await act(async () => {
      settle(path, ok ? { status: "fresh", report: freshReading() } : { error: "offline", retryInMs: 600_000 });
      await vi.advanceTimersByTimeAsync(0);
    });
    if (ok) expect(mockState.instances[0].rateLimits).toBeDefined();
    expect(refreshed()).toEqual([path]);
  });

  it("uses the remaining age when the host returns a still-fresh cached reading", async () => {
    const path = "/api/usage/refresh/claude";
    mockState.instances = [engine("claude", "claudeAgent", "Claude")];
    await open();
    await act(async () => { settle(path, { status: "retained", report: reading(minutesAgo(1), 90, 29_990) }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(9); });
    expect(refreshed()).toEqual([path]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(refreshed()).toEqual([path, path]);
  });

  it("refetches a stale live reading and skips a backed-off row while Usage stays open", async () => {
    const codex = "/api/usage/refresh/codex";
    const grok = "/api/usage/refresh/grok";
    const previous = reading(minutesAgo(6), 83);
    mockState.instances = [
      engine("codex", "codex", "Codex", { rateLimits: reading(minutesAgo(0), 90) }),
      engine("grok", "grokAgent", "Grok", { rateLimits: previous }),
    ];

    await open();
    expect(refreshed()).toEqual([grok]);
    await act(async () => { settle(grok, { status: "retained", report: previous, retryInMs: 10 * 60_000 }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(refreshed()).toEqual([codex, grok]);
    await act(async () => { settle(codex, { report: reading(minutesAgo(0), 12) }); });
    expect(mockState.instances[0]?.rateLimits?.windows[0]?.usedPercent).toBe(12);
    expect(mockState.instances[1]?.rateLimits).toEqual(previous);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("starts nothing twice while a refresh runs or while its report is fresh", async () => {
    await open();
    await open(createElement("div", null, createElement(UsageSection), createElement(UsageSection)));
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/grok"]);
    await settleAll();
    await act(async () => root.unmount());
    root = createRoot(host);
    await open();
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/grok"]);
  });

  it("leaves Muse to the manual check and does not spin for it", async () => {
    mockState.instances = [engine("muse", "museAgent", "Meta Muse", { rateLimits: reading(minutesAgo(24 * 60)) })];
    await open();
    expect(refreshed()).toEqual([]);
    expect(host.querySelector("svg.animate-spin")).toBeNull();
  });

  it("keeps the old reading and shows no error when a refresh fails", async () => {
    await open();
    await act(async () => { settle("/api/usage/refresh/claude", "fail"); settle("/api/usage/refresh/grok", "fail"); });
    expect(host.textContent).not.toContain("Could not refresh");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("ignores a refresh response for the previous signed-in identity", async () => {
    mockState.instances = [engine("grok", "grokAgent", "Grok", { snapshot: { state: "available", authenticated: true, account: "old@example.test" } })];
    await open();
    mockState.instances = mockState.instances.map((instance) => ({ ...instance, snapshot: { ...instance.snapshot, account: "new@example.test" } }));
    await open();
    const path = "/api/usage/refresh/grok";
    expect(refreshed()).toEqual([path, path]);
    await act(async () => { settle(path, { report: reading(minutesAgo(0), 100) }); });
    expect(mockState.instances[0].rateLimits).toBeUndefined();
    await act(async () => { settle(path, { report: reading(minutesAgo(0), 15) }); });
    expect(mockState.instances[0].rateLimits?.windows[0].usedPercent).toBe(15);
  });

  it("leaves background checks off when Settings opens on another tab", async () => {
    mockState.instances[1]!.rateLimits = reading(minutesAgo(2));
    await open(createElement(SettingsModal));
    await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
    expect(refreshed()).toEqual([]);
  });

  it("refreshes once when Settings opens straight on Usage, as Alt+U and the chat bar do", async () => {
    mockState.appSettingsSection = "usage";
    await open(createElement(SettingsModal));
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/grok"]);
  });

  it("pauses Usage checks during the Settings close animation", async () => {
    mockState.appSettingsSection = "usage";
    mockState.instances = [engine("claude", "claudeAgent", "Claude", { rateLimits: freshReading() })];
    await open(createElement(SettingsModal));
    await act(async () => { await vi.advanceTimersByTimeAsync(19_900); });
    await open(createElement(SettingsModal, { closing: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(refreshed()).toEqual([]);
  });

  it("refreshes when the Usage tab is picked after Settings was left open", async () => {
    await open(createElement(SettingsModal));
    await settleAll();
    mockState.instances = mockState.instances.map((instance) => ({ ...instance, rateLimits: reading(minutesAgo(6)) }));
    mockState.appSettingsSection = "usage";
    await open(createElement(SettingsModal));
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/codex", "/api/usage/refresh/grok"]);
    await settleAll();
    mockState.appSettingsSection = "account";
    await open(createElement(SettingsModal));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(refreshed()).toHaveLength(3);
  });

  it("reads the usage again after the PC slept, though the kept report says the same", async () => {
    const slept = 3_600_000;
    const kept = freshReading();
    const claude = () => [engine("claude", "claudeAgent", "Claude", { rateLimits: { ...kept, ageMs: Date.now() - Date.parse(kept.observedAt) } })];
    mockState.instances = usageInstances([], claude());
    await open();
    expect(refreshed()).toEqual([]);
    const awake = performance.now();
    vi.mocked(performance.now).mockImplementation(() => awake);
    vi.setSystemTime(Date.now() + slept);
    const before = mockState.instances;
    await act(async () => { mockState.instances = usageInstances(before, claude(), true); });
    expect(mockState.instances).toBe(before);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(refreshed()).toEqual(["/api/usage/refresh/claude"]);
  });

  it("waits out a failed attempt and the server's retryAt before trying again", async () => {
    mockState.instances = mockState.instances.filter((instance) => instance.instanceId !== "codex");
    await open();
    await act(async () => { settle("/api/usage/refresh/claude", "fail"); settle("/api/usage/refresh/grok", { error: "Could not refresh Grok limits", retryInMs: 10 * 60_000 }); });
    await act(async () => root.unmount());
    root = createRoot(host);
    await open();
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/grok"]);
    await act(async () => root.unmount());
    vi.setSystemTime(Date.now() + 61_000);
    root = createRoot(host);
    await open();
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/claude", "/api/usage/refresh/grok"]);
  });

  it("treats a retained answer as a failed attempt", async () => {
    await open();
    await act(async () => { settle("/api/usage/refresh/claude", { status: "retained", report: reading(minutesAgo(6)), retryAt: Date.now() + 30_000 }); settle("/api/usage/refresh/grok", "fail"); });
    await act(async () => root.unmount());
    root = createRoot(host);
    await open();
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/grok"]);
  });

  it("refreshes Muse and a shown Gemini when the quick view opens, once within the throttle", async () => {
    const board = structuredClone(usageBoardFixture);
    const anchor = document.body.appendChild(document.createElement("button"));
    mockState.instances = [
      engine("claude", "claudeAgent", "Claude", { rateLimits: reading(minutesAgo(6)) }),
      engine("muse", "museAgent", "Meta Muse", { rateLimits: reading(minutesAgo(24 * 60)) }),
      engine("gemini", "antigravityAgent", "Gemini"),
      engine("hidden-gemini", "antigravityAgent", "Gemini 2"),
    ];
    const quick = () => createElement(UsageQuickView, { engine: board.engines[0]!, account: board.engines[0]!.accounts[0]!, board,
      state: { board, status: "ready", pending: {}, failed: new Set<string>() }, anchor: { current: anchor }, onClose: () => {} });
    await open(quick());
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/gemini", "/api/usage/refresh/muse"]);
    await act(async () => { settle("/api/usage/refresh/claude", "ok"); settle("/api/usage/refresh/gemini", "ok"); settle("/api/usage/refresh/muse", "ok"); });
    await act(async () => root.unmount());
    root = createRoot(host);
    await open(quick());
    expect(refreshed()).toHaveLength(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(refreshed().filter((path) => path.endsWith("/muse"))).toEqual(["/api/usage/refresh/muse"]);
    anchor.remove();
  });

  describe("quick view refresh button", () => {
    const board = structuredClone(usageBoardFixture);
    let anchor: HTMLButtonElement;
    const quick = (failed = new Set<string>()) => createElement(UsageQuickView, { engine: board.engines[0]!, account: board.engines[0]!.accounts[0]!, board,
      state: { board, status: "ready", pending: {}, failed }, anchor: { current: anchor }, onClose: () => {} });
    const button = () => document.body.querySelector<HTMLButtonElement>("[data-usage-refresh]");
    const fresh = () => {
      mockState.instances = [
        engine("claude", "claudeAgent", "Claude", { rateLimits: freshReading() }),
        engine("codex", "codex", "Codex", { rateLimits: freshReading() }),
      ];
    };
    beforeEach(() => { anchor = document.body.appendChild(document.createElement("button")); fresh(); });
    afterEach(() => anchor.remove());

    it("sits left of Close and refreshes this engine's accounts even when fresh", async () => {
      await open(quick());
      expect(refreshed()).toEqual([]);
      const close = document.body.querySelector("[data-quick-close]")!;
      expect(button()).not.toBeNull();
      expect(button()!.nextElementSibling).toBe(close);
      expect(button()!.getAttribute("aria-label")).toBe("Refresh");
      await act(async () => { button()!.click(); });
      expect(refreshed()).toEqual(["/api/usage/refresh/claude?fresh=1"]);
    });

    it("spins and disables while a refresh is pending, then stops", async () => {
      await open(quick());
      await act(async () => { button()!.click(); });
      expect(button()!.disabled).toBe(true);
      expect(button()!.querySelector("svg[class*='animate-spin']")).not.toBeNull();
      await act(async () => { settle("/api/usage/refresh/claude?fresh=1", "ok"); });
      expect(button()!.disabled).toBe(false);
      expect(button()!.querySelector("svg[class*='animate-spin']")).not.toBeNull();
      await act(async () => { button()!.querySelector("svg")!.dispatchEvent(new Event("animationiteration", { bubbles: true })); });
      expect(button()!.querySelector("svg[class*='animate-spin']")).toBeNull();
    });

    it("keeps Refresh enabled during an automatic check and joins it on tap", async () => {
      const path = "/api/usage/refresh/claude";
      mockState.instances = [engine("claude", "claudeAgent", "Claude", { rateLimits: reading(minutesAgo(0)) })];
      await open(quick());
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(refreshed()).toEqual([path]);
      expect(button()!.disabled).toBe(false);
      expect(button()!.querySelector("svg[class*='animate-spin']")).toBeNull();
      await act(async () => { button()!.click(); });
      expect(button()!.disabled).toBe(true);
      expect(button()!.querySelector("svg[class*='animate-spin']")).not.toBeNull();
      expect(refreshed()).toEqual([path]);
      await act(async () => { settle(path, "ok"); });
      expect(button()!.disabled).toBe(false);
    });

    it("leaves the new login free to refresh while the previous manual check runs", async () => {
      const login = (account: string) => [engine("claude", "claudeAgent", "Claude", {
        snapshot: { state: "available", authenticated: true, account }, rateLimits: freshReading(),
      })];
      mockState.instances = login("old@example.test");
      await open(quick());
      await act(async () => { button()!.click(); });
      mockState.instances = login("new@example.test");
      await open(quick());
      expect(button()!.disabled).toBe(false);
      await act(async () => { button()!.click(); });
      const path = "/api/usage/refresh/claude?fresh=1";
      expect(refreshed()).toEqual([path, path]);
      await act(async () => settle(path, { status: "no_observation" }));
      expect(button()!.disabled).toBe(true);
      await act(async () => settle(path, { report: reading(minutesAgo(0), 15) }));
      expect(button()!.disabled).toBe(false);
    });

    it.each(["old first", "new first"])("refreshes the new login while the previous check is still running (%s)", async (order) => {
      const path = "/api/usage/refresh/claude";
      const login = (account: string) => [engine("claude", "claudeAgent", "Claude", { snapshot: { state: "available", authenticated: true, account } })];
      mockState.instances = login("old@example.test");
      await open(quick());
      mockState.instances = login("new@example.test");
      await open(quick());
      await act(async () => { button()!.click(); });
      const old = () => act(async () => settle(path, { report: reading(minutesAgo(0), 100) }));
      const current = () => act(async () => settle(path, { report: reading(minutesAgo(0), 12) }, true));
      if (order === "old first") {
        await old();
        expect(mockState.instances[0].rateLimits).toBeUndefined();
        expect(button()!.disabled).toBe(true);
        await current();
      } else {
        await current();
        await old();
      }
      expect(mockState.instances[0].rateLimits?.windows[0].usedPercent).toBe(12);
      expect(refreshed()).toEqual([path, path]);
    });

    it("stays at one in-flight check and pauses while hidden", async () => {
      const path = "/api/usage/refresh/claude";
      mockState.instances = [engine("claude", "claudeAgent", "Claude", { rateLimits: reading(minutesAgo(6)) })];
      await open(quick());
      await act(async () => { await vi.advanceTimersByTimeAsync(181_000); });
      expect(refreshed()).toEqual([path]);
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      try {
        await act(async () => {
          document.dispatchEvent(new Event("visibilitychange"));
          settle(path, "ok");
          await vi.advanceTimersByTimeAsync(120_000);
        });
        expect(refreshed()).toEqual([path]);
      } finally {
        visibility.mockRestore();
      }
    });

    it("starts no background checks while the panel is closing", async () => {
      mockState.instances = [engine("claude", "claudeAgent", "Claude")];
      const view = quick();
      await open(createElement(UsageQuickView, { ...view.props, closing: true }));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(refreshed()).toEqual([]);
    });

    it("keeps one failed account's reading without the failure line while the others refresh", async () => {
      const second = board.engines[0]!.accounts[1]!.id;
      mockState.instances.push(engine(second, "claudeAgent", "Claude 2", { accountState: "ready", rateLimits: freshReading() }));
      await open(quick());
      await act(async () => { button()!.click(); });
      expect(refreshed()).toEqual(["/api/usage/refresh/claude?fresh=1", `/api/usage/refresh/${second}?fresh=1`].sort());
      await act(async () => { settle("/api/usage/refresh/claude?fresh=1", "ok"); settle(`/api/usage/refresh/${second}?fresh=1`, { error: "This account is stopped" }); });
      expect(document.body.querySelector('[role="alert"]')).toBeNull();
      expect(mockState.instances.find((each) => each.instanceId === "claude")!.rateLimits!.windows[0]!.usedPercent).toBe(10);
      expect(mockState.instances.find((each) => each.instanceId === second)!.rateLimits!.windows[0]!.usedPercent).toBe(90);
    });

    it.each([
      ["a quiet read failure", { report: reading(minutesAgo(0), 8), status: "no_observation" }],
      ["a kept saved reading", { report: reading(minutesAgo(0), 8), status: "retained" }],
    ])("shows the failure line when %s is one account's answer and the other fails", async (_name, quiet) => {
      const second = board.engines[0]!.accounts[1]!.id;
      mockState.instances.push(engine(second, "claudeAgent", "Claude 2", { accountState: "ready", rateLimits: freshReading() }));
      await open(quick());
      await act(async () => { button()!.click(); });
      await act(async () => { settle("/api/usage/refresh/claude?fresh=1", quiet); settle(`/api/usage/refresh/${second}?fresh=1`, { error: "This account is stopped" }); });
      expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("Could not refresh usage. Try again.");
    });

    it("shows the failure line and keeps the old reading", async () => {
      await open(quick());
      await act(async () => { button()!.click(); });
      await act(async () => { settle("/api/usage/refresh/claude?fresh=1", "fail"); });
      expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("Could not refresh usage. Try again.");
      expect(mockState.instances[0]!.rateLimits).toBeDefined();
    });
  });
  describe("quick view footer", () => {
    const board = structuredClone(usageBoardFixture);
    let anchor: HTMLButtonElement;
    beforeEach(() => { anchor = document.body.appendChild(document.createElement("button")); });
    afterEach(() => anchor.remove());

    it.each([["MacIntel", "Option U"], ["Win32", "Alt U"]])("names the All usage keys as %s does", async (platform, keys) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      await open(createElement(UsageQuickView, { engine: board.engines[0]!, account: board.engines[0]!.accounts[0]!, board,
        state: { board, status: "ready", pending: {}, failed: new Set<string>() }, anchor: { current: anchor }, onClose: () => {} }));
      expect(document.body.querySelector("[data-all-usage] kbd")?.textContent).toBe(keys);
    });
  });


  it("checks again when accounts hydrate late and when the tab becomes visible, never while hidden", async () => {
    const real = mockState.instances;
    mockState.instances = real.map((instance) => ({ ...instance, snapshot: { state: "unavailable" as const, authenticated: false } }));
    await open();
    expect(refreshed()).toEqual([]);
    mockState.instances = real;
    await open(createElement("div", null, createElement(UsageSection)));
    expect(refreshed()).toEqual(["/api/usage/refresh/claude", "/api/usage/refresh/grok"]);
    await settleAll();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    mockState.instances = mockState.instances.map((instance) => ({ ...instance, rateLimits: reading(minutesAgo(6)) }));
    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(refreshed()).toHaveLength(2);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(refreshed()).toHaveLength(5);
    visibility.mockRestore();
  });
});
