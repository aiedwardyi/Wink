// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usageBoardFixture, usageBoardNow } from "@/lib/usage-board.fixture";
import type { UsageBoard } from "@/lib/usage-board";
import * as stats from "@/lib/usage-stats";
import { setUsageMode } from "@/lib/usage-preferences";
import { usageOrderHost } from "@/lib/usage-order.test-host";

const h = vi.hoisted(() => ({ board: null as UsageBoard | null, instances: [] as any[], api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: h.api,
  useStore: () => ({ state: { instances: h.instances, bots: [], terminalPanes: {} }, dispatch: h.dispatch, refreshInstances: async () => {} }),
}));
vi.mock("@/lib/use-usage-board", () => ({ useUsageBoard: () => ({ board: h.board, status: "ready", pending: {}, failed: new Set() }) }));
vi.mock("@/lib/usage-auto-refresh", async (original) => ({ ...await original<typeof import("@/lib/usage-auto-refresh")>(), useAutoRefresh: () => {} }));
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { LIFT_SCALE } from "@/lib/use-touch-drag";
import { landFold, spyReveal } from "./Fold.test-land";
import { UsageDesk } from "./UsageDesk";
import { ChatPlanMeters } from "./ChatPlanMeters";
import { AccountPicker } from "./UsageAccounts";
import { AccountConnections } from "./AccountConnections";

let host: HTMLDivElement;
let root: Root;
let wink: ReturnType<typeof usageOrderHost>;
const q = (selector: string) => host.querySelector<HTMLElement>(selector);
const click = async (selector: string) => {
  expect(q(selector), selector).not.toBeNull();
  await act(async () => q(selector)!.click());
};
const mount = async (node: ReactElement = createElement(UsageDesk)) => {
  await act(async () => root.render(createElement(I18nProvider, null, node)));
};
const remount = async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  await mount();
};
const engines = () => [...host.querySelectorAll("[data-usage-engine]")].map((el) => el.getAttribute("data-usage-engine"));
const rows = () => [...host.querySelectorAll('[data-usage-engine="claude"] [data-account-row]')].map((el) => el.getAttribute("data-account-row"));
const key = async (selector: string, direction: string) => act(async () => {
  expect(q(selector), selector).not.toBeNull();
  q(selector)!.dispatchEvent(new KeyboardEvent("keydown", { key: direction, altKey: true, bubbles: true }));
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  setUsageMode("remaining");
  persistPreference("en");
  vi.useFakeTimers({ now: usageBoardNow, toFake: ["Date", "setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
  h.board = structuredClone(usageBoardFixture);
  h.instances = h.board.engines.flatMap((engine) => engine.accounts.map((account) => ({
    instanceId: account.id, accountOf: engine.base, driverKind: engine.engine === "codex" ? "codex" : `${engine.engine}Agent`,
    snapshot: { authenticated: true, state: "available", account: `account-${account.number}@example.com` },
    canRefreshUsage: true, models: { default: "default", options: [] },
  })));
  wink = usageOrderHost();
  wink.open();
  h.api.mockReset().mockImplementation((path: string, init?: RequestInit) => wink.answer(path, init) ?? Promise.resolve({}));
  h.dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("folds to Main's bars and reset, without another account's windows", async () => {
  await mount();
  await click('[data-usage-engine="claude"] [data-engine-fold]');
  const summary = q('[data-usage-engine="claude"] [data-engine-summary]')!;
  expect(summary.querySelectorAll("[data-cells]")).toHaveLength(2);
  expect(summary.textContent).toContain("34%");
  expect(summary.textContent).toContain("40m");
  expect(summary.textContent).not.toContain("Limit reached");
});

it("has no reading-age text, including Muse", async () => {
  const muse = structuredClone(h.board!.engines[0]!);
  muse.engine = "muse"; muse.base = "muse"; muse.mainId = "muse";
  muse.accounts = [{ ...muse.accounts[0]!, id: "muse", name: "Muse", observedAt: usageBoardNow - 7_200_000 }];
  h.board!.engines.push(muse);
  await mount();
  expect(host.textContent).not.toMatch(/As of|ago/);
  expect(q("[data-reading-age]")).toBeNull();
});

it.each(["en", "ko"] as const)("expands and collapses every section in %s", async (locale) => {
  persistPreference(locale);
  await mount();
  await click("[data-fold-all]");
  expect([...host.querySelectorAll("[data-engine-fold]")].every((el) => el.getAttribute("aria-expanded") === "false")).toBe(true);
  await click("[data-fold-all]");
  expect([...host.querySelectorAll("[data-engine-fold]")].every((el) => el.getAttribute("aria-expanded") === "true")).toBe(true);
  expect(q("[data-fold-all]")!.textContent).toBe(locale === "en" ? "Collapse all" : "모두 접기");
});

it("persists the count choice and animates numbers with their cells", async () => {
  await mount();
  await click('[data-count-mode="used"]');
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(q('[data-account-row="claude"] [data-left]')!.textContent).toContain("66%");
  expect(q('[data-account-row="claude"] [data-cells]')!.getAttribute("data-cells")).toBe("7");
  await remount();
  expect(q('[data-count-mode="used"]')!.getAttribute("aria-pressed")).toBe("true");
  await mount(createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: () => {} }));
  await act(async () => { window.dispatchEvent(new Event("orbit:usage-key", { cancelable: true })); });
  const quick = document.querySelector('[data-usage-quick] [data-account-row="claude"]');
  expect(quick?.querySelector("[data-left]")?.textContent).toContain("66%");
  expect(quick?.querySelector("[data-cells]")?.getAttribute("data-cells")).toBe("7");
  await mount();
  await click('[data-count-mode="remaining"]');
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(q('[data-account-row="claude"] [data-left]')!.textContent).toContain("34%");
});

it("keeps one red cell for one percent and says Limit reached at zero", async () => {
  h.board!.engines[0]!.accounts[0]!.windows[0]!.usedPercent = 99;
  await mount();
  const meter = q('[data-account-row="claude"] [data-window="session"]')!;
  expect(meter.querySelectorAll('[data-cell="on"]')).toHaveLength(1);
  expect(meter.querySelector("[data-left]")!.className).toContain("text-danger");
  expect(host.textContent).toContain("Limit reached");
});

it.each([[-3, 0], [99.49, 99], [99.5, 99], [99.9, 99], [100, 100], [120, 100]])("clamps used %s to %s without reaching the limit early", async (used, shown) => {
  h.board!.engines[0]!.accounts[0]!.windows[0]!.usedPercent = used!;
  await mount();
  await click('[data-count-mode="used"]');
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  const meter = q('[data-account-row="claude"] [data-window="session"]')!;
  expect(meter.querySelector("[data-left]")!.textContent).toBe(`${shown}% used`);
  expect(meter.hasAttribute("data-reached")).toBe(used! >= 100);
  await click('[data-count-mode="remaining"]');
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  const left = Math.max(0, Math.min(100, 100 - used!));
  expect(meter.querySelector("[data-left]")!.textContent).toBe(`${left > 0 ? Math.max(1, Math.round(left)) : 0}% left`);
});

it("shows email under Settings names and nowhere in chat, quick view or picker", async () => {
  await mount();
  expect(q('[data-account-row="claude"] [data-account-email]')!.textContent).toBe("account-1@example.com");
  await mount(createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: () => {} }));
  expect(host.innerHTML).not.toContain("@example.com");
  await act(async () => window.dispatchEvent(new Event("orbit:usage-key", { cancelable: true })));
  expect(document.querySelector("[data-usage-quick]")).not.toBeNull();
  expect(document.querySelector("[data-usage-quick]")!.outerHTML).not.toContain("@example.com");
  await mount(createElement(AccountPicker, { accounts: h.board!.engines[0]!.accounts, viewedId: "claude", select: () => {} }));
  await click('[aria-haspopup="menu"]');
  expect(host.innerHTML).not.toContain("@example.com");
});

it("reorders accounts with Alt+Down and keeps the order after remount", async () => {
  await mount();
  const before = rows();
  await key('[data-account-row="claude"]', "ArrowDown");
  expect(rows()).toEqual([before[1], before[0], before[2]]);
  await remount();
  expect(rows()).toEqual([before[1], before[0], before[2]]);
});

it("rereads Usage order whenever the mounted chat line opens its quick view", async () => {
  await mount(createElement("div", null, createElement(UsageDesk), createElement(ChatPlanMeters, {
    instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: () => {},
  })));
  const quickRows = () => [...document.querySelectorAll("[data-usage-quick] [data-account-row]")].map((node) => node.getAttribute("data-account-row"));
  const before = rows();
  await click("[data-usage-meter]");
  expect(quickRows()).toEqual(before);
  await click("[data-usage-meter]");
  await key('[data-usage-engine="claude"] [data-account-row="claude"]', "ArrowDown");
  await click("[data-usage-meter]");
  expect(quickRows()).toEqual(rows());
  expect(quickRows()).toEqual([before[1], before[0], before[2]]);
  await click("[data-usage-meter]");
  await key('[data-usage-engine="claude"] [data-account-row="claude"]', "ArrowDown");
  await click("[data-usage-meter]");
  expect(quickRows()).toEqual([before[1], before[2], before[0]]);
});

it.each(["claude", "codex"])("uses the %s engine base's partial order and leaves unknown accounts last", async (kind) => {
  const engine = h.board!.engines.find((each) => each.engine === kind)!;
  const before = engine.accounts.map((account) => account.id);
  engine.base = `${kind}-other`;
  h.instances.filter((each) => each.accountOf === kind).forEach((each) => { each.accountOf = engine.base; });
  wink.push({ [kind]: before, [engine.base]: ["removed-account", before.at(-1)!] });
  await mount(createElement(ChatPlanMeters, { instanceId: engine.mainId, windows: [], now: usageBoardNow, onOpenUsage: () => {} }));
  await click("[data-usage-meter]");
  const actual = [...document.querySelectorAll("[data-usage-quick] [data-account-row]")].map((node) => node.getAttribute("data-account-row"));
  expect(actual).toEqual([before.at(-1), ...before.slice(0, -1)]);
  expect(engine.accounts.map((account) => account.id)).toEqual(before);
});

it.each([null, "{", "[]", '{"claude":[1]}', '{"codex":["codex"]}'])("keeps quick-view default order without a valid engine order in an old local copy (%s)", async (saved) => {
  if (saved !== null) localStorage.setItem("openmausbot.usageOrder.v1", saved);
  wink.open();
  const before = h.board!.engines[0]!.accounts.map((account) => account.id);
  await mount(createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: () => {} }));
  await click("[data-usage-meter]");
  expect([...document.querySelectorAll("[data-usage-quick] [data-account-row]")].map((node) => node.getAttribute("data-account-row"))).toEqual(before);
  expect(wink.puts).toEqual(saved?.includes("codex") ? [{ seed: { codex: ["codex"] }, from: "browser" }] : []);
});

