import "./ProfileFields.test-dom.ts";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { AI_PROGRESS_MS } from "@/lib/ai-updates";
import { resetFirstInstalls } from "@/lib/first-install";
import type { InstanceInfo } from "@/state/store";
import type { FirstInstall } from "../../shared/provider-update";

const { mockInstances, refreshInstances, dispatch } = vi.hoisted(() => {
  const row = (instanceId: string, driverKind: string, displayName: string): InstanceInfo => ({
    instanceId,
    driverKind,
    displayName,
    snapshot: { state: "available", authenticated: true },
    models: { default: "default", options: [] },
    cliDefault: instanceId,
  });
  return {
    dispatch: vi.fn(),
    refreshInstances: vi.fn(async (): Promise<InstanceInfo[] | undefined> => undefined),
    mockInstances: [
      row("claude", "claudeAgent", "Claude"),
      row("kimi", "kimiAgent", "Kimi"),
      row("codex", "codex", "Codex"),
      row("grok", "grokAgent", "Grok"),
      row("gemini", "geminiAgent", "Gemini API"),
      row("antigravity", "antigravityAgent", "Gemini (Antigravity)"),
      row("muse", "museAgent", "Meta Muse"),
      row("hermes", "hermesAgent", "Hermes"),
    ],
  };
});

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({
      state: { instances: mockInstances },
      refreshInstances,
      dispatch,
    }),
    useOptionalStoreDispatch: () => dispatch,
  };
});

import { landFold, spyReveal } from "./Fold.test-land";
import { EngineRow, EnginesSettings, isEngineConnected } from "./EnginesSettings";
import { EngineSetup } from "./EngineSetup";
import { ROW_BUTTON } from "./SettingsPrimitives";

applyLocale("en");

beforeEach(() => {
  resetFirstInstalls();
  // No hidden install here unless a test gives one, so the window opens.
  globalThis.fetch = async () => Response.json({ error: "no hidden install" }, { status: 404 });
});

it.each([{ state: "checking" }, { state: "unavailable" }, { state: "unavailable", cliMissing: false }] as const)(
  "never renders an install command without a confirmed miss %j", (snapshot) => {
    const props = { instance: instance({ snapshot, install: { command: { win32: "install-cli" } } }) };
    for (const component of [EngineRow, EngineSetup]) {
      const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(component, props)));
      expect(html).not.toContain("Install");
      expect(html).not.toContain("install-cli");
    }
  },
);

it.each(["Settings", "model picker"])("installs from the %s in the same row as the first setup, with Git in it and no window", async (surface) => {
  const previous = window.ogb;
  const openEngineInstall = vi.fn(async () => "running" as const);
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall } });
  const claude = mockInstances.find((row) => row.instanceId === "claude")!;
  const before = { ...claude };
  Object.assign(claude, { snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-claude" }, login: { args: ["login"] } } });
  let installs: Record<string, FirstInstall> = {};
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push(url);
      installs = { claudeAgent: { status: "installing", lines: [] }, git: { status: "installing", lines: [] } };
    }
    return Response.json(url === "/api/instances" ? { instances: mockInstances } : { installs });
  });
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = () => act(async () => root.render(createElement(I18nProvider, null, surface === "Settings" ? createElement(EnginesSettings) : createElement(EngineSetup, { instance: { ...claude } }))));
  const tick = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(AI_PROGRESS_MS); }); await show(); };
  const button = (label: string) => [...host.querySelectorAll("button")].find((each) => each.textContent === label)!;
  const text = () => (surface === "Settings" ? host.querySelector('[data-engine-row="claude"]')! : host.firstElementChild!).textContent;
  try {
    await show();
    if (surface === "Settings") await act(async () => button("More Engines").click());
    await act(async () => { const install = button("Install"); install.click(); install.click(); });
    expect(posts).toEqual(["/api/instances/claude/install"]);
    expect(text()).toBe("Installing ClaudeIncludes Git, a free tool Claude uses.Cancel");
    installs = { claudeAgent: { status: "failed", reason: "offline", lines: [] }, git: { status: "installing", lines: [] } };
    await tick();
    expect(text()).toContain("ClaudeThere's no internet connection.Try AgainConnect to the internet, then click Try Again.");
    expect(host.querySelector("code")!.textContent).toBe("install-claude");
    expect(host.querySelectorAll('[aria-label="Copy Command"]')).toHaveLength(1);
    expect(button("Install")).toBeUndefined();
    await act(async () => host.querySelector<HTMLButtonElement>("button.bg-danger\\/8")!.click());
    expect(text()).toContain("Installing Claude");
    installs = { claudeAgent: { status: "installed", lines: [] }, git: { status: "installing", lines: [] } };
    claude.snapshot = { state: "available", authenticated: false };
    await tick();
    expect(host.textContent).not.toContain("Installing Claude");
    expect(host.textContent).toContain("Git is still installing. You don't need to wait.");
    installs = { ...installs, git: { status: "failed", lines: [] } };
    await tick();
    expect(host.textContent).toContain("Git wasn't installed. Claude works without it. Try Again");
    expect(openEngineInstall).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    Object.assign(claude, before);
    delete claude.install;
    resetFirstInstalls();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.ogb = previous;
  }
});

it("opens the window of the AI shown on Try Again, not of the one pressed before it", async () => {
  const previous = window.ogb;
  const openEngineInstall = vi.fn(async () => "running" as const);
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall } });
  const missing = (instanceId: string, driverKind: string, displayName: string) => ({
    ...mockInstances[0]!, instanceId, driverKind, displayName, snapshot: { state: "unavailable" as const, cliMissing: true }, install: { command: { win32: "install-" + instanceId } },
  });
  const [claude, codex] = [missing("claude", "claudeAgent", "Claude"), missing("codex", "codex", "Codex")];
  let installs: Record<string, FirstInstall> = {};
  let refuses = false;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST" && refuses) return Response.json({ error: "not here" }, { status: 404 });
    if (init?.method === "POST") installs[url.includes("codex") ? "codex" : "claudeAgent"] = { status: "failed", reason: "offline", lines: [] };
    return Response.json(url === "/api/instances" ? { instances: [claude, codex] } : { installs });
  });
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  // The model picker keeps one setup card and changes the AI in it.
  const show = (row: InstanceInfo) => act(async () => root.render(createElement(I18nProvider, null, createElement(EngineSetup, { instance: row }))));
  const press = (label: string) => act(async () => [...host.querySelectorAll("button")].find((each) => each.textContent?.includes(label))!.click());
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(AI_PROGRESS_MS); });
  try {
    for (const row of [codex, claude]) {
      await show(row);
      await press("Install");
      await tick();
    }
    refuses = true;
    await show(codex);
    await press("Try Again");
    await tick();
    expect(openEngineInstall.mock.calls).toEqual([["codex"]]);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.ogb = previous;
  }
});

