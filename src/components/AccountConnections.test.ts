// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { persistPreference, I18nProvider } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import type { InstanceInfo } from "@/state/store";

const { state, request, refreshInstances } = vi.hoisted(() => ({
  state: { bots: [{ modelSelection: { instanceId: "claude" } }, { modelSelection: { instanceId: "claude" } }], instances: [] as InstanceInfo[] },
  request: vi.fn(),
  refreshInstances: vi.fn(async () => {}),
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: request,
  useStore: () => ({ state, dispatch: vi.fn(), refreshInstances }),
}));
import { EnginesSettings } from "./EnginesSettings";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { landFold, spyReveal } from "./Fold.test-land";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { BUILT_IN_DRIVERS } from "../../server/drivers/builtIn.ts";

let root: Root;
let host: HTMLDivElement;
const engine = (id: string, signedIn = true): InstanceInfo => ({
  accountOf: id === "codex" ? "codex" : "claude", accountState: "ready", accountMain: id === "claude" || id === "codex",
  instanceId: id, driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", authenticated: signedIn, account: `${id}@example.com` },
  models: { default: "opus", options: [] },
  install: { login: { args: ["login"], deviceArgs: ["login", "--device"] } },
});
const buttons = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].filter((node) => node.textContent === name);
const confirmMove = (name = "Sign Out") => act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((node) => node.textContent === name)!.click());
async function render(count = 2) {
  state.instances = Array.from({ length: count }, (_, i) => engine(i ? `account-${i}` : "claude"));
  await update();
}
async function update() {
  await act(async () => root.render(createElement(I18nProvider, null, createElement(EnginesSettings))));
}
beforeEach(() => {
  persistPreference("en");
  vi.stubGlobal("ogb", undefined);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  refreshInstances.mockClear();
  request.mockReset().mockImplementation(async (path: string) => path.endsWith("/destination") ? { destinationId: state.instances.find((account) => !account.accountMain && account.accountState === "ready" && account.snapshot.authenticated)?.instanceId } : path === "/api/accounts" ? { accounts: state.instances.map((account) => ({
    id: account.instanceId, of: account.accountOf, state: account.accountState, default: account.accountMain,
  })) } : {});
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([{ authenticated: false }, { authChecked: true }])("offers sign-in only after the first check completes (%j)", async (status) => {
  await render(3);
  state.instances = state.instances.map((account) => account.instanceId === "account-1" ? { ...account, snapshot: { state: "checking" } } : account);
  await update();
  const row = host.querySelector("[data-connection-account=\"account-1\"]")!;
  expect(row.textContent).toContain("Checking");
  expect(row.textContent).not.toContain("Signed out.");
  expect([...row.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Sign In");
  state.instances = state.instances.map((account) => account.instanceId === "account-1" ? { ...account, snapshot: { state: "available", ...status } } : account);
  await update();
  const signedOut = host.querySelector("[data-connection-account=\"account-1\"]")!;
  expect(signedOut.textContent).toContain("Signed out.");
  expect([...signedOut.querySelectorAll("button")].map((button) => button.textContent)).toContain("Sign In");
});

it("explains the paid plan for a signed-in free account", async () => {
  const claude = engine("claude");
  claude.snapshot.account = "free@example.test";
  claude.snapshot.reason = "inactive_subscription";
  state.instances = [claude];
  await update();
  const row = host.querySelector('[data-connection-account="claude"]')!;
  expect(row.textContent).not.toContain("Signed out.");
  expect(row.textContent).toMatch(/paid/i);
});

it("keeps each Connections email bound to its account id when Main and order change", async () => {
  await render(5);
  const labels = ["alex", "blair", "casey", "drew", "emery"];
  state.instances = state.instances.map((account, index) => ({ ...account,
    snapshot: { ...account.snapshot, account: `${labels[index]}@example.test` },
    pickerSnapshot: { state: "available" as const, authenticated: true, account: "drew@example.test" },
    accountMain: index === 3,
  })).reverse();
  await update();
  for (const account of state.instances) {
    const row = host.querySelector(`[data-connection-account="${account.instanceId}"]`);
    expect(row?.querySelector("[data-account-email]")?.textContent).toBe(account.snapshot.account);
  }
});

it.each(["en", "ko"] as const)("points a duplicate add to its existing row in %s", async (locale) => {
  persistPreference(locale);
  await render(2);
  request.mockImplementation(async (path: string) => path === "/api/accounts" ? { id: "duplicate" }
    : path === "/api/accounts/duplicate/sign-in" ? { state: "duplicate", existingId: "account-1" } : {});
  await act(async () => buttons(locale === "en" ? "Add Account" : "계정 추가")[0]!.click());
  expect(host.querySelector('[role="status"]')?.textContent).toContain(locale === "en" ? "Already added" : "이미 추가된 계정");
  const link = host.querySelector<HTMLButtonElement>("[data-existing-account]");
  expect(link).not.toBeNull();
  await act(async () => link!.click());
  expect(document.activeElement?.getAttribute("data-connection-account")).toBe("account-1");
  expect(host.querySelectorAll("[data-connection-account]")).toHaveLength(2);
});

it("points a duplicate add to another profile of the same engine", async () => {
  await render(2);
  state.instances = [...state.instances, { ...engine("work"), accountOf: "work", accountMain: true }];
  await update();
  request.mockImplementation(async (path: string) => path === "/api/accounts" ? { id: "duplicate" }
    : path === "/api/accounts/duplicate/sign-in" ? { state: "duplicate", existingId: "work" } : {});
  await act(async () => buttons("Add Account")[0]!.click());
  const link = host.querySelector<HTMLButtonElement>("[data-existing-account]");
  expect(link?.textContent).toContain("work@example.com");
  await act(async () => link!.click());
  expect(document.activeElement?.getAttribute("data-connection-account")).toBe("work");
});

it.each(["en", "ko"] as const)("signs out a non-main account in one tap in %s", async (locale) => {
  persistPreference(locale);
  await render(3);
  const name = locale === "en" ? "Sign Out" : "로그아웃";
  expect(buttons(name)).toHaveLength(3);
  await act(async () => buttons(name)[1]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts/account-1/sign-out", { method: "POST", body: JSON.stringify({ login: "account-1@example.com" }) });
  expect(request.mock.calls.filter(([path]) => String(path).endsWith("/sign-out"))).toHaveLength(1);
  expect(host.querySelector('input, [role="radiogroup"]')).toBeNull();
  expect(host.textContent).not.toMatch(/Move|bots? use|옮|봇/);
});

it("keeps main-account sign-out disabled when no other account is ready", async () => {
  await render();
  state.instances[1] = engine("account-1", false);
  await update();
  await act(async () => buttons("Sign Out")[0]!.click());
  expect(request.mock.calls.some(([path]) => String(path).endsWith("/sign-out"))).toBe(false);
  expect(buttons("Sign Out")[0]!.disabled).toBe(true);
  expect(host.textContent).toContain("Signed out.");
  expect(buttons("Sign In")).toHaveLength(1);
});

it.each([false, true])("shows a long email whole as plain text with phone %s", async (phone) => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: phone } as MediaQueryList);
  await render();
  const label = "averyveryverylongname@example-company.com";
  state.instances[0]!.snapshot.account = label;
  await update();
  const email = host.querySelector<HTMLElement>("[data-account-email]")!;
  expect(email.innerHTML).toBe(label);
  expect(email.title).toBe("");
  expect([...email.classList]).toEqual(expect.arrayContaining(["min-w-0", "break-words"]));
  expect(email.classList.contains("truncate")).toBe(false);
  expect(email.closest("button")).toBeNull();
  await act(async () => email.click());
  expect(host.querySelectorAll("[data-account-email]")).toHaveLength(2);
  expect(host.textContent!.split(label)).toHaveLength(2);
  expect(host.textContent).not.toContain("Main");
});

it.each([1, 2])("heads the engine above a card of %i account rows, with Add Account only on the engine header row", async (count) => {
  await render(count);
  const group = host.querySelector('[data-engine-row="claude"]')!;
  const [header] = [...group.children];
  const rows = [...group.querySelectorAll("[data-connection-account]")];
  expect(header!.querySelector("svg")).not.toBeNull();
  expect(header!.textContent).toBe("ClaudeAdd Account");
  expect(header!.textContent).not.toContain("@");
  expect(group.querySelectorAll("svg")).toHaveLength(1);
  expect(group.querySelectorAll("[data-engine-hover]")).toHaveLength(0);
  expect(rows).toHaveLength(count);
  expect(group.lastElementChild!.getAttribute("role")).toBe("group");
  expect([...group.lastElementChild!.children]).toEqual(rows);
  for (const [i, row] of rows.entries()) {
    expect(row.textContent).toContain(`${i ? `account-${i}` : "claude"}@example.com`);
    expect(row.textContent).toContain("Sign Out");
    expect(row.textContent).not.toContain("Add Account");
    expect(row.textContent).not.toContain("Claude");
  }
});

it("draws Sign Out, Add Account and Sign In as the Settings row button, with Sign Out quieter", async () => {
  await render();
  state.instances = [...state.instances, engine("account-2", false)];
  await update();
  expect(buttons("Sign Out").map((node) => node.className)).toEqual([ROW_BUTTON, ROW_BUTTON]);
  expect(buttons("Add Account")[0]!.className).toBe(cn(ROW_BUTTON, "text-ink"));
  expect(buttons("Sign In")[0]!.className).toBe(cn(ROW_BUTTON, "text-ink"));
  expect(buttons("Sign Out")[0]!.classList.contains("text-ink-secondary")).toBe(true);
  expect(buttons("Add Account")[0]!.classList.contains("text-ink-secondary")).toBe(false);
});

it.each(["claudeAgent", "codex", "grokAgent", "museAgent", "antigravityAgent"])("offers only Sign In while %s is signed out", async (driverKind) => {
  state.instances = [{ ...engine("claude", false), driverKind }];
  await update();
  expect(buttons("Sign In")).toHaveLength(1);
  expect(buttons("Add Account")).toHaveLength(0);
});

it.each(["en", "ko"] as const)("names the account Main's bots move to before signing out in %s", async (locale) => {
  persistPreference(locale);
  await render(3);
  request.mockImplementation(async (path: string) => path.endsWith("/destination") ? { destinationId: "account-2" } : {});
  const name = locale === "en" ? "Sign Out" : "로그아웃";
  await act(async () => buttons(name)[0]!.click());
  expect(request.mock.calls.some(([path]) => String(path).endsWith("/sign-out"))).toBe(false);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(locale === "en"
    ? "Sign out and move bots to account-2@example.com?" : "로그아웃하고 봇을 account-2@example.com 계정으로 옮길까요?");
  await confirmMove(locale === "en" ? "Cancel" : "취소");
  expect(request.mock.calls.some(([path]) => String(path).endsWith("/sign-out"))).toBe(false);
  await act(async () => buttons(name)[0]!.click());
  await confirmMove(name);
  expect(request).toHaveBeenCalledWith("/api/accounts/claude/sign-out", { method: "POST", body: JSON.stringify({ destinationId: "account-2", login: "claude@example.com" }) });
});

it("skips stopped and loading accounts when choosing Main's destination", async () => {
  await render(4);
  state.instances[1]!.accountState = "stopped";
  state.instances[2]!.snapshot = { state: "available" };
  await update();
  await act(async () => buttons("Sign Out")[0]!.click());
  await confirmMove();
  expect(request).toHaveBeenCalledWith("/api/accounts/claude/sign-out", { method: "POST", body: JSON.stringify({ destinationId: "account-3", login: "claude@example.com" }) });
});

it("uses the server's compatible destination for Main sign-out", async () => {
  await render(3);
  request.mockImplementation(async (path: string) => path.endsWith("/destination") ? { destinationId: "account-2" } : {});
  await act(async () => buttons("Sign Out")[0]!.click());
  await confirmMove();
  expect(request).toHaveBeenCalledWith("/api/accounts/claude/destination");
  expect(request).toHaveBeenCalledWith("/api/accounts/claude/sign-out", { method: "POST", body: JSON.stringify({ destinationId: "account-2", login: "claude@example.com" }) });
});

it("keeps Main signed in when compatible destination selection fails", async () => {
  await render(3);
  request.mockImplementation(async (path: string) => {
    if (path.endsWith("/destination")) throw new Error("This account does not offer the selected model; choose a model first");
    return {};
  });
  await act(async () => buttons("Sign Out")[0]!.click());
  expect(request.mock.calls.some(([path]) => path.endsWith("/sign-out"))).toBe(false);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("selected model");
});

it.each(["en", "ko"] as const)("localizes a missing ready destination in %s", async (locale) => {
  persistPreference(locale);
  await render(3);
  request.mockRejectedValueOnce(new Error("No ready account can take over this profile"));
  await act(async () => buttons(locale === "en" ? "Sign Out" : "로그아웃")[0]!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(locale === "en"
    ? "No ready account can take over this profile" : "이 프로필을 이어받을 준비된 계정이 없어요");
  expect(request.mock.calls.some(([path]) => path.endsWith("/sign-out"))).toBe(false);
});

it.each(["Personal account", undefined])("uses the engine account label without an email (%s)", async (label) => {
  await render(1);
  state.instances[0]!.snapshot.account = label;
  await update();
  expect(host.textContent).toContain(label ?? "Claude");
  expect(buttons("Sign Out")).toHaveLength(1);
});

it.each(["en", "ko"] as const)("offers one Add Account per engine, including a single account, in %s", async (locale) => {
  persistPreference(locale);
  await render(1);
  state.instances = [...state.instances, { ...engine("codex"), driverKind: "codex", displayName: "Codex" }];
  await update();
  const add = buttons(locale === "en" ? "Add Account" : "계정 추가");
  expect(add).toHaveLength(2);
  for (const [i, base] of ["claude", "codex"].entries()) {
    await act(async () => add[i]!.click());
    expect(request).toHaveBeenCalledWith("/api/accounts", { method: "POST", body: JSON.stringify({ of: base, device: true }) });
  }
});

it.each([false, true])("opens the existing add/sign-in flow with desktop bridge %s", async (desktop) => {
  if (desktop) vi.stubGlobal("ogb", { platform: "win32" });
  await render();
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/accounts" && init?.method === "POST") {
      state.instances = [...state.instances, { ...engine("new", false), loginState: "pending" }];
      return { id: "new", state: "pending" };
    }
    if (path === "/api/accounts/new/sign-in") return { state: "pending", code: "ABCD", url: "https://example.com/login" };
    return {};
  });
  await act(async () => buttons("Add Account")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts", { method: "POST", body: JSON.stringify({ of: "claude", device: !desktop }) });
  await update();
  expect(host.textContent).toContain("ABCD");
  expect(host.querySelector('a[href="https://example.com/login"]')).not.toBeNull();
  expect(buttons("Add Account")).toHaveLength(1);
  // Connections keeps waiting on a pending addition across mounts: end it so the next test starts clean.
  request.mockResolvedValue({ state: "cancelled" });
  await act(async () => root.unmount());
  root = createRoot(host);
  await update();
});

it.each([7, 8])("enforces the Add Account limit at %i accounts", async (count) => {
  await render(count);
  expect(buttons("Add Account")).toHaveLength(count < 8 ? 1 : 0);
  expect(buttons("Sign Out")).toHaveLength(count);
});

it("disables actions while signing out and shows a retryable failure", async () => {
  await render();
  let reject!: (error: Error) => void;
  request.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  await act(async () => buttons("Sign Out")[1]!.click());
  expect(buttons("Sign Out").every((button) => button.disabled)).toBe(true);
  expect(buttons("Add Account")[0]!.disabled).toBe(true);
  await act(async () => reject(new Error("")));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn't sign out. Try again.");
  expect(buttons("Sign Out")[1]!.disabled).toBe(false);
  await act(async () => buttons("Sign Out")[1]!.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it.each(["en", "ko"] as const)("names an open helper in %s", async (locale) => {
  persistPreference(locale);
  await render();
  state.instances = state.instances.map((account) => ({ ...account, displayName: "Gemini (Antigravity)" }));
  await update();
  request.mockRejectedValueOnce(Object.assign(new Error("held"), { code: "helper-open" }));
  await act(async () => buttons(locale === "en" ? "Sign Out" : "로그아웃")[1]!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(locale === "en"
    ? "A Gemini helper is still open. Close it in Workers first."
    : "Gemini 작업자가 아직 열려 있어요. 작업자에서 먼저 닫아 주세요.");
});

it.each(["en", "ko"] as const)("shows account refusal messages in %s", async (locale) => {
  persistPreference(locale);
  await render(1);
  request.mockRejectedValueOnce(new Error("Sign-in is already in progress"));
  await act(async () => buttons(locale === "en" ? "Add Account" : "계정 추가")[0]!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Sign-in is already in progress");
});

it.each((["complete", "failed", "cancelled", "removed"] as const).flatMap((outcome) =>
  (["en", "ko"] as const).map((locale) => ({ outcome, locale }))))("clears the $locale sign-in warning when it is $outcome", async ({ outcome, locale }) => {
  persistPreference(locale);
  for (const message of ["Sign-in is already in progress", "Another sign-in for this engine is still running"]) {
    await render(3);
    state.instances = [...state.instances, { ...engine("new", false), accountState: "pending", loginState: "pending" }];
    await update();
    request.mockRejectedValueOnce(new Error(message));
    await act(async () => buttons(locale === "en" ? "Add Account" : "계정 추가")[0]!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
    state.instances = state.instances.map((account) => ({ ...account }));
    await update();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
    state.instances = outcome === "removed" ? state.instances.filter((account) => account.instanceId !== "new")
      : state.instances.map((account) => account.instanceId !== "new" ? account
        : { ...engine("new", outcome === "complete"), accountState: outcome === "complete" ? "ready" : "pending", loginState: outcome });
    await update();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    if (outcome === "complete") expect(host.textContent).toContain("new@example.com");
  }
});

it("clears a late refusal for the settled sign-in even if another sign-in starts", async () => {
  await render(1);
  state.instances = [...state.instances, { ...engine("new", false), accountState: "pending", loginState: "pending" }];
  await update();
  let reject!: (error: Error) => void;
  request.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  await act(async () => buttons("Add Account")[0]!.click());
  state.instances = [state.instances[0]!, { ...engine("new"), loginState: "pending" },
    { ...engine("other", false), accountState: "pending", loginState: "pending" }];
  await update();
  await act(async () => reject(new Error("Another sign-in for this engine is still running")));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain("new@example.com");
});

it("keeps a real error when the pending sign-in finishes", async () => {
  await render(1);
  state.instances = [...state.instances, { ...engine("new", false), accountState: "pending", loginState: "pending" }];
  await update();
  request.mockRejectedValueOnce(new Error("Sign-in failed"));
  await act(async () => buttons("Add Account")[0]!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Sign-in failed");
  state.instances = [state.instances[0]!, { ...engine("new", false), loginState: "failed" }];
  await update();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Sign-in failed");
});

it("signs out the main account with zero bots through the destination path", async () => {
  const bots = state.bots.splice(0);
  try {
    await render();
    await act(async () => buttons("Sign Out")[0]!.click());
    await confirmMove();
    expect(request).toHaveBeenCalledWith("/api/accounts/claude/sign-out", { method: "POST", body: JSON.stringify({ destinationId: "account-1", login: "claude@example.com" }) });
    expect(host.textContent).not.toContain("Move");
    expect(host.querySelector('input, [role="radiogroup"]')).toBeNull();
  } finally { state.bots.push(...bots); }
});

it.each(["en", "ko"] as const)("signs out Main through another ready account in %s", async (locale) => {
  persistPreference(locale);
  await render();
  const name = locale === "en" ? "Sign Out" : "로그아웃";
  expect(buttons(name)[0]!.disabled).toBe(false);
  await act(async () => buttons(name)[0]!.click());
  await confirmMove(name);
  expect(request).toHaveBeenCalledWith("/api/accounts/claude/sign-out", { method: "POST", body: JSON.stringify({ destinationId: "account-1", login: "claude@example.com" }) });
  state.instances[0]!.accountMain = false;
  state.instances[1]!.accountMain = true;
  state.instances = [...state.instances];
  await update();
  expect(buttons(name)[0]!.disabled).toBe(false);
  expect(buttons(name)[1]!.disabled).toBe(false);
  await act(async () => buttons(name)[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts/claude/sign-out", { method: "POST", body: JSON.stringify({ login: "claude@example.com" }) });
});

it("keeps single-account sign-out unchanged", async () => {
  await render(1);
  expect(buttons("Sign Out")[0]!.disabled).toBe(false);
  await act(async () => buttons("Sign Out")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts/claude/sign-out", { method: "POST", body: JSON.stringify({ login: "claude@example.com" }) });
});

it.each([false, true])("retries a failed drain with its recorded destination when Main is %s", async (main) => {
  await render();
  state.instances[1]!.accountMain = main;
  state.instances[1]!.drain = { destinationId: "claude", phase: "failed" };
  await update();
  expect(buttons("Retry Sign Out")).toHaveLength(1);
  expect(buttons("Retry Sign Out")[0]!.disabled).toBe(false);
  await act(async () => buttons("Retry Sign Out")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts/account-1/sign-out", {
    method: "POST", body: JSON.stringify({ destinationId: "claude" }),
  });
});

it("brings an opened phone menu into view, never while closing", async () => {
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- a partial MediaQueryList, as the tests below build it.
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: !query.includes("reduce"), addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList));
  await render();
  const row = host.querySelector('[data-connection-account="account-1"]')!;
  const menu = () => row.querySelector<HTMLButtonElement>("[data-connection-menu]")!;
  const scrolled = spyReveal();
  try {
    await act(async () => menu().click());
    expect(scrolled).not.toHaveBeenCalled();
    await landFold(row.querySelector("[data-fold]")!);
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(row.querySelector("[data-fold] > div > div"));
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
    vi.useFakeTimers();
    await act(async () => menu().click());
    await act(async () => vi.advanceTimersByTime(PRESENCE_EXIT_MS));
    expect(scrolled).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    scrolled.mockRestore();
  }
});

it("drops Sign Out from an open phone menu when the account starts draining", async () => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList);
  await render();
  const row = host.querySelector('[data-connection-account="account-1"]')!;
  await act(async () => row.querySelector<HTMLButtonElement>("[data-connection-menu]")!.click());
  expect(buttons("Sign Out")).toHaveLength(1);
  state.instances[1]!.drain = { destinationId: "claude", phase: "draining" };
  await update();
  expect(row.querySelector('[role="status"]')?.textContent).toBe("Signing out…");
  expect(buttons("Sign Out")).toHaveLength(0);
  expect(buttons("Retry Sign Out")).toHaveLength(0);
});

it.each(["en", "ko"] as const)("submits a managed Claude browser code without exposing it in %s", async (locale) => {
  persistPreference(locale);
  await render();
  state.instances[1] = { ...engine("account-1", false), loginState: "pending" };
  request.mockImplementation(async (path: string) => path === "/api/accounts/account-1/sign-in"
    ? { state: "pending", url: "https://claude.com/cai/oauth/authorize?code=true", inputGeneration: 7 } : {});
  await update();
  await update();
  const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(input).not.toBeNull();
  expect(input.placeholder).toBe(locale === "en" ? "Paste the code here" : "여기에 코드를 붙여넣으세요");
  expect(host.textContent).toContain(locale === "en" ? "Sign in with your browser" : "브라우저로 로그인하세요");
  await act(async () => {
    input.value = "returned-code#state";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  request.mockResolvedValue({});
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(request).toHaveBeenCalledWith("/api/accounts/account-1/sign-in/code", {
    method: "POST", body: JSON.stringify({ code: "returned-code#state", generation: 7 }),
  });
  expect(host.textContent).not.toContain("returned-code#state");
  expect(input.value).toBe("");
});

it.each([
  ["signed in", {}], ["being checked", { snapshot: { state: "checking" as const } }], ["stopped", { accountState: "stopped" as const }],
])("keeps a waiting sign-in's link, code box and Cancel while its account reads as %s", async (_, reads) => {
  await render();
  state.instances[1] = { ...engine("account-1", false), loginState: "pending" };
  request.mockImplementation(async (path: string) => path === "/api/accounts/account-1/sign-in"
    ? { state: "pending", url: "https://accounts.google.com/o/oauth2/auth", inputGeneration: 7 } : {});
  await update();
  await update();
  state.instances = state.instances.map((account) => account.instanceId === "account-1" ? { ...engine("account-1"), loginState: "pending", ...reads } : account);
  await update();
  await update();
  const row = host.querySelector('[data-connection-account="account-1"]')!;
  expect(row.querySelector("a")?.getAttribute("href")).toBe("https://accounts.google.com/o/oauth2/auth");
  expect(row.querySelector('input[type="password"]')).not.toBeNull();
  expect([...row.querySelectorAll("button")].map((button) => button.textContent)).toContain("Cancel");
  state.instances = state.instances.map((account) => account.instanceId === "account-1" ? { ...engine("account-1"), loginState: "complete" } : account);
  await update();
  expect(host.querySelector('input[type="password"]')).toBeNull();
  expect(host.querySelector('[data-connection-account="account-1"]')!.textContent).toContain("account-1@example.com");
});

it("leaves a signed-in row as it is while another device signs it in with its own browser", async () => {
  await render();
  Object.assign(window, { ogb: undefined });
  // SAFETY: the width check reads only these members.
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.assign(new EventTarget(), { matches: true }) as MediaQueryList);
  state.instances = state.instances.map((account) => account.instanceId === "account-1" ? { ...engine("account-1"), loginState: "pending", loginOpensBrowser: true } : account);
  await update();
  const row = host.querySelector('[data-connection-account="account-1"]')!;
  expect(row.textContent).toContain("account-1@example.com");
  expect([...row.querySelectorAll("button")].map((button) => button.textContent)).toContain("Sign Out");
});

it("writes the code box in its row's text size, and at the size a phone does not zoom into", async () => {
  await render();
  state.instances[1] = { ...engine("account-1", false), loginState: "pending" };
  request.mockImplementation(async (path: string) => path === "/api/accounts/account-1/sign-in" ? { state: "pending", inputGeneration: 7 } : {});
  await update();
  await update();
  expect([...host.querySelector('input[type="password"]')!.classList]).toEqual(expect.arrayContaining(["text-[12px]", "max-md:text-[16px]"]));
});

it("uses browser login when Claude does not advertise device login", async () => {
  await render(1);
  state.instances[0]!.install = { login: { args: ["auth", "login"] } };
  await update();
  await act(async () => buttons("Add Account")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts", { method: "POST", body: JSON.stringify({ of: "claude", device: false }) });
});

it("keeps computer-only guidance for account creation on a phone without device login", async () => {
  await render(1);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  state.instances[0]!.install = { login: { args: ["auth", "login"] } };
  await update();
  expect(buttons("Add Account")).toHaveLength(0);
  expect(host.textContent).toContain("Add on computer");
  expect(request).not.toHaveBeenCalledWith("/api/accounts", expect.anything());
});

it.each([
  ["phone", true, false, true], ["desktop browser", false, false, false], ["desktop app", false, true, false],
] as const)("adds a Claude account with phone login only on a phone (%s)", async (_surface, narrow, bridge, device) => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: narrow } as MediaQueryList);
  if (bridge) vi.stubGlobal("ogb", { platform: "win32" });
  await render(1);
  state.instances[0]!.install = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "claudeAgent")!.install;
  await update();
  await act(async () => buttons("Add Account")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts", { method: "POST", body: JSON.stringify({ of: "claude", device }) });
});

it("keeps device login for a Codex account added in a desktop browser", async () => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  await render(1);
  state.instances[0]!.install = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "codex")!.install;
  await update();
  await act(async () => buttons("Add Account")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts", { method: "POST", body: JSON.stringify({ of: "claude", device: true }) });
});

it("keeps the failure line after an added account rejects its code and its row is retired", async () => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  await render(1);
  state.instances[0]!.install = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "claudeAgent")!.install;
  await update();
  let failed = false;
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/accounts" && init?.method === "POST") {
      failed = false;
      state.instances.push({ ...engine("new", false), accountState: "pending", install: state.instances[0]!.install, loginState: "pending" });
      return { id: "new" };
    }
    if (path === "/api/accounts/new/sign-in/code") { failed = true; state.instances = state.instances.filter((row) => row.instanceId !== "new"); return {}; }
    if (path === "/api/accounts/new/sign-in") return failed ? { state: "failed", error: "code_refused" } : { state: "pending", url: "https://example.test/login", inputGeneration: 4 };
    return {};
  });
  vi.useFakeTimers();
  await act(async () => buttons("Add Account")[0]!.click());
  await update();
  const input = host.querySelector<HTMLInputElement>("input[type=password]")!;
  await act(async () => { input.value = "expired-code"; input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(failed).toBe(true);
  await update();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await update();
  expect(host.querySelector('[data-connection-account="new"]')).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("That code didn't work. Sign in again for a new one.");
  expect(buttons("Add Account")[0]!.disabled).toBe(false);
  await act(async () => buttons("Add Account")[0]!.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("keeps the failure line when Connections remounts before the added account rejects its code", async () => {
  // SAFETY: the phone check reads only `matches`.
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  await render(1);
  state.instances[0]!.install = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "claudeAgent")!.install;
  await update();
  let failed = false;
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/accounts" && init?.method === "POST") {
      failed = false;
      state.instances.push({ ...engine("new", false), accountState: "pending", install: state.instances[0]!.install, loginState: "pending" });
      return { id: "new" };
    }
    if (path === "/api/accounts/new/sign-in/code") { failed = true; state.instances = state.instances.filter((row) => row.instanceId !== "new"); return {}; }
    if (path === "/api/accounts/new/sign-in") return failed ? { state: "failed" } : { state: "pending", url: "https://example.test/login", inputGeneration: 4 };
    return {};
  });
  vi.useFakeTimers();
  await act(async () => buttons("Add Account")[0]!.click());
  await update();
  await act(async () => root.unmount());
  root = createRoot(host);
  await update();
  const input = host.querySelector<HTMLInputElement>("input[type=password]")!;
  await act(async () => { input.value = "expired-code"; input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(failed).toBe(true);
  await update();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await update();
  expect(host.querySelector('[data-connection-account="new"]')).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Didn't finish. Try again.");
  expect(buttons("Add Account")[0]!.disabled).toBe(false);
});

it("shows the failure line once when the user returns after the failed added account has retired", async () => {
  // SAFETY: the phone check reads only `matches`.
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  await render(1);
  state.instances[0]!.install = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "claudeAgent")!.install;
  await update();
  let failed = false;
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/accounts" && init?.method === "POST") {
      failed = false;
      state.instances.push({ ...engine("new", false), accountState: "pending", install: state.instances[0]!.install, loginState: "pending" });
      return { id: "new" };
    }
    if (path === "/api/accounts/new/sign-in/code") return {};
    if (path === "/api/accounts/new/sign-in") return failed ? { state: "failed" } : { state: "pending", url: "https://example.test/login", inputGeneration: 4 };
    return {};
  });
  vi.useFakeTimers();
  await act(async () => buttons("Add Account")[0]!.click());
  await update();
  const input = host.querySelector<HTMLInputElement>("input[type=password]")!;
  await act(async () => { input.value = "expired-code"; input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  // The user leaves Connections; the provider rejects the code (or times out) and the row retires meanwhile.
  await act(async () => root.unmount());
  failed = true;
  state.instances = state.instances.filter((row) => row.instanceId !== "new");
  root = createRoot(host);
  await update();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await update();
  expect(host.querySelector('[data-connection-account="new"]')).toBeNull();
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Didn't finish. Try again.");
  expect(buttons("Add Account")[0]!.disabled).toBe(false);
  await act(async () => root.unmount());
  root = createRoot(host);
  await update();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("stops waiting on an addition the server no longer knows", async () => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  await render(1);
  state.instances[0]!.install = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "claudeAgent")!.install;
  await update();
  let known = true;
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/accounts" && init?.method === "POST") {
      state.instances.push({ ...engine("new", false), accountState: "pending", install: state.instances[0]!.install, loginState: "pending" });
      return { id: "new" };
    }
    if (path === "/api/accounts/new/sign-in") {
      if (!known) throw Object.assign(new Error("Unknown account"), { status: 404 });
      return { state: "pending", url: "https://example.test/login", inputGeneration: 4 };
    }
    return {};
  });
  vi.useFakeTimers();
  await act(async () => buttons("Add Account")[0]!.click());
  await update();
  await act(async () => root.unmount());
  known = false;
  state.instances = state.instances.filter((row) => row.instanceId !== "new");
  root = createRoot(host);
  await update();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  const polls = () => request.mock.calls.filter(([path]) => path === "/api/accounts/new/sign-in").length;
  const after = polls();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(polls()).toBe(after);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("adds Claude accounts and signs Gemini in from a phone with their real login commands", async () => {
  await render(1);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  const install = (kind: string) => BUILT_IN_DRIVERS.find((driver) => driver.driverKind === kind)!.install;
  state.instances[0]!.install = install("claudeAgent");
  state.instances.push({ ...engine("gemini", false), accountOf: undefined, accountMain: undefined, accountState: undefined, driverKind: "antigravityAgent", displayName: "Gemini", install: install("antigravityAgent") });
  await update();
  expect(host.querySelector("[data-computer-only]")).toBeNull();
  await act(async () => buttons("Add Account")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts", { method: "POST", body: JSON.stringify({ of: "claude", device: true }) });
  await act(async () => buttons("Sign In")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/instances/gemini/sign-in", { method: "POST", body: JSON.stringify({ device: true }) });
});

it.each([
  ["en", "Add on computer", "Sign in on computer"],
  ["ko", "컴퓨터에서 추가", "컴퓨터에서 로그인"],
] as const)("puts a computer-only action in the engine header's slot as a muted label, never a line below, in %s", async (locale, add, signIn) => {
  persistPreference(locale);
  await render(2);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  state.instances[0]!.install = { login: { args: ["auth", "login"] } };
  state.instances.push({ ...engine("gemini", false), accountOf: undefined, accountMain: undefined, accountState: undefined, driverKind: "antigravityAgent", displayName: "Gemini", install: { login: { args: ["login"] } } });
  await update();
  for (const [id, label] of [["claude", add], ["gemini", signIn]] as const) {
    const group = host.querySelector(`[data-engine-row="${id}"]`)!;
    const slot = group.querySelector("[data-engine-head] [data-engine-slot]");
    expect(slot?.textContent, id).toBe(label);
    expect(slot!.querySelector("button")).toBeNull();
    expect(group.textContent!.split(label)).toHaveLength(2);
  }
  for (const slot of host.querySelectorAll("[data-connection-account] .justify-end")) expect(slot.classList.contains("whitespace-nowrap")).toBe(true);
});

it("offers recovery for a stopped account whose credentials remain valid", async () => {
  await render();
  state.instances[1]!.accountState = "stopped";
  await update();
  expect(buttons("Sign In")).toHaveLength(1);
  await act(async () => buttons("Sign In")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/instances/account-1/sign-in", { method: "POST", body: JSON.stringify({ device: false }) });
});


it.each(["en", "ko"] as const)("keeps pushed rows without a Main tag or account-list GET in %s", async (locale) => {
  persistPreference(locale);
  await render();
  const tag = locale === "en" ? "Main" : "기본";
  expect(host.textContent).toContain("claude@example.com");
  expect(host.textContent).not.toContain(tag);
  expect(request).not.toHaveBeenCalledWith("/api/accounts");
  state.instances = state.instances.map((account) => ({ ...account, accountMain: account.instanceId === "account-1" }));
  await update();
  expect(host.textContent).toContain("account-1@example.com");
  expect(host.textContent).not.toContain(tag);
  expect(request).not.toHaveBeenCalledWith("/api/accounts");
});

it("shows an accepted account as soon as the server pushes its signed-in row", async () => {
  await render(1);
  state.instances = [...state.instances, { ...engine("new", false), accountState: "pending" }];
  await update();
  expect(host.textContent).not.toContain("new@example.com");
  state.instances = [state.instances[0]!, engine("new")];
  await update();
  expect(host.textContent).toContain("new@example.com");
  expect(request).not.toHaveBeenCalledWith("/api/accounts");
});

it("swaps the header slot between the computer-only label and Add Account, with no fold", async () => {
  await render(2);
  let phone = true;
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: phone && query.includes("max-width") }) as MediaQueryList);
  state.instances[0]!.install = { login: { args: ["auth", "login"] } };
  await update();
  const slot = () => host.querySelector('[data-engine-row="claude"] [data-engine-slot]');
  expect(slot()?.textContent).toBe("Add on computer");
  expect(host.querySelector('[data-engine-row="claude"] [data-fold]')).toBeNull();
  phone = false;
  await update();
  expect(slot()?.textContent).toBe("Add Account");
  expect(host.querySelector('[data-engine-row="claude"] [data-fold]')).toBeNull();
});