it("shares order between mounted Connections and Usage without losing other engines", async () => {
  const before = h.board!.engines[0]!.accounts.map((account) => account.id);
  const codex = h.board!.engines[1]!.accounts.map((account) => account.id).reverse();
  wink.push({ codex });
  await mount(createElement("div", null, createElement(UsageDesk), createElement(AccountConnections, {
    accounts: h.instances.filter((account) => account.accountOf === "claude"), reload: async () => {},
  })));
  const connections = () => [...host.querySelectorAll<HTMLElement>("[data-connection-account]")].map((node) => node.dataset.connectionAccount);
  await key('[data-connection-account="claude"]', "ArrowDown");
  expect(rows()).toEqual([before[1], before[0], before[2]]);
  await key('[data-usage-engine="claude"] [data-account-row="claude"]', "ArrowUp");
  expect(connections()).toEqual(before);
  expect(wink.orders).toEqual({ codex, claude: before });
});

it("reads order changes another client saved", async () => {
  await mount();
  const next = rows().reverse();
  await act(async () => wink.push({ claude: next as string[] }));
  expect(rows()).toEqual(next);
});

it("keeps another client's engine order when dropping an in-flight drag", async () => {
  await mount();
  const before = rows();
  const codex = h.board!.engines[1]!.accounts.map((account) => account.id).reverse();
  for (const [index, row] of [...host.querySelectorAll<HTMLElement>('[data-usage-engine="claude"] [data-account-row]')].entries()) {
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, index * 80, 400, 80));
  }
  Object.defineProperty(q('[data-account-row="claude"]'), "animate", { configurable: true, value: undefined });
  await act(async () => {
    q('[data-account-row="claude"]')!.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse", button: 0, clientY: 40, bubbles: true }));
    document.dispatchEvent(new PointerEvent("pointermove", { clientY: 60, buttons: 1, bubbles: true }));
  });
  await act(async () => wink.push({ codex }));
  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointermove", { clientY: 130, buttons: 1, bubbles: true }));
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  expect(rows()).toEqual([before[1], before[0], before[2]]);
  expect(wink.orders).toEqual({ codex, claude: [before[1], before[0], before[2]] });
});

it("reorders sections with Alt+Down and keeps the order after remount", async () => {
  await mount();
  const before = engines();
  await key('[data-usage-engine="claude"] > [data-engine-head]', "ArrowDown");
  expect(engines()).toEqual([before[1], before[0], ...before.slice(2)]);
  await remount();
  expect(engines()).toEqual([before[1], before[0], ...before.slice(2)]);
});