it.each(["settings", "onboarding"])("guards the %s install until the bridge settles, including after copy feedback resets", async (surface) => {
  const previous = window.ogb;
  let finish!: (status: "running") => void;
  const openEngineInstall = vi.fn(() => new Promise<"running">((resolve) => { finish = resolve; }));
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall } });
  const host = document.createElement("div");
  const root = createRoot(host);
  vi.useFakeTimers();
  try {
    const props = { instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-cli" } } }) };
    await act(async () => root.render(createElement(I18nProvider, null, createElement(surface === "settings" ? EngineRow : EngineSetup, props))));
    const button = () => [...host.querySelectorAll("button")].find((node) => /Install|Terminal opened/.test(node.textContent!))!;
    await act(async () => button().click());
    expect(openEngineInstall).toHaveBeenCalledTimes(1);
    if (surface === "onboarding") {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Copy Command"]')!.click());
    }
    await act(async () => vi.advanceTimersByTime(2300));
    await act(async () => button().click());
    expect(openEngineInstall).toHaveBeenCalledTimes(1);
    expect(button().disabled).toBe(true);
    await act(async () => finish("running"));
    expect(button().disabled).toBe(false);
  } finally {
    await act(async () => { finish?.("running"); });
    await act(async () => root.unmount());
    vi.useRealTimers();
    window.ogb = previous;
  }
});

it.each(["settings", "onboarding"])("keeps %s install retryable after a rejected bridge and blocked clipboard", async (surface) => {
  const previous = window.ogb;
  const openEngineInstall = vi.fn(async () => { throw new Error("No handler registered"); });
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("blocked"));
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const props = { instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-cli" } } }) };
    await act(async () => root.render(createElement(I18nProvider, null, createElement(surface === "settings" ? EngineRow : EngineSetup, props))));
    const button = () => [...host.querySelectorAll("button")].find((node) => /Install/.test(node.textContent!))!;
    await act(async () => button().click());
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    expect(openEngineInstall).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    copy.mockRestore();
    window.ogb = previous;
  }
});

it.each([
  ["settings", "win32", true, false],
  ["onboarding", "win32", true, false],
  ["settings", "darwin", true, true],
  ["onboarding", "darwin", true, true],
  ["settings", "win32", false, true],
  ["onboarding", "win32", false, true],
  ["settings", "browser", false, true],
  ["onboarding", "browser", false, true],
] as const)("shows accurate %s prerequisites on %s (one-click %s)", (surface, platform, oneClick, needsNode) => {
  const previous = window.ogb;
  Object.assign(window, { ogb: platform === "browser" ? undefined : { platform, ...(oneClick && { openEngineInstall: vi.fn() }), openInstallTerminal: vi.fn() } });
  try {
    const props = { instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { needsNode: true, command: { win32: "npm install -g official", darwin: "npm install -g official", linux: "npm install -g official" } } }) };
    const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(surface === "settings" ? EngineRow : EngineSetup, props)));
    expect(html.includes("Requires Node.js and npm.")).toBe(needsNode);
    if (surface === "onboarding") {
      expect(html.includes("The command is copied when Terminal opens.")).toBe(!oneClick && platform !== "browser");
      if (platform === "browser") expect(html).toContain("Copy Command");
    }
  } finally {
    window.ogb = previous;
  }
});

it.each([["settings", false], ["onboarding", false], ["settings", true], ["onboarding", true]] as const)("shows the %s docs link when clipboard fails (bridge rejects: %s)", async (surface, rejects) => {
  const previous = window.ogb;
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("clipboard blocked"));
  Object.assign(window, { ogb: { platform: "win32", ...(rejects && { openEngineInstall: async () => { throw new Error("no handler"); } }) } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const props = { instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-cli" }, docsUrl: "https://example.com/install" } }) };
    await act(async () => root.render(createElement(I18nProvider, null, createElement(surface === "settings" ? EngineRow : EngineSetup, props))));
    await act(async () => [...host.querySelectorAll("button")].find((button) => /Install|Copy command/i.test(button.textContent!))!.click());
    const link = [...host.querySelectorAll("a")].find((node) => node.textContent === "Install");
    expect(link?.href).toBe("https://example.com/install");
    expect(link?.target).toBe("_blank");
    expect(host.textContent).not.toContain("Command copied");
  } finally {
    await act(async () => root.unmount());
    copy.mockRestore();
    window.ogb = previous;
  }
});

it.each(["settings", "onboarding"])("starts %s install with only the instance id", async (surface) => {
  const previous = window.ogb;
  const openEngineInstall = vi.fn(async () => "running" as const);
  const openInstallTerminal = vi.fn(async () => true);
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall, openInstallTerminal } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const props = { instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "untrusted renderer command" }, signInCommand: "official login" } }) };
    await act(async () => root.render(createElement(I18nProvider, null, createElement(surface === "settings" ? EngineRow : EngineSetup, props))));
    await act(async () => [...host.querySelectorAll("button")].find((button) => /Install/.test(button.textContent!))!.click());
    expect(openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
    expect(openInstallTerminal).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Terminal opened");
    expect(host.textContent).toContain("Follow the sign-in steps in Terminal or your browser, then return here.");
    expect(host.textContent).not.toContain("Paste the command");
  } finally {
    await act(async () => root.unmount());
    window.ogb = previous;
  }
});