it("keeps the Claude section, Add Account and the added accounts after the base signs out, never Not Installed", async () => {
  await render(3);
  state.instances = state.instances.map((account) => account.instanceId === "claude" ? { ...account, accountMain: false, snapshot: { state: "available", authenticated: false } } : account);
  await update();
  const section = host.querySelector('[data-engine-row="claude"]')!;
  expect(section.querySelector("[data-engine-head]")?.textContent).toContain("Claude");
  expect([...section.querySelectorAll<HTMLElement>("[data-connection-account]")].map((node) => node.dataset.connectionAccount)).toEqual(["claude", "account-1", "account-2"]);
  expect(buttons("Add Account")).toHaveLength(1);
  expect(section.querySelector('[data-connection-account="claude"]')!.textContent).toContain("Sign In");
  expect(host.textContent).not.toMatch(/Not Installed|More Engines/);
});

it.each(["claudeAgent", "codex", "grokAgent"])("adds a %s account and signs a signed-out one in with the code flow from another PC's window", async (kind) => {
  // SAFETY: the phone check reads only `matches`.
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  vi.stubGlobal("location", new URL("https://home.tail1234.ts.net/"));
  await render(2);
  const { install } = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === kind)!;
  for (const account of state.instances) account.install = install;
  state.instances[1] = { ...engine("account-1", false), install };
  await update();
  expect(host.querySelector("[data-computer-only]")).toBeNull();
  await act(async () => buttons("Add Account")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/accounts", { method: "POST", body: JSON.stringify({ of: "claude", device: true }) });
  await act(async () => buttons("Sign In")[0]!.click());
  expect(request).toHaveBeenCalledWith("/api/instances/account-1/sign-in", { method: "POST", body: JSON.stringify({ device: true }) });
});