it.each(["keyboard", "pointer", "animated pointer"])("restores the current row after a capped row remounts through %s", async (how) => {
  const engine = h.board!.engines[0]!;
  engine.accounts.push({ ...engine.accounts[0]!, id: "claude-four", number: 4, name: "Claude 4", main: false });
  await mount();
  await click('[data-usage-engine="claude"] [data-accounts-cap]');
  const id = engine.accounts[2]!.id;
  const selector = `[data-account-row="${id}"]`;
  const pressed = q(selector)!;
  pressed.focus();
  if (how === "keyboard") await key(selector, "ArrowDown");
  else {
    for (const [index, row] of [...host.querySelectorAll<HTMLElement>('[data-usage-engine="claude"] [data-account-row]')].entries()) {
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, index * 80, 400, 80));
    }
    Object.defineProperty(pressed.closest("[data-account-row]"), "animate", { configurable: true,
      value: how === "animated pointer" ? () => ({ finished: Promise.resolve(), cancel() {} }) : undefined });
    await act(async () => {
      pressed.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse", button: 0, clientY: 170, bubbles: true }));
      document.dispatchEvent(new PointerEvent("pointermove", { clientY: 280, buttons: 1, bubbles: true }));
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
  }
  expect(pressed.isConnected).toBe(false);
  expect(document.activeElement).toBe(q(selector));
  await key(selector, "ArrowUp");
  expect(rows()).toEqual(engine.accounts.map((account) => account.id));
  expect(document.activeElement).toBe(q(selector));
});

it("keeps hidden accounts in place when a reorder key hits the list boundary", async () => {
  const engine = h.board!.engines[0]!;
  const fourth = { ...engine.accounts[0]!, id: "claude-four", number: 4, name: "Claude 4", main: true };
  engine.accounts.push(fourth);
  engine.mainId = fourth.id;
  await mount();
  await key('[data-account-row="claude"]', "ArrowUp");
  await click('[data-usage-engine="claude"] [data-accounts-cap]');
  expect(rows()).toEqual(engine.accounts.map((account) => account.id));
});

it.each([false, true])("preserves hidden account slots after a collapsed reorder (saved=%s)", async (saved) => {
  const engine = h.board!.engines[0]!;
  engine.accounts.push(...[4, 5, 6].map((number) => ({ ...engine.accounts[0]!, id: `claude-${number}`, number, name: `Claude ${number}`, main: false })));
  engine.mainId = "claude-6";
  const full = engine.accounts.map((account) => account.id);
  if (saved) [full[2], full[4]] = [full[4]!, full[2]!];
  wink.push({ claude: full, codex: ["codex"] });
  await mount();
  expect(rows()).toEqual([full[0], full[1], full[5]]);
  await key(`[data-account-row="${full[0]}"]`, "ArrowDown");
  const expected = [full[1], full[0], ...full.slice(2)];
  expect(wink.orders).toEqual({ claude: expected, codex: ["codex"] });
  wink.open();
  await remount();
  await click('[data-usage-engine="claude"] [data-accounts-cap]');
  expect(rows()).toEqual(expected);
});

it("returns focus to the account name after cancelling a rename", async () => {
  await mount();
  await click('[data-account-row="claude"] [data-edit-name]');
  await act(async () => q('[data-account-name-editor] input')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.activeElement).toBe(q('[data-account-row="claude"] [data-edit-name]'));
});

it("refreshes through the existing refresh API, including Muse", async () => {
  h.instances.push({ ...h.instances[0], instanceId: "muse", driverKind: "museAgent" });
  await mount();
  await click("[data-usage-refresh]");
  expect(h.api).toHaveBeenCalledWith("/api/usage/refresh/muse?fresh=1", expect.objectContaining({ method: "POST" }));
  expect(h.api).toHaveBeenCalledWith("/api/usage/refresh/claude?fresh=1", expect.objectContaining({ method: "POST" }));
});

it.each(["en", "ko"] as const)("refreshes a displayed Gemini reading in %s", async (locale) => {
  persistPreference(locale);
  const instance = h.instances.find((each) => each.instanceId === "gemini")!;
  instance.driverKind = "antigravityAgent";
  const report = { observedAt: new Date(usageBoardNow).toISOString(), windows: [] };
  h.api.mockResolvedValue({ report });
  await mount();
  expect(q('[data-usage-engine="gemini"] [data-account-row="gemini"]')).not.toBeNull();
  await click("[data-usage-refresh]");
  expect(h.api).toHaveBeenCalledWith("/api/usage/refresh/gemini?fresh=1", expect.objectContaining({ method: "POST" }));
  expect(h.dispatch).toHaveBeenCalledWith({ type: "rateLimits", instanceId: "gemini", report, identity: instance.snapshot.account });
});

it.each(["unread", "signed out", "unsupported"])("skips manual Gemini refresh when %s", async (state) => {
  const instance = h.instances.find((each) => each.instanceId === "gemini")!;
  instance.driverKind = "antigravityAgent";
  if (state === "unread") h.board!.engines.find((each) => each.engine === "gemini")!.accounts[0]!.windows = [];
  if (state === "signed out") instance.snapshot.authenticated = false;
  if (state === "unsupported") instance.canRefreshUsage = false;
  await mount();
  await click("[data-usage-refresh]");
  expect(h.api).not.toHaveBeenCalledWith("/api/usage/refresh/gemini?fresh=1", expect.objectContaining({ method: "POST" }));
});