it.each([
  ["settings", undefined, undefined],
  ["onboarding", undefined, undefined],
  ["settings", "official login YOUR_API_KEY", undefined],
  ["onboarding", "official login", "inject"],
] as const)("shows a neutral running line when %s install has no sign-in (%s, %s)", async (surface, signInCommand, intent) => {
  const previous = window.ogb;
  const openEngineInstall = vi.fn(async () => "running" as const);
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const props = { intent, instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "npm install -g official" }, signInCommand } }) };
    await act(async () => root.render(createElement(I18nProvider, null, createElement(surface === "settings" ? EngineRow : EngineSetup, props))));
    await act(async () => [...host.querySelectorAll("button")].find((button) => /Install/.test(button.textContent!))!.click());
    expect(host.textContent).toContain("Installing in Terminal.");
    expect(host.textContent).not.toContain("Follow the sign-in steps");
  } finally {
    await act(async () => root.unmount());
    window.ogb = previous;
  }
});

it("starts inject setup install without the sign-in step", async () => {
  const previous = window.ogb;
  const openEngineInstall = vi.fn(async () => "running" as const);
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const props = { intent: "inject" as const, instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "npm install -g official" } } }) };
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineSetup, props))));
    await act(async () => [...host.querySelectorAll("button")].find((button) => /Install/.test(button.textContent!))!.click());
    expect(openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude", true);
  } finally {
    await act(async () => root.unmount());
    window.ogb = previous;
  }
});

it("keeps onboarding install available when only the copy action fails", async () => {
  const previous = window.ogb;
  const openEngineInstall = vi.fn(async () => "running" as const);
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("clipboard blocked"));
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineSetup, {
      instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-cli" }, docsUrl: "https://example.com/install" } }),
    }))));
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.getAttribute("aria-label")?.toLowerCase() === "copy command")!.click());
    await act(async () => [...host.querySelectorAll("button")].find((button) => /Install/.test(button.textContent!))!.click());
    expect(openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
    expect(host.textContent).toContain("Terminal opened");
  } finally {
    await act(async () => root.unmount());
    copy.mockRestore();
    window.ogb = previous;
  }
});

it.each([["settings", false], ["onboarding", false], ["settings", true], ["onboarding", true]] as const)("falls back to the old bridge when %s install rejects (real failure: %s)", async (surface, real) => {
  const previous = window.ogb;
  const failure = new Error(real ? "Could not resolve engine install" : "Error invoking remote method 'engine:install': Error: No handler registered for 'engine:install'");
  const openEngineInstall = vi.fn(async () => { throw failure; });
  const openInstallTerminal = vi.fn(async () => true);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall, openInstallTerminal } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const props = { instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-cli" } } }) };
    await act(async () => root.render(createElement(I18nProvider, null, createElement(surface === "settings" ? EngineRow : EngineSetup, props))));
    await act(async () => [...host.querySelectorAll("button")].find((button) => /Install/.test(button.textContent!))!.click());
    expect(openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
    expect(openInstallTerminal).toHaveBeenCalledExactlyOnceWith("install-cli");
    expect(host.textContent).toContain("Paste the command in Terminal and press Enter.");
    if (real) expect(log).toHaveBeenCalledWith(expect.any(String), failure);
    else expect(log).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    log.mockRestore();
    window.ogb = previous;
  }
});

it.each(["en", "ko"] as const)("says a settings install failed when no docs link is offered (%s)", async (locale) => {
  const previous = window.ogb;
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("clipboard blocked"));
  Object.assign(window, { ogb: { platform: "win32" } });
  applyLocale(locale);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(EngineRow, {
      instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-cli" } } }),
    })));
    const install = () => [...host.querySelectorAll("button")].find((button) => button.textContent === (locale === "en" ? "Install" : "설치"));
    await act(async () => install()!.click());
    expect(host.querySelector("[aria-live]")?.textContent).toBe(locale === "en"
      ? "Installing didn't finish. You can try again."
      : "설치가 끝나지 않았어요. 다시 해 볼 수 있어요.");
    expect(install()).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    applyLocale("en");
    copy.mockRestore();
    window.ogb = previous;
  }
});

it.each(["grokAgent", "museAgent", "antigravityAgent"])("signs %s out on one click while guarding a slow logout", async (driverKind) => {
  const connected = instance({ instanceId: driverKind, driverKind, install: { login: { args: ["login"] }, logout: ["logout"] } });
  const signedOut = { ...connected, snapshot: { state: "available" as const, authenticated: false } };
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    if (init?.method === "POST") { await gate; return new Response("{}"); }
    return new Response(JSON.stringify({ instances: [signedOut] }));
  });
  const onUpdated = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { instance: connected, onUpdated }))));
    const button = host.querySelector("button")!;
    await act(async () => button.click());
    expect(button.disabled).toBe(true);
    await act(async () => button.click());
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect([...host.querySelectorAll("button")].at(-1)?.textContent).toBe("Sign In");
    expect(onUpdated).toHaveBeenCalledExactlyOnceWith(signedOut);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    finish();
    await act(async () => root.unmount());
    fetch.mockRestore();
  }
});

it.each(["grokAgent", "museAgent", "antigravityAgent"])("flips %s to Sign In once its sign-out answers, while a probe of every engine still runs", async (driverKind) => {
  const connected = instance({ instanceId: driverKind, driverKind, install: { login: { args: ["login"] }, logout: ["logout"] },
    snapshot: { state: "available", authenticated: true, account: "ed@example.com" } });
  const signedOut = { ...connected, snapshot: { state: "available" as const, authenticated: false } };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => init?.method === "POST" ? Promise.resolve(new Response("{}"))
    : /[?&](refresh|rescan)=1/.test(String(url)) ? new Promise<Response>(() => {}) : Promise.resolve(new Response(JSON.stringify({ instances: [signedOut] }))));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { instance: connected }))));
    await act(async () => host.querySelector("button")!.click());
    const button = [...host.querySelectorAll("button")].at(-1)!;
    expect(button.textContent).toBe("Sign In");
    expect(button.disabled).toBe(false);
    expect(host.textContent).not.toContain("ed@example.com");
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
  }
});