it.each(["desk", "quick view"] as const)("re-reads a Gemini account waiting on verification from %s Refresh, with no error while held", async (view) => {
  const instance = h.instances.find((each) => each.instanceId === "gemini")!;
  instance.driverKind = "antigravityAgent";
  const account = h.board!.engines.find((each) => each.engine === "gemini")!.accounts[0]!;
  Object.assign(account, { signIn: "verify", verifyUrl: "https://accounts.google.com/signin/continue", windows: [] });
  h.api.mockImplementation((path: string, init?: RequestInit) => path.startsWith("/api/usage/refresh/") ? Promise.resolve({ status: "no_observation" })
    : wink.answer(path, init) ?? Promise.resolve({}));
  const meters = () => createElement(ChatPlanMeters, { instanceId: "gemini", windows: [], now: usageBoardNow, onOpenUsage: () => {} });
  await mount(view === "desk" ? createElement(UsageDesk) : meters());
  if (view === "quick view") {
    expect(q("[data-usage-meter]")!.textContent).toContain("Verify your account");
    await click("[data-usage-meter]");
  }
  const scope = view === "desk" ? host : document.querySelector("[data-usage-quick]")!;
  await act(async () => scope.querySelector<HTMLElement>("[data-usage-refresh]")!.click());
  expect(h.api).toHaveBeenCalledWith("/api/usage/refresh/gemini?fresh=1", expect.objectContaining({ method: "POST" }));
  expect(scope.querySelector("[role=alert]")).toBeNull();
  expect(scope.querySelector('[data-account-row="gemini"] [data-row-status]')!.textContent).toBe("Google needs you to verify this account");

  // Google lets it through: the read brings meters and the chat line leaves the verify state.
  const report = { observedAt: new Date(usageBoardNow).toISOString(), windows: [{ id: "daily", usedPercent: 10, resetsAt: usageBoardNow + 3_600_000, windowMinutes: 1440 }] };
  h.api.mockImplementation((path: string, init?: RequestInit) => path.startsWith("/api/usage/refresh/") ? Promise.resolve({ report })
    : wink.answer(path, init) ?? Promise.resolve({}));
  await act(async () => scope.querySelector<HTMLElement>("[data-usage-refresh]")!.click());
  expect(h.dispatch).toHaveBeenCalledWith({ type: "rateLimits", instanceId: "gemini", report, identity: instance.snapshot.account });
  Object.assign(account, { signIn: "ready", verifyUrl: undefined, windows: [{ id: "daily", kind: "other", usedPercent: 10, resetsAt: usageBoardNow + 3_600_000, windowMinutes: 1440 }] });
  h.board = structuredClone(h.board);
  await mount(view === "desk" ? createElement(UsageDesk) : meters());
  expect(host.textContent).not.toContain("Verify your account");
  expect(document.querySelector('[data-account-row="gemini"] [data-row-status]')?.textContent ?? "").not.toContain("verify");
  expect(document.querySelector('[data-account-row="gemini"] [data-verify]')).toBeNull();
});

it.each(["en", "ko"] as const)("toggles the chat card on click and preserves both Alt+U presses (%s)", async (locale) => {
  persistPreference(locale);
  const open = vi.fn();
  await mount(createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: open }));
  expect(q("[data-usage-meter]")!.getAttribute("aria-label")).toBe(locale === "en" ? "Usage for Claude. Open quick view" : "Claude 사용량. 빠른 보기 열기");
  expect(q("[data-usage-meter]")!.getAttribute("aria-expanded")).toBe("false");
  const press = vi.spyOn(stats, "trackButton");
  await click("[data-usage-meter]");
  expect(press).toHaveBeenCalledExactlyOnceWith("usage-open", "quick", "ok");
  press.mockRestore();
  expect(open).not.toHaveBeenCalled();
  expect(document.querySelector("[data-usage-quick]")).not.toBeNull();
  expect(q("[data-usage-meter]")!.getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector("[data-usage-quick] [data-usage-refresh]")).not.toBeNull();
  await click("[data-usage-meter]");
  expect(document.querySelector("[data-usage-quick]:not([data-closing])")).toBeNull();
  const first = new Event("orbit:usage-key", { cancelable: true });
  await act(async () => { window.dispatchEvent(first); });
  expect(first.defaultPrevented).toBe(true);
  expect(document.querySelector("[data-usage-quick]")).not.toBeNull();
  const second = new Event("orbit:usage-key", { cancelable: true });
  await act(async () => { window.dispatchEvent(second); });
  expect(second.defaultPrevented).toBe(false);
  expect(document.querySelector("[data-usage-quick]:not([data-closing])")).toBeNull();
});

it.each(["en", "ko"] as const)("refreshes the open quick view's accounts on Alt+R and nowhere else (%s)", async (locale) => {
  persistPreference(locale);
  const fails: ((error: Error) => void)[] = [];
  h.api.mockImplementation((path: string) => path.startsWith("/api/usage/refresh/") ? new Promise((_, reject) => { fails.push(reject); }) : Promise.resolve({}));
  const posts = () => h.api.mock.calls.map(([path]) => path as string).filter((path) => path.startsWith("/api/usage/"));
  const altR = async (init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: "r", code: "KeyR", altKey: true, bubbles: true, cancelable: true, ...init });
    await act(async () => { window.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  await mount(createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: () => {} }));
  expect(await altR(), "view shut").toBe(false);
  await click("[data-usage-meter]");
  const button = document.querySelector("[data-usage-quick] [data-usage-refresh]")!;
  expect(button.getAttribute("aria-keyshortcuts")).toBe("Alt+R");
  expect(button.getAttribute("title")).toBe(locale === "en" ? "Refresh" : "새로고침");
  for (const init of [{ repeat: true }, { isComposing: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: false }, { code: "AltRight", key: "Alt" }]) {
    expect(await altR(init), JSON.stringify(init)).toBe(false);
  }
  expect(posts()).toEqual([]);
  expect(await altR()).toBe(true);
  const claude = h.board!.engines.find((each) => each.engine === "claude")!.accounts.map((each) => `/api/usage/refresh/${each.id}?fresh=1`);
  expect(posts().sort()).toEqual([...claude].sort());
  expect(button.hasAttribute("disabled")).toBe(true);
  expect(await altR(), "ignored while pending").toBe(false);
  await act(async () => fails.forEach((fail) => fail(new Error("offline"))));
  expect(document.querySelector("[data-usage-quick] [role=alert]")?.textContent).toBe(locale === "en" ? "Could not refresh usage. Try again." : "사용량을 새로 고치지 못했어요. 다시 시도하세요.");
  await click("[data-usage-meter]");
  expect(await altR(), "closing").toBe(false);
  await act(async () => vi.advanceTimersByTime(PRESENCE_EXIT_MS));
  expect(document.querySelector("[data-usage-quick]")).toBeNull();
  expect(await altR(), "closed").toBe(false);
  expect(posts()).toHaveLength(claude.length);
});

it("refreshes on Option+R in a text box on a Mac, unless this keyboard types something else there", async () => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const box = document.body.appendChild(document.createElement("textarea"));
  try {
    await mount(createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: () => {} }));
    await click("[data-usage-meter]");
    const optionR = async (key: string) => {
      const event = new KeyboardEvent("keydown", { key, code: "KeyR", altKey: true, bubbles: true, cancelable: true });
      await act(async () => { box.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    box.focus();
    expect(await optionR("ř")).toBe(false);
    expect(await optionR("®")).toBe(true);
  } finally {
    box.remove();
    platform.mockRestore();
  }
});

it.each(["en", "ko"] as const)("shows a Sign In button, not Connected, for a signed-out account in the chat card (%s)", async (locale) => {
  persistPreference(locale);
  h.board!.engines[0]!.accounts[0]!.signIn = "signed-out";
  await mount(createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: () => {} }));
  await click("[data-usage-meter]");
  const row = document.querySelector('[data-usage-quick] [data-account-row="claude"]')!;
  expect(row.querySelector("[data-sign-in]")!.textContent).toBe(locale === "en" ? "Sign In" : "로그인");
  expect(row.textContent).not.toContain(locale === "en" ? "Connected" : "연결됨");
  expect(row.querySelector("[data-row-status]")!.textContent).toBe(locale === "en" ? "Not signed in" : "로그인되지 않음");
  await act(async () => row.querySelector<HTMLElement>("[data-sign-in]")!.click());
  expect(h.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "connections" });
});