it.each(["museAgent", "antigravityAgent"])("names the login %s showed on Sign Out, and redraws the one another client put there with no error", async (driverKind) => {
  const shown = instance({ instanceId: driverKind, driverKind, install: { login: { args: ["login"] }, logout: ["logout"] },
    snapshot: { state: "available", authenticated: true, account: "old@example.com" } });
  const replaced = { ...shown, snapshot: { state: "available" as const, authenticated: true, account: "new@example.com" } };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => init?.method === "POST"
    ? Response.json({ error: "changed", code: "login-changed" }, { status: 409 }) : Response.json({ instances: [replaced] }));
  refreshInstances.mockResolvedValueOnce([replaced]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { instance: shown }))));
    await act(async () => host.querySelector("button")!.click());
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({ login: "old@example.com" });
    expect(host.querySelector("[data-account-email]")?.textContent).toBe("new@example.com");
    expect(host.querySelector("button")?.textContent).toBe("Sign Out");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
  }
});

it("shows the Gemini account once its browser sign-in finishes, with no reopen", async () => {
  vi.useFakeTimers();
  const signedOut = instance({ instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", install: { login: { args: ["login"] }, logout: ["logout"] },
    snapshot: { state: "available", authenticated: false } });
  let row: InstanceInfo = { ...signedOut, loginState: "pending" };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => init?.method === "POST"
    ? new Response(JSON.stringify({ url: "https://accounts.google.com/o/oauth2/auth" })) : new Response(JSON.stringify({ instances: [row] })));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { instance: signedOut }))));
    const buttons = [...host.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Add key", "Sign In"]);
    await act(async () => buttons[1]!.click());
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/api/config"))).toBe(false);
    expect(host.textContent).toContain("Sign in with your browser");
    row = { ...signedOut, snapshot: { state: "available", authenticated: true, account: "ed@example.com" } };
    await act(async () => vi.advanceTimersByTime(2000));
    expect(host.querySelector("[data-account-email]")?.textContent).toBe("ed@example.com");
    expect(host.querySelector("button")?.textContent).toBe("Sign Out");
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    vi.useRealTimers();
  }
});

it("moves a Gemini key user back to the Google login before Sign In starts", async () => {
  const signedOut = instance({ instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", install: { login: { args: ["login"] }, logout: ["logout"] },
    snapshot: { state: "available", authenticated: false } });
  const calls: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    calls.push(`${init?.method ?? "GET"} ${String(url)} ${init?.body ?? ""}`);
    return init?.method === "PUT" ? Response.json({ gemini: { configured: false, chatAuth: "login" } })
      : init?.method === "POST" ? Response.json({ url: "https://accounts.google.com/o/oauth2/auth" }) : Response.json({ instances: [signedOut] });
  });
  dispatch.mockClear();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { instance: signedOut, keyMode: true }))));
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Sign In")!.click());
    expect(calls[0]).toBe(`PUT /api/config ${JSON.stringify({ gemini: { chatAuth: "login" } })}`);
    expect(calls[1]).toMatch(/^POST \/api\/instances\/antigravity\/sign-in/);
    expect(dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { gemini: { configured: false, chatAuth: "login" } } });
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
  }
});

it("switches a connected Gemini key back to Google login without touching the key", async () => {
  const calls: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    calls.push(`${init?.method ?? "GET"} ${String(url)} ${init?.body ?? ""}`);
    return Response.json({ gemini: { configured: true, chatAuth: "login" } });
  });
  dispatch.mockClear();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { keyMode: true,
      instance: instance({ instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", install: { login: { args: ["login"] }, logout: ["logout"] },
        snapshot: { state: "available", authenticated: true } }),
    }))));
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Use Google login")!.click());
    expect(calls).toEqual([`PUT /api/config ${JSON.stringify({ gemini: { chatAuth: "login" } })}`]);
    expect(dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { gemini: { configured: true, chatAuth: "login" } } });
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
  }
});

it("moves a signed-out Gemini login back onto its saved key without asking for it again", async () => {
  const calls: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    calls.push(`${init?.method ?? "GET"} ${String(url)} ${init?.body ?? ""}`);
    return Response.json({ gemini: { configured: true, chatAuth: "key" } });
  });
  dispatch.mockClear();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { savedKey: true,
      instance: instance({ instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", install: { login: { args: ["login"] }, logout: ["logout"] },
        snapshot: { state: "available", authenticated: false } }),
    }))));
    const buttons = [...host.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Use saved key", "Sign In"]);
    await act(async () => buttons[0]!.click());
    expect(calls).toEqual([`PUT /api/config ${JSON.stringify({ gemini: { chatAuth: "key" } })}`]);
    expect(dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { gemini: { configured: true, chatAuth: "key" } } });
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
  }
});

it.each([false, true])("gives a phone Gemini key row's controls their own line (phone=%s)", async (phone) => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: phone, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { keyMode: true,
      instance: instance({ instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", snapshot: { state: "available", authenticated: true } }),
    }))));
    expect(host.querySelector(".usage-control")!.closest("[data-key-wrap]") !== null).toBe(phone);
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "UsageDesk.css"), "utf8");
    expect(css).toMatch(/^\[data-key-wrap\] \.usage-control \{ grid-column: 1 \/ -1; grid-row: 2; \}$/m);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});

it("reads Key saved on a Gemini key after a restart, and offers Replace key", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { keyMode: true,
      instance: instance({ instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", install: { login: { args: ["login"] }, logout: ["logout"] },
        snapshot: { state: "available", authenticated: true } }),
    }))));
    expect(host.querySelector("[data-account-head]")?.textContent).toContain("Key saved");
    expect(host.textContent).not.toContain("Connected");
    const replace = host.querySelector<HTMLButtonElement>("[data-add-key]")!;
    expect(replace.textContent).toBe("Replace key");
    await act(async () => replace.click());
    expect(replace.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector("[data-gemini-key]")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows the signed-in Gemini account beside Sign Out like Muse", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, {
      instance: instance({ instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", install: { login: { args: ["login"] }, logout: ["logout"] },
        snapshot: { state: "available", authenticated: true, account: "ed@example.com" } }),
    }))));
    expect(host.querySelector("[data-account-row]")!.textContent).toBe("Gemini (Antigravity)ed@example.comSign Out");
    expect(host.querySelector("[data-account-email]")!.textContent).toBe("ed@example.com");
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(["en", "ko"] as const)("shows a failed sign-out and allows retry in %s", async (locale) => {
  applyLocale(locale);
  const grok = instance({ instanceId: "grok", driverKind: "grokAgent", install: { logout: ["logout"] } });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => init?.method === "POST"
    ? new Response(JSON.stringify({ error: "Sign-out failed" }), { status: 502 })
    : new Response(JSON.stringify({ instances: [grok] })));
  refreshInstances.mockClear();
  refreshInstances.mockResolvedValue([grok]);
  const onUpdated = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(EngineRow, { instance: grok, onUpdated })));
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(locale === "en" ? "Couldn't sign out. Try again." : "로그아웃하지 못했어요. 다시 시도해 주세요.");
    expect(host.querySelector("button")!.disabled).toBe(false);
    // The row is refreshed after the failure too, with no extra tap.
    expect(fetch).toHaveBeenCalledOnce();
    expect(refreshInstances).toHaveBeenCalledExactlyOnceWith("passive");
    expect(onUpdated).toHaveBeenCalledExactlyOnceWith(grok);
    await act(async () => host.querySelector("button")!.click());
    const posts = fetch.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts.every((call) => String(call[0]).includes("/sign-out"))).toBe(true);
    expect(host.querySelector("button")!.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    applyLocale("en");
  }
});