it("draws chat bars as shared shapes without the desktop hover row or mini phone cells", async () => {
  await mount(createElement(ChatPlanMeters, { windows: [{ id: "five_hour", usedPercent: 20, resetsAt: usageBoardNow + 60_000 }], now: usageBoardNow, onOpenUsage: () => {} }));
  expect(q("[data-usage-meter]")!.className).not.toContain("hover:bg");
  expect(q("[data-cells]")!.tagName.toLowerCase()).toBe("svg");
  expect(q("[data-cells]")!.classList).not.toContain("usage-cells-mini");
  expect([...host.querySelectorAll("[data-cell]")].map((cell) => cell.tagName.toLowerCase())).toEqual(Array(10).fill("polygon"));
  expect(host.textContent).not.toMatch(/[─-▟▰▱]/u);
  const css = readFileSync(resolve("src/components/UsageDesk.css"), "utf8");
  expect(css).not.toContain("skew");
  expect(css).toContain("--cells-w: 120px");
});


it("removes bot and worker counts and offers inline name editing", async () => {
  await mount();
  expect(q("[data-account-who], [data-bot-count]")).toBeNull();
  await click('[data-account-row="claude"] [data-edit-name]');
  expect(q('[data-account-row="claude"] [data-account-name-editor] input')).not.toBeNull();
  expect(q('[data-account-name-editor]')!.className).toContain("account-name-inline");
});

const usageCss = readFileSync(resolve(process.cwd(), "src/components/UsageDesk.css"), "utf8");
const claudeFold = '[data-usage-engine="claude"] [data-engine-fold]';
const claudeBody = () => q('[data-usage-engine="claude"] [data-fold]');
const land = async () => {
  const end = new Event("animationend", { bubbles: true });
  Object.assign(end, { animationName: "fold-close" });
  await act(async () => claudeBody()!.dispatchEvent(end));
};
const touch = (node: Element, type: string, y = 100) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { touches: type === "touchend" ? [] : [{ clientX: 40, clientY: y }] });
  node.dispatchEvent(event);
  return event;
};
const held = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const lifted = () => host.querySelectorAll("[data-usage-lifted]").length;

it("keeps the folded meter hidden until a closing engine's body has landed", async () => {
  await mount();
  await click(claudeFold);
  expect(claudeBody()?.getAttribute("data-fold")).toBe("closing");
  expect(claudeBody()?.hasAttribute("data-fold-soft")).toBe(true);
  expect(usageCss).toMatch(/\[data-usage-engine\]:has\(> \[data-fold="closing"\]:not\(\[data-fold-done\]\)\) \.usage-summary \{ opacity: 0;/);
  await land();
  expect(claudeBody()?.hasAttribute("data-fold-done")).toBe(true);
});

it("hides the folded meter again on every later close", async () => {
  await mount();
  await click(claudeFold);
  await land();
  await held(300);
  await click(claudeFold);
  await held(300);
  await click(claudeFold);
  expect(claudeBody()?.getAttribute("data-fold")).toBe("closing");
  expect(claudeBody()?.hasAttribute("data-fold-done")).toBe(false);
});

it("watches the list width again once a fold has landed", async () => {
  const observers: { observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = [];
  vi.stubGlobal("ResizeObserver", class {
    observe = vi.fn();
    disconnect = vi.fn();
    constructor() { observers.push(this); }
  });
  await mount();
  await click(claudeFold);
  await held(300);
  const list = q("[data-usage-sections]");
  expect(observers.filter((each) => each.observe.mock.calls.some(([node]) => node === list) && !each.disconnect.mock.calls.length)).toHaveLength(1);
  vi.unstubAllGlobals();
});

it("keeps a closing body at full width in the phone columns", () => {
  expect(usageCss).toMatch(/\[data-phone-columns\] \[data-usage-engine\] > \[data-fold\] \{ grid-column: 1 \/ -1; \}/);
});

it("closes the hand on press, before the drag starts", () => {
  expect(usageCss).toMatch(/\[data-usage-reorder\]:active \{ cursor: grabbing; \}/);
});

it("shows the normal arrow over a row until it is pressed", () => {
  expect(usageCss).not.toMatch(/\[data-usage-reorder\] \{ cursor: grab; \}/);
});

it("keeps a 44 px hold band on the 20 px engine head", () => {
  expect(usageCss).toMatch(/\.usage-engine-head\[data-usage-reorder\]::before \{[^}]*inset: -12px 0;/);
});

it("has no grip anywhere and names each row for keyboard reorder", async () => {
  persistPreference("ko");
  await mount(createElement("div", null, createElement(UsageDesk), createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: () => {} })));
  await click("[data-usage-meter]");
  expect(document.querySelector("[data-usage-grip], .usage-grip")).toBeNull();
  expect(usageCss).not.toContain("usage-grip");
  for (const selector of ['.usage-sections [data-account-row="claude"]', '[data-usage-quick] [data-account-row="claude"]', '.usage-sections [data-usage-engine="claude"] > [data-engine-head]']) {
    const row = document.querySelector(selector)!;
    expect(row.getAttribute("aria-label"), selector).toMatch(/순서 변경$/);
    expect(row.getAttribute("aria-keyshortcuts"), selector).toBe("Alt+ArrowUp Alt+ArrowDown");
    expect(row.getAttribute("tabindex"), selector).toBe("0");
  }
});

it("lifts a held row from its fold arrow without its text selecting", async () => {
  await mount();
  const head = q('[data-usage-engine="claude"] > [data-engine-head]')!;
  const fold = head.querySelector("[data-engine-fold]")!;
  await act(async () => void touch(fold, "touchstart"));
  expect(head.style.getPropertyValue("user-select")).toBe("none");
  await held(400);
  expect(lifted()).toBe(1);
  expect(document.documentElement.hasAttribute("data-usage-dragging")).toBe(true);
  await act(async () => void touch(fold, "touchcancel"));
  expect(document.documentElement.hasAttribute("data-usage-dragging")).toBe(false);
});

it("opens nothing when a row held at its name is let go in place", async () => {
  await mount();
  const name = q('[data-account-row="claude"] [data-edit-name]')!;
  const opened = vi.spyOn(name, "click");
  await act(async () => void touch(name, "touchstart"));
  await held(400);
  expect(lifted()).toBe(1);
  await act(async () => void touch(name, "touchend"));
  expect(opened).not.toHaveBeenCalled();
  expect(q("[data-account-name-editor]")).toBeNull();
  expect(lifted()).toBe(0);
});