it.each([
  ["en", "helper-open", "A Gemini helper is still open. Close it in Workers first."],
  ["ko", "helper-open", "Gemini 작업자가 아직 열려 있어요. 작업자에서 먼저 닫아 주세요."],
  ["en", "still-working", "Gemini is still working. Try again when it's done."],
  ["ko", "still-working", "Gemini의 작업이 아직 끝나지 않았어요. 끝난 뒤 다시 시도해 주세요."],
  ["en", "sign-out-failed", "Couldn't sign out. Try again."],
  ["ko", "sign-out-failed", "로그아웃하지 못했어요. 다시 시도해 주세요."],
] as const)("shows a %s sign-out refusal for %s", async (locale, code, text) => {
  applyLocale(locale);
  const gemini = instance({ instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", install: { logout: ["logout"] } });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => init?.method === "POST"
    ? new Response(JSON.stringify({ error: "held", code }), { status: code === "sign-out-failed" ? 502 : 409 })
    : new Response(JSON.stringify({ instances: [gemini] })));
  refreshInstances.mockClear();
  refreshInstances.mockResolvedValue([gemini]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(EngineRow, { instance: gemini })));
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(text);
    expect(host.querySelector('[role="alert"]')?.textContent).not.toContain("Antigravity");
    expect(refreshInstances).toHaveBeenCalledExactlyOnceWith("passive");
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    applyLocale("en");
  }
});

it("leaves sharing a done sign-out with the model picker and onboarding to the server push", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 }));
  dispatch.mockClear();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, {
      instance: instance({ install: { logout: ["logout"] } }),
    }))));
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Sign Out"))!.click());
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(host.querySelector("button")?.textContent).toBe("Sign In");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previous;
  }
});

const OTHER = "/opt/homebrew/bin/claude";

function instance(partial: Partial<InstanceInfo> = {}): InstanceInfo {
  return {
    instanceId: "claude",
    driverKind: "claudeAgent",
    displayName: "Claude",
    snapshot: { state: "available", authenticated: true },
    models: { default: "sonnet", options: [] },
    cliDefault: "claude",
    ...partial,
  };
}