const mouse = (type: string, x: number, y: number, init: PointerEventInit = {}) =>
  new PointerEvent(type, { pointerType: "mouse", button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y, bubbles: true, ...init });
const stack = (rows: Iterable<Element>) => {
  for (const [index, row] of [...rows].entries()) {
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, index * 80, 400, 80));
    Object.defineProperty(row, "animate", { configurable: true, value: undefined });
  }
};
const claudeRows = () => host.querySelectorAll('[data-usage-engine="claude"] [data-account-row]');
const drag = async (node: Element, to: number) => act(async () => {
  node.dispatchEvent(mouse("pointerdown", 40, 40));
  document.dispatchEvent(mouse("pointermove", 40, to));
  document.dispatchEvent(mouse("pointerup", 40, to));
});

it.each(["[data-left]", "[data-account-email]", "[data-edit-name]", "[data-use]"])("reorders with a mouse drag from a row's %s", async (from) => {
  await mount();
  const before = rows();
  stack(claudeRows());
  const pressed = q(`[data-usage-engine="claude"] ${from}`)!;
  const index = before.indexOf(pressed.closest("[data-account-row]")!.getAttribute("data-account-row"));
  await drag(pressed, 130);
  const expected = [...before];
  expected.splice(index + 1, 0, expected.splice(index, 1)[0]!);
  expect(rows()).toEqual(expected);
  expect(document.documentElement.hasAttribute("data-usage-dragging")).toBe(false);
});

it("reorders with a mouse drag from a signed-out row's Sign In", async () => {
  h.board!.engines[0]!.accounts[0]!.signIn = "signed-out";
  h.instances[0]!.snapshot = { authenticated: false, state: "available" };
  await mount();
  const before = rows();
  stack(claudeRows());
  const signIn = [...host.querySelectorAll<HTMLElement>('[data-account-row="claude"] button')].find((each) => each.textContent === "Sign In");
  expect(signIn).toBeTruthy();
  await drag(signIn!, 130);
  expect(rows()).toEqual([before[1], before[0], ...before.slice(2)]);
});

it("reorders Connections with a mouse drag from Sign Out", async () => {
  const first = h.instances.find((each) => each.accountOf === "claude")!;
  const accounts = Array.from({ length: 3 }, (_, i) => ({ ...first, instanceId: i ? `slot-${i}` : first.instanceId }));
  await mount(createElement(AccountConnections, { accounts, reload: async () => {} }));
  const list = () => [...host.querySelectorAll<HTMLElement>("[data-connection-account]")];
  stack(list());
  const signOut = [...list()[0]!.querySelectorAll<HTMLElement>("button")].find((each) => each.textContent === "Sign Out");
  expect(signOut).toBeTruthy();
  await drag(signOut!, 130);
  expect(list().map((node) => node.dataset.connectionAccount)).toEqual(["slot-1", first.instanceId, "slot-2"]);
});

it("keeps a press on Use with a 6 px jiggle a click", async () => {
  await mount();
  stack(claudeRows());
  const use = q('[data-usage-engine="claude"] [data-use]')!;
  const clicked = vi.fn();
  use.addEventListener("click", clicked);
  await act(async () => {
    use.dispatchEvent(mouse("pointerdown", 40, 40));
    document.dispatchEvent(mouse("pointermove", 40, 46));
    document.dispatchEvent(mouse("pointerup", 40, 46));
    use.click();
  });
  expect(lifted()).toBe(0);
  expect(clicked).toHaveBeenCalledOnce();
});

const leave = (how: string) => act(async () => {
  if (how === "a let-go outside") document.dispatchEvent(mouse("pointermove", 40, 230, { buttons: 0 }));
  else if (how === "another window") window.dispatchEvent(new Event("blur"));
  else {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockRestore();
  }
});

it.each([
  ["mouse", "a let-go outside"], ["mouse", "another window"], ["mouse", "a hidden tab"],
  ["pen", "a let-go outside"], ["pen", "another window"],
])("puts a row dragged by %s down where it was last over after %s, and the next drag works", async (pointerType, how) => {
  await mount();
  const before = rows();
  stack(claudeRows());
  await act(async () => {
    q('[data-account-row="claude"]')!.dispatchEvent(mouse("pointerdown", 40, 40, { pointerType }));
    document.dispatchEvent(mouse("pointermove", 40, 130, { pointerType }));
  });
  expect(lifted()).toBe(1);
  await leave(how);
  expect(lifted()).toBe(0);
  expect(document.documentElement.hasAttribute("data-usage-dragging")).toBe(false);
  expect(rows()).toEqual([before[1], before[0], before[2]]);
  expect(wink.orders?.claude).toEqual([before[1], before[0], before[2]]);
  await act(async () => document.dispatchEvent(mouse("pointermove", 40, 230)));
  expect(lifted()).toBe(0);
  stack(claudeRows());
  await drag(claudeRows()[0]!, 130);
  expect(rows()).toEqual(before);
});

it.each(["touchcancel", "another window", "a hidden tab"])("puts a held row down where it was last over after %s", async (how) => {
  await mount();
  const before = rows();
  stack(claudeRows());
  const row = q('[data-account-row="claude"]')!;
  await act(async () => void touch(row, "touchstart", 40));
  await held(400);
  await act(async () => void touch(row, "touchmove", 130));
  await held(32);
  if (how === "touchcancel") await act(async () => void touch(row, how));
  else await leave(how);
  expect(lifted()).toBe(0);
  expect(rows()).toEqual([before[1], before[0], before[2]]);
});

it("keeps a dragged row lifted through a right click and another pointer", async () => {
  await mount();
  const before = rows();
  stack(claudeRows());
  await act(async () => {
    q('[data-account-row="claude"]')!.dispatchEvent(mouse("pointerdown", 40, 40, { pointerId: 1 }));
    for (const init of [{}, { button: 2, buttons: 3 }, { button: 2, buttons: 1 }, { pointerId: 2, pointerType: "pen", buttons: 0 }]) {
      document.dispatchEvent(mouse("pointermove", 40, 130, { pointerId: 1, ...init }));
    }
    document.dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }));
  });
  expect(lifted()).toBe(1);
  expect(rows()).toEqual(before);
  await act(async () => document.dispatchEvent(mouse("pointerup", 40, 130, { pointerId: 1 })));
  expect(rows()).toEqual([before[1], before[0], before[2]]);
});

it("waits a few px before dragging and stops the press from selecting text", async () => {
  await mount();
  const row = q('[data-account-row="claude"]')!;
  const select = new Event("selectstart", { bubbles: true, cancelable: true });
  await act(async () => {
    row.dispatchEvent(mouse("pointerdown", 40, 40));
    row.dispatchEvent(select);
    document.dispatchEvent(mouse("pointermove", 42, 41));
  });
  expect(select.defaultPrevented).toBe(true);
  expect(lifted()).toBe(0);
  await act(async () => document.dispatchEvent(mouse("pointermove", 42, 46)));
  expect(lifted()).toBe(1);
  await act(async () => document.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true })));
  expect(lifted()).toBe(0);
});