describe("EnginesSettings friends Connections list", () => {
  async function renderList() {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EnginesSettings))));
    const row = (id: string) => [...host.querySelectorAll("div")].find((node) => node.dataset.engineRow === id)!;
    return { host, root, row };
  }

  function stage(id: string, partial: Partial<InstanceInfo>) {
    const target = mockInstances.find((row) => row.instanceId === id)!;
    const previous = { ...target };
    Object.assign(target, partial);
    return () => {
      for (const key of Object.keys(target)) delete (target as unknown as Record<string, unknown>)[key];
      Object.assign(target, previous);
    };
  }

  it.each([true, false])("shows all five missing engines until leaving Connections (scan ready: %s)", async (ready) => {
    const saved = mockInstances.splice(0);
    const missing = saved.map((row) => ({ ...row, snapshot: { state: "unavailable" as const, cliMissing: true } }));
    if (ready) mockInstances.push(...missing);
    const { host, root } = await renderList();
    const expanded = () => [...host.querySelectorAll("button")].find((node) => /Engines$/.test(node.textContent!))?.getAttribute("aria-expanded");
    const show = (key?: number) => act(async () => root.render(createElement(I18nProvider, null, createElement(EnginesSettings, { key }))));
    try {
      if (!ready) {
        mockInstances.push(...missing);
        await show();
      }
      expect(expanded()).toBe("true");
      expect(host.querySelectorAll("[data-engine-row]")).toHaveLength(5);
      mockInstances[0] = saved[0]!;
      await show();
      expect(expanded()).toBe("true");
      await show(2);
      expect(expanded()).toBe("false");
    } finally {
      await act(async () => root.unmount());
      mockInstances.splice(0, mockInstances.length, ...saved);
    }
  });

  it("shows a slow Muse in Connections without an install action", async () => {
    const restore = stage("muse", { snapshot: { state: "unavailable", cliMissing: false } });
    const { root, row } = await renderList();
    try {
      expect(row("muse")?.textContent).toContain("Unavailable");
      expect(row("muse").querySelector("button")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      restore();
    }
  });

  it("brings its first missing engine into view once More Engines has opened, never while closing", async () => {
    const restore = stage("muse", { snapshot: { state: "unavailable", cliMissing: true } });
    const { host, root, row } = await renderList();
    const scrolled = spyReveal();
    try {
      const more = () => [...host.querySelectorAll("button")].find((node) => node.textContent === "More Engines" || node.textContent === "Fewer Engines")!;
      await act(async () => more().click());
      expect(scrolled).not.toHaveBeenCalled();
      await landFold(row("muse"));
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]).toBe(row("muse"));
      expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
      vi.useFakeTimers();
      await act(async () => more().click());
      await act(async () => vi.advanceTimersByTime(PRESENCE_EXIT_MS));
      vi.useRealTimers();
      expect(scrolled).toHaveBeenCalledTimes(1);
    } finally {
      scrolled.mockRestore();
      await act(async () => root.unmount());
      restore();
    }
  });

  it("reads Fewer Engines while the fold is open and More Engines once it closes", async () => {
    const restore = stage("muse", { snapshot: { state: "unavailable", cliMissing: true } });
    const { host, root } = await renderList();
    try {
      const toggle = () => [...host.querySelectorAll("button[aria-expanded]")].find((node) => /Engines$/.test(node.textContent!))!;
      expect(toggle().textContent).toBe("More Engines");
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      await act(async () => (toggle() as HTMLElement).click());
      expect(toggle().textContent).toBe("Fewer Engines");
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
      await act(async () => (toggle() as HTMLElement).click());
      expect(toggle().textContent).toBe("More Engines");
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
    } finally {
      await act(async () => root.unmount());
      restore();
    }
  });

  it("shows a single account with its label, Sign Out and Add Account", async () => {
    const restore = stage("claude", { cli: OTHER, install: { logout: ["auth", "logout"], signInCommand: "claude auth login", docsUrl: "https://example.com/claude" } });
    const { root, row } = await renderList();
    try {
      expect(row("claude").textContent).toBe("ClaudeAdd AccountConnectedSign Out");
      expect(row("claude").querySelector("input, select, code, a")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      restore();
    }
  });

  it("gives Grok Add Account and Sign Out like Codex", async () => {
    const restore = stage("grok", { install: { login: { args: ["login"], deviceArgs: ["login", "--device-auth"] }, logout: ["logout"], signInCommand: "grok login" } });
    const { root, row } = await renderList();
    try {
      expect(row("grok").textContent).toBe("GrokAdd AccountConnectedSign Out");
      expect(row("grok").hasAttribute("data-usage-engine")).toBe(true);
    } finally {
      await act(async () => root.unmount());
      restore();
    }
  });

  it("keeps checking after an install window opens, so the row turns installed without a trip back to Wink", async () => {
    const restore = stage("codex", { snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-codex" }, signInCommand: "codex login", login: { args: ["login"] } } });
    const previous = window.ogb;
    Object.assign(window, { ogb: { platform: "win32", openEngineInstall: vi.fn(async () => "running" as const) } });
    refreshInstances.mockClear();
    const { host, root, row } = await renderList();
    vi.useFakeTimers();
    try {
      await act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent === "More Engines")!.click());
      await act(async () => vi.advanceTimersByTime(10000));
      refreshInstances.mockClear();
      await act(async () => [...row("codex").querySelectorAll("button")].find((node) => node.textContent === "Install")!.click());
      await act(async () => vi.advanceTimersByTime(5000));
      expect(refreshInstances).toHaveBeenCalledExactlyOnceWith("passive");
      // Once the engine reads installed, the checks stop.
      mockInstances.find((entry) => entry.instanceId === "codex")!.snapshot = { state: "available", authenticated: false };
      await act(async () => vi.advanceTimersByTime(15000));
      expect(refreshInstances).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await act(async () => root.unmount());
      window.ogb = previous;
      restore();
    }
  });

  it.each(["en", "ko"] as const)("shows a connected single-account engine's sign-in email under its name (%s)", async (locale) => {
    const previous = window.ogb;
    Object.assign(window, { ogb: { getLocalePreference: () => locale } });
    const restores = [
      stage("grok", { snapshot: { state: "available", authenticated: true, account: "grok.user@example.com" }, install: { logout: ["logout"] } }),
      stage("muse", { snapshot: { state: "available", authenticated: true, account: "muse.user@example.com" } }),
      stage("antigravity", { snapshot: { state: "available", authenticated: true } }),
    ];
    const { host, root, row } = await renderList();
    try {
      for (const [id, email] of [["grok", "grok.user@example.com"], ["muse", "muse.user@example.com"]]) {
        const line = row(id).querySelector("[data-account-email]")!;
        expect(line.textContent).toBe(email);
        expect(line.classList.contains("usage-email")).toBe(true);
        expect(row(id).textContent).toContain(email);
      }
      expect(row("antigravity").querySelector("[data-connection-account] [data-account-email]")?.textContent).toBe(locale === "ko" ? "연결됨" : "Connected");
      expect(row("antigravity").textContent).not.toMatch(/@/);
      const attributes = [...host.querySelectorAll("*")].flatMap((node) => [...node.attributes].filter((attribute) => attribute.name !== "class").map((attribute) => attribute.value));
      expect(attributes.filter((value) => value.includes("@"))).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      restores.forEach((restore) => restore());
      window.ogb = previous;
      applyLocale("en");
    }
  });

  it.each([false, true])("gives a single-account email the Claude and Codex card row (phone=%s)", async (phone) => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: phone, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList);
    const restore = stage("grok", { snapshot: { state: "available", authenticated: true, account: "person@example.test" }, install: { logout: ["logout"] } });
    const { root, row } = await renderList();
    try {
      const email = row("grok").querySelector("[data-account-email]")!;
      expect(email.previousElementSibling!.className).toBe("flex min-w-0 items-center gap-2");
      expect(email.closest("[data-account-head]")!.className).toBe("usage-account-head");
      expect(email.closest('[role="group"]')!.classList.contains("usage-group")).toBe(true);
    } finally {
      await act(async () => root.unmount());
      restore();
      vi.restoreAllMocks();
    }
  });

  it("keeps only Sign In for a signed-out engine", async () => {
    const restore = stage("codex", {
      snapshot: { state: "available", authenticated: false },
      install: { login: { args: ["login"] }, logout: ["logout"], signInCommand: "codex login", docsUrl: "https://example.com/codex" },
    });
    const { root, row } = await renderList();
    try {
      expect([...row("codex").querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Sign In"]);
      expect(row("codex").textContent).toBe("CodexSigned out.Sign In");
      expect(row("codex").querySelector("input, select, code, a")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      restore();
    }
  });

  it.each([undefined, "/missing/grok"])("opens the install terminal for a missing engine with cli %s", async (cli) => {
    const previous = window.ogb;
    const openInstallTerminal = vi.fn(async () => true);
    Object.assign(window, { ogb: { platform: "win32", openInstallTerminal } });
    const restore = stage("grok", {
      snapshot: { state: "unavailable", cliMissing: true },
      cli,
      install: { command: { win32: "install-grok", linux: "install-grok", darwin: "install-grok" }, signInCommand: "grok login", docsUrl: "https://x.ai/cli" },
    });
    const { host, root, row } = await renderList();
    try {
      expect(row("grok")).toBeUndefined();
      await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "More Engines")!.click());
      expect(row("grok").textContent).toBe("GrokNot InstalledInstall");
      expect(row("grok").querySelector("a, input, select, code")).toBeNull();
      await act(async () => row("grok").querySelector("button")!.click());
      expect(openInstallTerminal).toHaveBeenCalledExactlyOnceWith("install-grok");
      expect(row("grok").textContent).toContain("Terminal openedInstallPaste the command in Terminal and press Enter.");
      expect(row("grok").querySelector("button")?.textContent).toBe("Install");
    } finally {
      await act(async () => root.unmount());
      restore();
      window.ogb = previous;
    }
  });

  it("draws More Engines, Install and an engine's Sign Out as the Settings row button", async () => {
    const previous = window.ogb;
    Object.assign(window, { ogb: { platform: "win32", openInstallTerminal: vi.fn(async () => true) } });
    const restore = stage("grok", { snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-grok", linux: "install-grok", darwin: "install-grok" } } });
    const restoreMuse = stage("muse", { install: { logout: ["logout"] } });
    const { host, root, row } = await renderList();
    try {
      const more = [...host.querySelectorAll("button")].find((button) => button.textContent === "More Engines")!;
      expect(more.className).toBe(cn(ROW_BUTTON, "self-start"));
      expect(row("muse").querySelector("button")!.className).toBe(ROW_BUTTON);
      await act(async () => more.click());
      expect(row("grok").querySelector("button")!.className).toBe(cn(ROW_BUTTON, "text-ink"));
    } finally {
      await act(async () => root.unmount());
      restoreMuse();
      restore();
      window.ogb = previous;
    }
  });

  it("omits the install link when an engine has no guide", async () => {
    const restore = stage("grok", { snapshot: { state: "unavailable", cliMissing: true } });
    const { host, root, row } = await renderList();
    try {
      await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "More Engines")!.click());
      expect(row("grok").textContent).toBe("GrokNot Installed");
      expect(row("grok").querySelector("a")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      restore();
    }
  });

  it("keeps the guide when this platform has no install command", () => {
    const previous = window.ogb;
    Object.assign(window, { ogb: { platform: "win32" } });
    try {
      const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(EngineRow, {
        instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { linux: "install-cli" }, docsUrl: "https://example.com/install" } }),
      })));
      expect(html).toContain('href="https://example.com/install"');
      expect(html).not.toContain("<button");
    } finally {
      window.ogb = previous;
    }
  });

  it.each(["missing", "rejected", "copied", "blocked"])("handles a %s install bridge without false feedback", async (mode) => {
    const previous = window.ogb;
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async () => {
      if (mode === "blocked") throw new Error("clipboard blocked");
    });
    Object.assign(window, { ogb: { platform: "win32", ...(mode !== "missing" && { openInstallTerminal: async () => {
      if (mode === "copied") return false;
      throw new Error("no handler");
    } }) } });
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, {
        instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install-cli" } } }),
      }))));
      await act(async () => host.querySelector("button")!.click());
      expect(copy).toHaveBeenCalledTimes(mode === "copied" ? 0 : 1);
      if (mode !== "copied") expect(copy).toHaveBeenCalledWith("install-cli");
      expect(host.textContent?.includes("Command copied")).toBe(mode !== "blocked");
      expect(host.textContent).not.toMatch(/Terminal opened|Paste the command/);
    } finally {
      await act(async () => root.unmount());
      copy.mockRestore();
      window.ogb = previous;
    }
  });

  it.each(["npm install -g @openai/codex", "irm https://example.com/install.ps1 | iex"])("shows the Node requirement only for npm: %s", (command) => {
    const previous = window.ogb;
    Object.assign(window, { ogb: { platform: "win32" } });
    try {
      const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(EngineRow, {
        instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: command }, needsNode: true } }),
      })));
      expect(html.includes("Requires Node.js and npm.")).toBe(command.startsWith("npm"));
    } finally {
      window.ogb = previous;
    }
  });

  it("moves an installed CLI to Sign In after returning to Connections", async () => {
    const previous = window.ogb;
    const openInstallTerminal = vi.fn(async () => true);
    Object.assign(window, { ogb: { platform: "win32", openInstallTerminal } });
    const restore = stage("codex", {
      snapshot: { state: "unavailable", cliMissing: true },
      install: { command: { win32: "npm install -g @openai/codex" }, login: { args: ["login"] }, signInCommand: "codex login" },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    const { host, root, row } = await renderList();
    try {
      await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "More Engines")!.click());
      await act(async () => row("codex").querySelector("button")!.click());
      expect(openInstallTerminal).toHaveBeenCalledExactlyOnceWith("npm install -g @openai/codex");
      vi.setSystemTime(Date.now() + 6000);
      await act(async () => window.dispatchEvent(new Event("blur")));
      refreshInstances.mockImplementationOnce(async () => {
        mockInstances.find((row) => row.instanceId === "codex")!.snapshot = { state: "available", authenticated: false };
        root.render(createElement(I18nProvider, null, createElement(EnginesSettings)));
        return undefined;
      });
      vi.setSystemTime(Date.now() + 6000);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(row("codex").textContent).toBe("CodexSigned out.Sign In");
      expect(row("codex").querySelector("a")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      restore();
      window.ogb = previous;
      vi.useRealTimers();
    }
  });

  it("holds a quiet placeholder, never No engines found, until the engine list loads", () => {
    const saved = mockInstances.splice(0);
    try {
      const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(EnginesSettings)));
      expect(html).not.toContain("No engines found yet.");
      expect(html).toContain("animate-pulse");
    } finally {
      mockInstances.push(...saved);
    }
  });

  it("keeps a checking engine in its place with no Install or Sign In until its check lands", () => {
    const saved = mockInstances.map((row) => row.snapshot);
    mockInstances.find((row) => row.instanceId === "claude")!.snapshot = { state: "checking" };
    mockInstances.find((row) => row.instanceId === "muse")!.snapshot = { state: "checking" };
    try {
      const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(EnginesSettings)));
      expect(html.match(/>Checking\.\.\.</g)).toHaveLength(2);
      expect(html.indexOf("Claude")).toBeLessThan(html.indexOf("Codex"));
      expect(html).not.toContain("More Engines");
      expect(html).not.toContain("Not Installed");
      expect(html.match(/>Connected</g)).toHaveLength(3);
    } finally {
      mockInstances.forEach((row, index) => { row.snapshot = saved[index]!; });
    }
  });

  it("draws each Connections engine in its brand color", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(I18nProvider, null, createElement(EnginesSettings)));
    const head = (name: string) => [...host.querySelectorAll("[data-engine-head]")].find((row) => row.textContent!.startsWith(name))!;
    const ink = (name: string) => head(name).querySelector("[data-brand-mark]")?.getAttribute("style") ?? "";
    expect(ink("Codex")).toBe("");
    expect(head("Codex").querySelector("svg")!.getAttribute("class")).toContain("fill-[var(--color-ink)]");
    expect(ink("Grok")).toContain("--color-ink:#8b929c");
    expect(ink("Meta Muse")).toContain("--color-ink:#0081fb");
    expect(head("Claude").querySelector("svg")!.getAttribute("class")).toContain("fill-[#d97757]");
    expect(head("Gemini (Antigravity)").innerHTML).toContain("linearGradient");
  });

  it("shows installed engines once with no path or Details controls", () => {
    const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(EnginesSettings)));
    for (const name of ["Claude", "Codex", "Grok", "Gemini (Antigravity)", "Meta Muse"]) {
      expect(html).toContain(name);
    }
    expect(html.match(/>Add Account</g)).toHaveLength(4);
    expect(html.match(/>Connected</g)).toHaveLength(5);
    expect(html).not.toContain("Details");
    expect(html).not.toContain("Advanced");
    expect(html).not.toMatch(/<(input|select|code)/);
    expect(html).not.toContain("lucide-triangle-alert");
    expect(html).not.toContain("lucide-check");
    expect(html).not.toContain("Set engine path");
    expect(html).not.toContain("Gemini API");
    expect(html).not.toContain("Kimi");
  });
});