it("leaves a double click's word selection alone", async () => {
  await mount();
  const row = q('[data-account-row="claude"]')!;
  await act(async () => {
    row.dispatchEvent(mouse("pointerdown", 40, 40));
    row.dispatchEvent(new MouseEvent("mousedown", { detail: 2, bubbles: true }));
  });
  const select = new Event("selectstart", { bubbles: true, cancelable: true });
  row.dispatchEvent(select);
  expect(select.defaultPrevented).toBe(false);
  await act(async () => document.dispatchEvent(mouse("pointerup", 40, 40)));
});

it("keeps a plain click and drops the click that ends a drag", async () => {
  await mount();
  stack(claudeRows());
  const name = '[data-account-row="claude"] [data-edit-name]';
  await drag(q(name)!, 40);
  await click(name);
  expect(q("[data-account-name-editor]")).not.toBeNull();
  await act(async () => q("[data-account-name-editor] input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  stack(claudeRows());
  await drag(q(name)!, 130);
  await click(name);
  expect(q("[data-account-name-editor]")).toBeNull();
});

it("never starts a drag from a text field or a single row", async () => {
  await mount();
  await click('[data-account-row="claude"] [data-edit-name]');
  await act(async () => {
    q("[data-account-name-editor] input")!.dispatchEvent(mouse("pointerdown", 40, 40));
    document.dispatchEvent(mouse("pointermove", 40, 90));
  });
  expect(lifted()).toBe(0);
  await act(async () => document.dispatchEvent(mouse("pointerup", 40, 90)));
  const single = q('[data-usage-engine="gemini"] [data-account-row]')!;
  expect(single.hasAttribute("data-usage-reorder")).toBe(false);
  await act(async () => {
    single.dispatchEvent(mouse("pointerdown", 40, 40));
    document.dispatchEvent(mouse("pointermove", 40, 90));
  });
  expect(lifted()).toBe(0);
  await act(async () => document.dispatchEvent(mouse("pointerup", 40, 90)));
});

const quickRows = () => document.querySelectorAll<HTMLElement>("[data-usage-quick] [data-account-row]");
const quickIds = () => [...quickRows()].map((node) => node.getAttribute("data-account-row"));
const openQuick = async () => {
  await mount(createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: () => {} }));
  await click("[data-usage-meter]");
};

it("reorders the small card by mouse, saves the shared order and stays open", async () => {
  await openQuick();
  const before = quickIds();
  stack(quickRows());
  await drag(quickRows()[0]!, 130);
  expect(quickIds()).toEqual([before[1], before[0], before[2]]);
  expect(wink.orders?.claude).toEqual([before[1], before[0], before[2]]);
  expect(document.querySelector("[data-usage-quick]:not([data-closing])")).not.toBeNull();
});

it("reorders the small card by a held touch and by keyboard", async () => {
  await openQuick();
  const before = quickIds();
  stack(quickRows());
  const row = quickRows()[0]!;
  await act(async () => void touch(row, "touchstart", 40));
  await held(400);
  expect(document.querySelectorAll("[data-usage-quick] [data-usage-lifted]")).toHaveLength(1);
  await act(async () => void touch(row, "touchcancel"));
  await act(async () => quickRows()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true })));
  expect(quickIds()).toEqual([before[1], before[0], before[2]]);
  expect(document.activeElement).toBe(quickRows()[1]);
});

// Chromium counts a translated row in its scroller's scrollHeight.
const scroller = (box: HTMLElement, rows: HTMLElement[]) => {
  let top = 0;
  const height = () => Math.max(240, ...rows.map((row, index) => index * 80 + 80 + (parseFloat(row.style.translate.split(" ")[1] ?? "") || 0)));
  box.style.overflowY = "auto";
  Object.defineProperties(box, {
    clientHeight: { configurable: true, value: 200 },
    scrollHeight: { configurable: true, get: height },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, height() - 200)); } },
  });
  vi.spyOn(box, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 200));
  return height;
};

it.each(["mouse", "touch"])("keeps the small card's scroll height while a %s drag is held at its edge", async (pointer) => {
  await openQuick();
  const rows = [...quickRows()];
  stack(rows);
  const height = scroller(document.querySelector<HTMLElement>("[data-quick-scroll]")!, rows);
  if (pointer === "mouse") {
    await act(async () => {
      rows[0]!.dispatchEvent(mouse("pointerdown", 40, 40));
      document.dispatchEvent(mouse("pointermove", 40, 190));
    });
  } else {
    await act(async () => void touch(rows[0]!, "touchstart", 40));
    await held(400);
    await act(async () => void touch(rows[0]!, "touchmove", 190));
  }
  await held(10_000);
  expect(height()).toBe(240);
  await act(async () => void (pointer === "mouse" ? document.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true })) : touch(rows[0]!, "touchcancel")));
});

const dragSpots = async (row: number, pointer: number[]) => {
  await openQuick();
  const rows = [...quickRows()];
  stack(rows);
  const height = scroller(document.querySelector<HTMLElement>("[data-quick-scroll]")!, rows);
  const start = row * 80 + 40;
  await act(async () => rows[row]!.dispatchEvent(mouse("pointerdown", 40, start)));
  const spots = pointer.map((y) => {
    document.dispatchEvent(mouse("pointermove", 40, start + y));
    return parseFloat(rows[row]!.style.translate.split(" ")[1]!);
  });
  await act(async () => document.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true })));
  return { spots, height: height() };
};
const grow = 80 * (LIFT_SCALE - 1) / 2;

it("slows a dragged row into the small card's bottom edge, scale included, instead of stopping it dead", async () => {
  const { spots, height } = await dragSpots(0, [60, 120, 160, 260, 560]);
  expect(spots.slice(0, 2)).toEqual([60, 120]);
  for (const [index, spot] of spots.entries()) if (index) expect(spot).toBeGreaterThan(spots[index - 1]!);
  // 160 px below the first row, less half its lift
  expect(spots.at(-1)).toBeLessThanOrEqual(160 - grow);
  expect(height).toBe(240);
});

it("slows a dragged row into the small card's top edge instead of sliding under it", async () => {
  const { spots } = await dragSpots(1, [-40, -70, -120, -400]);
  expect(spots[0]).toBe(-40);
  for (const [index, spot] of spots.entries()) if (index) expect(spot).toBeLessThan(spots[index - 1]!);
  // the middle row sits 80 px below the top, less half its lift
  expect(spots.at(-1)).toBeGreaterThanOrEqual(-80 + grow);
});