it("opens sign-in with only the instance id and shows running instructions", async () => {
  const previous = window.ogb;
  const openEngineSignIn = vi.fn(async () => "running" as const);
  const openInstallTerminal = vi.fn(async () => true);
  Object.assign(window, { ogb: { platform: "win32", openEngineSignIn, openInstallTerminal } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineSetup, {
      instance: instance({ snapshot: { state: "available", authenticated: false }, install: { signInCommand: "claude auth login" } }),
    }))));
    const button = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Open Sign-in"))!;
    await act(async () => button.click());
    expect(openEngineSignIn).toHaveBeenCalledExactlyOnceWith("claude");
    expect(openInstallTerminal).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Paste the command");
    expect(host.textContent).toContain("Follow the sign-in steps");
  } finally {
    await act(async () => root.unmount());
    window.ogb = previous;
  }
});

describe("isEngineConnected", () => {
  it("requires a confirmed sign-in for a green check", () => {
    expect(isEngineConnected(instance({ snapshot: { state: "available", authenticated: false } }))).toBe(false);
    expect(isEngineConnected(instance({ snapshot: { state: "available" } }))).toBe(false);
    expect(isEngineConnected(instance({ snapshot: { state: "available", authenticated: true } }))).toBe(true);
  });

  it("lights an engine detected on PATH with no configured override", () => {
    expect(isEngineConnected(instance({ snapshot: { state: "available", authenticated: true } }))).toBe(true);
  });

  it("lights an engine whose override probe succeeded", () => {
    expect(isEngineConnected(instance({ snapshot: { state: "available", authenticated: true }, cli: OTHER }))).toBe(true);
  });

  it("leaves an absent engine unlit even with an override configured", () => {
    expect(isEngineConnected(instance({ snapshot: { state: "unavailable" }, cli: OTHER }))).toBe(false);
    expect(isEngineConnected(instance({ snapshot: { state: "unavailable" } }))).toBe(false);
  });
});

it("rescans sign-in on opening Connections and after a real trip away", async () => {
  refreshInstances.mockClear();
  vi.useFakeTimers({ toFake: ["Date"] });
  const host = document.createElement("div");
  const root = createRoot(host);
  const after = async (ms: number, event: "blur" | "focus") => {
    vi.setSystemTime(Date.now() + ms);
    await act(async () => window.dispatchEvent(new Event(event)));
  };
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EnginesSettings))));
    expect(refreshInstances).toHaveBeenCalledExactlyOnceWith(true);
    await after(0, "blur");
    await after(0, "focus");
    await after(6000, "blur");
    await after(1000, "focus");
    expect(refreshInstances).toHaveBeenCalledTimes(1);
    await after(0, "blur");
    await after(6000, "focus");
    expect(refreshInstances).toHaveBeenCalledTimes(2);
    expect(refreshInstances).toHaveBeenLastCalledWith(true);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
  window.dispatchEvent(new Event("focus"));
  expect(refreshInstances).toHaveBeenCalledTimes(2);
});

it.each(["settings", "onboarding"])("copies the host's install command from a phone in %s", async (surface) => {
  const previous = window.ogb;
  window.ogb = undefined;
  const phone = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36");
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const props = { instance: instance({ snapshot: { state: "unavailable", cliMissing: true }, installHost: "win32", install: { command: { win32: "irm https://x/install.ps1 | iex", linux: "curl -fsSL https://x/install.sh | bash" } } }) };
    await act(async () => root.render(createElement(I18nProvider, null, createElement(surface === "settings" ? EngineRow : EngineSetup, props))));
    const button = [...host.querySelectorAll("button")].find((node) => /Install|Copy/.test(node.textContent!))!;
    if (surface === "settings") expect(button.textContent).toBe("Copy Windows install command");
    await act(async () => button.click());
    expect(copy).toHaveBeenCalledWith("irm https://x/install.ps1 | iex");
  } finally {
    await act(async () => root.unmount());
    copy.mockRestore();
    phone.mockRestore();
    window.ogb = previous;
  }
});