it("lifts a mouse-dragged row by the scale its travel counts", () => {
  expect(usageCss).toContain(`scale: ${LIFT_SCALE};`);
});

// 12 rows of 80 px in a 200 px scroller, row 6 pressed; a lifted row held in an edge band scrolls the list under it
it.each([
  ["a jiggle on Use", "[data-use]", 174, [180], 5],
  ["a 4 px jiggle on the row near the bottom", "", 174, [178], 5],
  ["a 4 px jiggle on the row near the top", "", 22, [18], 5],
  ["a drag to the first row", "", 100, [2], 0],
  ["a drag to the last row", "", 100, [198], 11],
] as const)("moves a small card row by mouse only on a real drag: %s", async (_, from, start, points, wanted) => {
  const engine = h.board!.engines[0]!;
  engine.accounts = Array.from({ length: 12 }, (_, i) => ({ ...engine.accounts[i ? 2 : 0]!, id: i ? `slot-${i}` : "claude", number: i + 1, main: !i }));
  const order = engine.accounts.map((account) => account.id);
  wink.push({ claude: order });
  await openQuick();
  const rows = [...quickRows()];
  const box = document.querySelector<HTMLElement>("[data-quick-scroll]")!;
  scroller(box, rows);
  box.scrollTop = 414 - start;
  for (const [i, row] of rows.entries()) {
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, i * 80 - box.scrollTop, 400, 80));
    Object.defineProperty(row, "animate", { configurable: true, value: undefined });
  }
  const pressed = from ? rows[5]!.querySelector(from)! : rows[5]!;
  await act(async () => void pressed.dispatchEvent(mouse("pointerdown", 300, start)));
  for (const y of points) {
    await act(async () => void document.dispatchEvent(mouse("pointermove", 300, y)));
    await held(32);
  }
  await held(wanted === 5 ? 300 : 1200);
  await act(async () => void document.dispatchEvent(mouse("pointerup", 300, points.at(-1)!)));
  const expected = [...order];
  expected.splice(wanted, 0, expected.splice(5, 1)[0]!);
  expect(quickIds()).toEqual(expected);
  expect(wink.orders?.claude).toEqual(expected);
});

it("keeps Connections in order after a 4 px jiggle on a row's button near the list edge", async () => {
  const first = h.instances.find((each) => each.accountOf === "claude")!;
  const accounts = Array.from({ length: 12 }, (_, i) => ({ ...first, instanceId: i ? `slot-${i}` : first.instanceId }));
  const order = accounts.map((account) => account.instanceId);
  wink.push({ claude: order });
  await mount(createElement(AccountConnections, { accounts, reload: async () => {} }));
  const rows = [...host.querySelectorAll<HTMLElement>("[data-connection-account]")];
  scroller(host, rows);
  host.scrollTop = 414 - 174;
  for (const [i, row] of rows.entries()) {
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, i * 80 - host.scrollTop, 400, 80));
    Object.defineProperty(row, "animate", { configurable: true, value: undefined });
  }
  const button = rows[5]!.querySelector("button:not([data-edit-name])");
  expect(button).not.toBeNull();
  await act(async () => void button!.dispatchEvent(mouse("pointerdown", 300, 174)));
  await act(async () => void document.dispatchEvent(mouse("pointermove", 300, 178)));
  await held(300);
  await act(async () => void document.dispatchEvent(mouse("pointerup", 300, 178)));
  expect([...host.querySelectorAll<HTMLElement>("[data-connection-account]")].map((node) => node.dataset.connectionAccount)).toEqual(order);
  expect(wink.orders?.claude).toEqual(order);
});

it("picks a row up on a long press", async () => {
  await mount();
  const row = q('[data-account-row="claude"]')!;
  await act(async () => void touch(row, "touchstart"));
  await held(399);
  expect(lifted()).toBe(0);
  await held(1);
  expect(lifted()).toBe(1);
  await act(async () => void touch(row, "touchcancel"));
});

const connections = () => mount(createElement(AccountConnections, { accounts: h.instances.filter((account) => account.accountOf === "claude"), reload: async () => {} }));

it("lifts a Connections row from its email on a long press but not a tap", async () => {
  await connections();
  const email = q('[data-connection-account="claude"] [data-account-email]')!;
  await act(async () => void touch(email, "touchstart"));
  await held(300);
  await act(async () => void touch(email, "touchend"));
  expect(lifted()).toBe(0);
  await act(async () => void touch(email, "touchstart"));
  await held(400);
  expect(lifted()).toBe(1);
  await act(async () => void touch(email, "touchcancel"));
});

it("leaves a press on Switch and a scrolling touch alone", async () => {
  await mount();
  const row = q('[data-usage-engine="claude"] [data-use]')!.closest("[data-account-row]")!;
  await act(async () => void touch(row.querySelector("[data-use]")!, "touchstart"));
  await held(500);
  expect(lifted()).toBe(0);
  await act(async () => void touch(row.querySelector("[data-use]")!, "touchend"));
  await act(async () => void touch(row, "touchstart", 100));
  const scroll = touch(row, "touchmove", 130);
  await held(500);
  expect(scroll.defaultPrevented).toBe(false);
  expect(lifted()).toBe(0);
});

it("holds the quick view on screen, inert and fading, until its exit has run", async () => {
  await mount(createElement(ChatPlanMeters, { instanceId: "claude", windows: [], now: usageBoardNow, onOpenUsage: vi.fn() }));
  await click("[data-usage-meter]");
  const view = () => document.querySelector("[data-usage-quick]");
  expect(view()?.hasAttribute("data-closing")).toBe(false);
  await click("[data-usage-meter]");
  expect(view()?.hasAttribute("data-closing")).toBe(true);
  expect(view()?.hasAttribute("inert")).toBe(true);
  await act(async () => { vi.advanceTimersByTime(PRESENCE_EXIT_MS + 5); });
  expect(view()).toBeNull();
});

it("brings the first account into view once a pressed engine has opened, never for Expand all or closing", async () => {
  await mount();
  const scrolled = spyReveal();
  try {
    const fold = '[data-usage-engine="claude"] [data-engine-fold]';
    await click(fold);
    await act(async () => vi.advanceTimersByTime(PRESENCE_EXIT_MS));
    await click(fold);
    expect(scrolled).not.toHaveBeenCalled();
    await landFold(q('[data-usage-engine="claude"] [data-account-row]')!);
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(q('[data-usage-engine="claude"] [data-account-row]'));
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
    await click("[data-fold-all]");
    await act(async () => vi.advanceTimersByTime(PRESENCE_EXIT_MS));
    await click("[data-fold-all]");
    for (const each of host.querySelectorAll("[data-usage-engine] [data-fold-soft]")) await landFold(each);
    expect(scrolled).toHaveBeenCalledTimes(1);
  } finally {
    scrolled.mockRestore();
  }
});
