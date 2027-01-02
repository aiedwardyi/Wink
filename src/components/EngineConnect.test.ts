import "./ProfileFields.test-dom.ts";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { persistPreference, I18nProvider, translate } from "@/lib/i18n";
import { MOTION_LARGE_MS } from "@/lib/motion";
import * as usageStats from "@/lib/usage-stats";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import type { InstanceInfo } from "@/state/store";
import { Onboarding } from "./Onboarding";
import { inStore, stubSetupFetch } from "./Onboarding.test-store";
import { NoEngines } from "./NoEngines";
import { EngineConnect } from "./EngineConnect";
import { resetFirstInstalls } from "@/lib/first-install";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { landFold, spyReveal } from "./Fold.test-land";
import fs, { existsSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { registerEngineInstall, type InstallHandler } from "../../electron/engine-install.mjs";
import { openInstallTerminal } from "../../electron/terminal-launch.mjs";
import { ProviderRegistry } from "../../server/harness/registry.ts";
import { makeFakeDriver } from "../../server/testing/fake-driver.ts";

const CLAUDE_INSTALL = "ClaudeNeeds a paid Claude account.Install";
let instances: InstanceInfo[];
let host: HTMLDivElement;
let root: Root | undefined;
let fetchMock: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
let hiddenInstall: (url: string, init?: RequestInit) => Promise<Response>;
const refreshInstances = vi.fn(async (_mode?: boolean | "passive") => {});
// Setup runs in the real store; a screen rendered on its own gets this one.
vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return { ...actual, useStore: () => {
    try { return actual.useStore(); } catch { return { state: { instances }, refreshInstances }; }
  } };
});

const fleet = () => [
  ["claude", "claudeAgent", "Claude"], ["codex", "codex", "Codex"],
  ["grok", "grokAgent", "Grok"], ["antigravity", "antigravityAgent", "Gemini (Antigravity)"],
  ["muse", "museAgent", "Meta Muse"],
].map(([instanceId, driverKind, displayName]): InstanceInfo => ({
  instanceId, driverKind, displayName, snapshot: { state: "unavailable", cliMissing: true }, models: { default: "", options: [] },
  install: { command: { win32: `install-${instanceId}`, linux: `install-${instanceId}` },
    signInCommand: `${instanceId} login`, docsUrl: `https://example.com/${instanceId}` },
}));

async function render(view: ReactElement = createElement(Onboarding, { onDone: vi.fn() })) {
  root ??= createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, view.type === Onboarding ? inStore(view) : view)));
}

async function click(label: string, scope: ParentNode = host) {
  const button = [...scope.querySelectorAll("button")].find((node) => node.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function press(row: Element) {
  await act(async () => row.querySelector("button")!.click());
}

async function connect() {
  await render();
  await click("Connect an AI");
}

const nameRow = (row: Element) => row.querySelector("svg")!.closest("div")!;

async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

beforeEach(() => {
  instances = fleet();
  host = document.createElement("div");
  document.body.append(host);
  vi.stubGlobal("localStorage", window.localStorage);
  persistPreference("en");
  vi.useFakeTimers();
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall: vi.fn(async () => "running"),
    openEngineSignIn: vi.fn(async () => "running") } });
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(url === "/api/bots?messages=0" ? { bots: [] } : { instances })));
  // No hidden install answers here unless a test gives one, so the window opens.
  hiddenInstall = async () => Response.json({ error: "no hidden install" }, { status: 404 });
  stubSetupFetch((...args) => args[0].endsWith("/install") || args[0] === "/api/engine-installs" ? hiddenInstall(...args) : fetchMock(...args));
  resetFirstInstalls();
  refreshInstances.mockClear();
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(window, { ogb: undefined });
});

it.each([false, true])("keeps a slow first-run engine unavailable with install bridge: %s", async (bridge) => {
  const openEngineInstall = vi.fn(async () => "running");
  Object.assign(window, { ogb: bridge ? { platform: "win32", openEngineInstall } : undefined });
  instances = [{ ...instances[0]!, snapshot: { state: "unavailable", cliMissing: false } }];
  await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
  const row = host.querySelector('[data-engine-connect="claude"]')!;
  expect(row.textContent).toContain("Unavailable");
  expect(row.textContent).not.toContain("Install");
  await act(async () => row.querySelector("button")?.click());
  expect(openEngineInstall).not.toHaveBeenCalled();
  expect(host.querySelector("[data-engine-connect-commands]")).toBeNull();
});

it.each([
  ["gave up", { state: "unavailable", cliMissing: false, reason: "Check timed out" }, "Check timed out"],
  ["is signed out", { state: "available", authenticated: false }, "Sign In"],
] as const)("asks again on a press when the check %s, and says so while it waits", async (_name, snapshot, says) => {
  let answer!: () => void;
  const onRefresh = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
  instances = [{ ...instances[0]!, snapshot }];
  await render(createElement(EngineConnect, { instances, onRefresh }));
  expect(host.textContent).toContain(says);
  await click("Try Again");
  expect(host.textContent).toContain("Checking...");
  await click("Checking...");
  expect(onRefresh).toHaveBeenCalledExactlyOnceWith();
  await act(async () => answer());
  expect(host.textContent).not.toContain("Checking...");
  await click("Try Again");
  expect(onRefresh).toHaveBeenCalledTimes(2);
});

it("offers no second check beside an AI that is ready", async () => {
  instances = [{ ...instances[0]!, snapshot: { state: "available", authenticated: true } }];
  await render(createElement(EngineConnect, { instances, onRefresh: vi.fn() }));
  expect(host.textContent).not.toContain("Try Again");
});

describe("first engine connection", () => {
  describe("setup compatibility", () => {
    beforeEach(() => {
      Object.assign(window.ogb!, { platform: "darwin", systemVersion: "12.7" });
      for (const row of instances) row.install!.command!.darwin = `install-${row.instanceId}`;
    });

    it.each(["en", "ko"] as const)("offers Codex on an empty macOS 12 Mac in %s", async (locale) => {
      persistPreference(locale);
      await render();
      await click(translate(locale, "noEngines.title"));
      const first = host.querySelector("[data-engine-connect]")!;
      expect.soft(first.getAttribute("data-engine-connect")).toBe("codex");
      expect.soft(first.textContent).toContain("ChatGPT");
      expect.soft(host.querySelector("h1 + p")?.textContent).toBe(locale === "en" ? "Your bots need an AI account." : "봇에는 AI 계정이 필요해요.");
      const claude = host.querySelector('[data-engine-connect="claude"]')!;
      expect.soft(claude.querySelector("button")).toBeNull();
      expect.soft(claude.querySelector(".text-ink-secondary")?.textContent).toBe(locale === "en" ? "Needs macOS 13 or later" : "macOS 13 이상에서 쓸 수 있어요");
      await click(translate(locale, "engineConnect.commands"));
      const commands = host.querySelector("[data-engine-connect-commands]")!;
      expect(commands.textContent).not.toContain("install-claude");
      expect(commands.textContent).toContain("install-codex");
      await press(first);
      expect(window.ogb!.openEngineInstall).toHaveBeenCalledExactlyOnceWith("codex");
    });

    it("features installed Grok ahead of detected Claude on macOS 12", async () => {
      instances[0]!.snapshot = { state: "available", authenticated: true };
      instances[2]!.snapshot = { state: "available", authenticated: false };
      await render();
      await click("Continue");
      expect(host.querySelector("[data-engine-connect] button")?.textContent).toBe("GrokSign In");
      expect(host.querySelector('[data-engine-connect="claude"] button')).toBeNull();
      expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")?.disabled).toBe(true);
    });

    it("keeps a signed-in engine first on macOS 12 and leaves Claude unavailable", async () => {
      instances[2]!.snapshot = { state: "available", authenticated: true };
      await render(createElement(NoEngines));
      expect(host.querySelector("[data-engine-connect]")?.textContent).toContain("Grok is ready");
      expect(host.querySelector("h1 + p")?.textContent).toBe("Your bots need an AI account.");
      expect(host.querySelector('[data-engine-connect="claude"] button')).toBeNull();
    });

    it("falls back to Codex when only Claude is detected on macOS 12", async () => {
      instances[0]!.snapshot = { state: "available", authenticated: true };
      await connect();
      expect(host.querySelector("[data-engine-connect]")?.getAttribute("data-engine-connect")).toBe("codex");
      expect(host.querySelector("[data-onboarding-ready]")).toBeNull();
    });

    it.each([["darwin", "13.0"], ["win32", "10.0"], ["linux", "6.1"]])("still offers Claude on %s %s", async (platform, systemVersion) => {
      Object.assign(window.ogb!, { platform, systemVersion });
      await connect();
      expect(host.textContent).toContain("Most people start with Claude.");
      const first = host.querySelector("[data-engine-connect]")!;
      expect(first.getAttribute("data-engine-connect")).toBe("claude");
      await press(first);
      expect(window.ogb!.openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
    });
  });

  it.each(["en", "ko"] as const)("keeps installed CLI sign-in when Main is signed out in %s", async (locale) => {
    persistPreference(locale);
    const base = { ...instances[0]!, accountOf: "claude", accountState: "ready" as const,
      snapshot: { state: "available" as const, authenticated: false, version: "1.0" },
      pickerSnapshot: { state: "unavailable" as const } };
    const main = { ...base, instanceId: "acct_00000000-0000-0000-0000-000000000000", accountMain: true };
    instances = [main, base, ...instances.slice(1)];
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    const label = locale === "en" ? "ClaudeSign In" : "Claude로그인";
    expect(row.querySelector("button")?.textContent).toBe(label);
    expect(row.hasAttribute("data-onboarding-ready")).toBe(false);
    expect(host.querySelectorAll("[data-engine-connect]")).toHaveLength(5);
    await click(locale === "en" ? "Show Commands" : "명령 보기");
    const commands = host.querySelector("[data-engine-connect-commands]")!;
    expect(commands.textContent).not.toContain(locale === "en" ? "Sign in to Claude" : "Claude에 로그인");
    expect(commands.textContent).not.toContain(locale === "en" ? "Install Claude" : "Claude 설치");
    await click(label, row);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`/api/instances/${main.instanceId}/sign-in`,
      expect.objectContaining({ method: "POST", body: '{"device":false}' }));
    expect(window.ogb!.openEngineInstall).not.toHaveBeenCalled();
    expect(base.snapshot).toEqual({ state: "available", authenticated: false, version: "1.0" });
  });

  it.each(["en", "ko"] as const)("signs in the Main account copy, not the base account, in %s", async (locale) => {
    persistPreference(locale);
    const id = "acct_11111111-1111-1111-1111-111111111111";
    const base = { ...instances[0]!, accountOf: "claude", snapshot: { state: "available" as const, authenticated: true, version: "1.0" },
      pickerSnapshot: { state: "unavailable" as const } };
    const main = { ...base, instanceId: id, accountMain: true, accountState: "ready" as const,
      snapshot: { state: "available" as const, authenticated: false, version: "1.0" }, pickerSnapshot: undefined };
    instances = [base, main, ...instances.slice(1)];
    const onVerified = vi.fn();
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances, onVerified }));
    const row = () => host.querySelector('[data-engine-connect="claude"]')!;
    const label = locale === "en" ? "ClaudeSign In" : "Claude로그인";
    expect(host.querySelectorAll("[data-engine-connect]")).toHaveLength(5);
    await click(label, row());
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`/api/instances/${id}/sign-in`, expect.objectContaining({ method: "POST" }));

    instances = [{ ...base, pickerSnapshot: { state: "available", authenticated: true } }, { ...main, snapshot: { ...main.snapshot, authenticated: true } }, ...instances.slice(2)];
    await advance(2000);
    expect(onVerified).toHaveBeenCalledWith(instances[1]);
    expect(refreshInstances).not.toHaveBeenCalled();
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    expect(row().hasAttribute("data-onboarding-ready")).toBe(true);
    expect(row().textContent).toContain(locale === "en" ? "Claude is ready" : "Claude 준비 완료");
  });

  it.each([false, true])("uses Main readiness without losing CLI installation (base signed in: %s)", async (authenticated) => {
    const base = { ...instances[0]!, snapshot: { state: "available" as const, authenticated },
      pickerSnapshot: { state: authenticated ? "unavailable" as const : "available" as const, authenticated: !authenticated } };
    await render(createElement(EngineConnect, { instances: [base], onRefresh: refreshInstances }));
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    expect(row.querySelector("button")?.textContent).toBe(authenticated ? "ClaudeSign In" : "Claude is ready");
    expect(row.hasAttribute("data-onboarding-ready")).toBe(!authenticated);
    expect(host.querySelector("[data-engine-connect-commands]")).toBeNull();
    expect(base.snapshot.authenticated).toBe(authenticated);
  });

  it("offers a remote start when the added Main account is waiting for its own PC browser", async () => {
    Object.assign(window, { ogb: undefined });
    vi.stubGlobal("location", new URL("https://remote.example/"));
    const base = { ...instances[0]!, accountOf: "claude", accountState: "ready" as const,
      install: { ...instances[0]!.install, login: { args: ["auth", "login"], deviceArgs: ["auth", "login", "--claudeai"] } },
      snapshot: { state: "available" as const, authenticated: true }, pickerSnapshot: { state: "unavailable" as const } };
    const main = { ...base, instanceId: "acct_11111111-1111-1111-1111-111111111111", accountMain: true,
      loginState: "pending" as const, loginOpensBrowser: true, snapshot: { state: "available" as const, authenticated: false } };
    instances = [base,main];
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    expect(row.textContent).toContain("Sign In");
  });

  it("offers Sign In in the already-open remote Main row when the new attempt opens a PC browser", async () => {
    Object.assign(window, { ogb: undefined });
    vi.stubGlobal("location", new URL("https://remote.example/"));
    const base = { ...instances[0]!, accountOf: "claude", accountState: "ready" as const,
      install: { ...instances[0]!.install, login: { args: ["auth", "login"], deviceArgs: ["auth", "login", "--claudeai"] } },
      snapshot: { state: "available" as const, authenticated: true }, pickerSnapshot: { state: "unavailable" as const } };
    const main = { ...base, instanceId: "acct_11111111-1111-1111-1111-111111111111", accountMain: true,
      loginState: "pending" as const, snapshot: { state: "available" as const, authenticated: false } };
    instances = [base, main];
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    expect(row.textContent).toContain("Cancel");
    instances = [base, { ...main, loginOpensBrowser: true }];
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    await advance(2000);
    await advance(2000);
    expect(row.textContent).toContain("Sign In");
    expect(row.textContent).not.toContain("Cancel");
  });

  it("keeps a missing CLI installable even when Main's picker is ready", async () => {
    const base = { ...instances[0]!, pickerSnapshot: { state: "available" as const, authenticated: true } };
    await render(createElement(EngineConnect, { instances: [base], onRefresh: refreshInstances }));
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    expect(row.querySelector("button")?.textContent).toBe(CLAUDE_INSTALL);
    expect(row.hasAttribute("data-onboarding-ready")).toBe(false);
    await click(CLAUDE_INSTALL, row);
    expect(window.ogb!.openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
  });

  it("tracks engine.connect with the driver kind when Install is pressed", async () => {
    const press = vi.spyOn(usageStats, "trackButton");
    const track = vi.spyOn(usageStats, "trackFeature");
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    expect(track).not.toHaveBeenCalled();
    await click(CLAUDE_INSTALL);
    expect(press).toHaveBeenCalledExactlyOnceWith("engine-install", "claude");
    expect(track).toHaveBeenCalledExactlyOnceWith("engine.connect", { kind: "claudeAgent" });
  });

  it("shows each engine once with four Claude and two Codex accounts", async () => {
    const bases = fleet().map((instance) => ({ ...instance, accountOf: instance.instanceId,
      snapshot: { state: "available" as const, authenticated: true } }));
    instances = [...bases.flatMap((base, index) => Array.from({ length: index === 0 ? 3 : index === 1 ? 1 : 0 }, (_, account) => ({
      ...base, instanceId: `acct_00000000-0000-0000-000${index}-${String(account).padStart(12, "0")}`,
    }))), ...bases];
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    expect([...host.querySelectorAll("[data-engine-connect]")].map((row) => row.getAttribute("data-engine-connect")))
      .toEqual(["claude", "codex", "antigravity", "grok", "muse"]);
  });

  it("leads with Claude and hides the unchanged commands behind Show Commands", async () => {
    await connect();
    expect(host.textContent).toContain("Your bots need an AI account. Most people start with Claude.");
    expect(host.textContent).toContain("Needs a paid Claude account.");
    expect(host.textContent).toContain("Other AIs");
    for (const name of ["ChatGPT account", "Google account", "Grok account", "Meta account", "Gemini (Antigravity)"]) {
      expect(host.textContent).toContain(name);
    }
    expect(host.querySelector("code")).toBeNull();
    expect(host.textContent).not.toContain("Check again");
    await click("Show Commands");
    expect(host.querySelector("code")?.textContent).toBe("install-claude");
    expect(host.textContent).toContain("View Setup Guide");
    await click("Hide Commands");
    await advance(PRESENCE_EXIT_MS);
    expect(host.querySelector("code")).toBeNull();
  });


  it("brings the first command into view once Show Commands has opened, never while closing", async () => {
    await connect();
    const scrolled = spyReveal();
    try {
      await click("Show Commands");
      expect(scrolled).not.toHaveBeenCalled();
      await landFold(host.querySelector("[data-engine-connect-commands]")!);
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]).toBe(host.querySelector("[data-engine-connect-commands]")!.firstElementChild);
      expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
      await click("Hide Commands");
      await advance(PRESENCE_EXIT_MS);
      expect(scrolled).toHaveBeenCalledTimes(1);
    } finally {
      scrolled.mockRestore();
    }
  });

  it("polls every five seconds after a click and stops on installation, retaining sign-in and ready states", async () => {
    await connect();
    await advance(15000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await click(CLAUDE_INSTALL);
    expect(window.ogb!.openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
    expect(host.textContent).toContain("Open Again");
    expect(host.textContent).toContain("Finish in the window that opened.");
    await advance(4999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    instances = instances.map((row) => row.instanceId === "claude" ? { ...row, snapshot: { state: "available", authenticated: false } } : row);
    await advance(1);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/instances?refresh=1");
    expect(host.textContent).toContain("ClaudeSign In");
    expect(host.textContent).not.toContain("Open Again");
    const count = fetchMock.mock.calls.length;
    await advance(15000);
    expect(fetchMock).toHaveBeenCalledTimes(count);
    await click("ClaudeSign In");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/instances/claude/sign-in", expect.objectContaining({ method: "POST", body: '{"device":false}' }));
    expect(window.ogb!.openEngineSignIn).not.toHaveBeenCalled();
    instances = instances.map((row) => row.instanceId === "claude" ? { ...row, snapshot: { state: "available", authenticated: true } } : row);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.textContent).toContain("Claude is ready");
    expect(host.querySelector("code")).toBeNull();
  });

  it.each(["running", "opened"] as const)("leaves the button free to open the window again after a %s launch", async (result) => {
    Object.assign(window.ogb!, { openEngineInstall: vi.fn(async () => result) });
    await connect();
    await click(CLAUDE_INSTALL);
    const button = () => host.querySelector<HTMLButtonElement>('[data-engine-connect="claude"] button')!;
    expect(button().textContent).toBe("ClaudeOpen Again");
    expect(button().disabled).toBe(false);
    expect(host.textContent).not.toContain("Installing Claude…");
    await click("ClaudeOpen Again");
    expect(window.ogb!.openEngineInstall).toHaveBeenCalledTimes(2);
    expect(button().disabled).toBe(false);
  });

  it("times out at ten minutes, retries with a fresh deadline and still checks on focus", async () => {
    await connect();
    await click(CLAUDE_INSTALL);
    await advance(599999);
    expect(host.textContent).toContain("Finish in the window that opened.");
    await advance(1);
    expect(host.textContent).toContain("Didn't finish?");
    const count = fetchMock.mock.calls.length;
    await advance(20000);
    expect(fetchMock).toHaveBeenCalledTimes(count);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(fetchMock).toHaveBeenCalledTimes(count + 1);
    await click("ClaudeTry Again");
    expect(window.ogb!.openEngineInstall).toHaveBeenCalledTimes(2);
    await advance(5000);
    expect(fetchMock).toHaveBeenCalledTimes(count + 2);
    expect(host.textContent).toContain("Finish in the window that opened.");
  });

  it.skipIf(process.platform !== "win32")("reaches Sign in on the next check when Open Again's window fails and the first window then installs", async () => {
    const temp = mkdtempSync(join(tmpdir(), "wink-retry-fails-"));
    vi.stubEnv("WINK_TEST_INSTALLED", join(temp, "codex.exe"));
    instances = instances.map((row) => row.instanceId === "codex" ? { ...row, install: { ...row.install!, signInCommand: undefined } } : row);
    try {
      const handlers = new Map<string, InstallHandler>();
      const windows: { file: string; env?: NodeJS.ProcessEnv }[] = [];
      registerEngineInstall({ handle: (channel, fn) => { handlers.set(channel, fn); } }, {
        trusted: () => true, server: () => ({ port: 1 }), copy: vi.fn(), blank: vi.fn(async () => false),
        fetch: async () => ({ ok: true, json: async () => ({ driverKind: "codex", command: "stub" }) }),
        // The first window installs; Open Again's window fails.
        open: (spec) => openInstallTerminal({ ...spec, command: windows.length ? "Write-Output retry-stub-ran; exit 7" : "Set-Content -LiteralPath $env:WINK_TEST_INSTALLED -Value stub" }, "win32", (_file, args, options) => {
          windows.push({ file: args.at(-1)!, env: options.env });
          const child = new EventEmitter();
          queueMicrotask(() => {
            child.emit("spawn");
            child.emit("exit", 0, null);
          });
          return child;
        }, { tempDir: temp, pathEnv: temp, pathExt: ".EXE", existsSync: (path: string) => path === join(temp, "git.EXE") }),
      });
      const run = (index: number) => spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", windows[index]!.file], { encoding: "utf8", windowsHide: true, timeout: 30000, env: windows[index]!.env ?? process.env });
      Object.assign(window.ogb!, { openEngineInstall: (id: string) => handlers.get("engine:install")!({}, id) });
      fetchMock.mockImplementation(async (url: string) => new Response(JSON.stringify(url === "/api/bots?messages=0" ? { bots: [] } : {
        instances: instances.map((row) => row.instanceId === "codex" && existsSync(process.env.WINK_TEST_INSTALLED!) ? { ...row, snapshot: { state: "available", authenticated: false } } : row),
      })));
      await connect();
      const row = () => host.querySelector('[data-engine-connect="codex"]')!;
      await press(row());
      await advance(11000);
      await press(row());
      expect(windows).toHaveLength(2);
      const retry = run(1);
      expect(retry.stdout).toContain("retry-stub-ran");
      expect(retry.stdout).toContain("Installing didn't finish.");
      await advance(5000);
      expect(run(0).status).toBe(0);
      await advance(5000);
      expect(row().textContent).toContain("Installed. Sign in to finish.");
    } finally {
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("keeps polling after a failed recheck, without losing the commands escape", async () => {
    await connect();
    await click(CLAUDE_INSTALL);
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await advance(5000);
    expect(host.textContent).toContain("Finish in the window that opened.");
    await advance(5000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await click("Show Commands");
    expect(host.querySelector("code")).not.toBeNull();
  });

  it.each(["codex", "antigravity", "grok", "muse"])("installs %s through the existing path and waits on the window's browser sign-in", async (id) => {
    await connect();
    const row = host.querySelector(`[data-engine-connect="${id}"]`)!;
    expect(row).not.toBeNull();
    await press(row);
    expect(window.ogb!.openEngineInstall).toHaveBeenCalledExactlyOnceWith(id);
    expect(row.textContent).toContain("Finish in the window that opened.");
    instances = instances.map((instance) => instance.instanceId === id ? { ...instance, snapshot: { state: "available", authenticated: false } } : instance);
    await advance(5000);
    expect(host.querySelector(`[data-engine-connect="${id}"]`)!.textContent).toContain("Sign in with your browser");
    expect(host.querySelector(`[data-engine-connect="${id}"]`)!.textContent).not.toContain("Sign in to");
  });

  it.each([["en", "Sign in with your browser"], ["ko", "브라우저로 로그인하세요"]] as const)("says to finish in the browser while Codex's window signs in, in %s", async (locale, line) => {
    persistPreference(locale);
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const row = () => host.querySelector('[data-engine-connect="codex"]')!;
    await press(row());
    instances = instances.map((instance) => instance.instanceId === "codex" ? { ...instance, snapshot: { state: "available", authenticated: false } } : instance);
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    expect(row().textContent).toContain(line);
    expect(row().textContent).not.toContain(translate(locale, "engineConnect.signIn", { name: "Codex" }));
    expect(row().textContent).not.toContain(translate(locale, "engineConnect.installed"));
    expect(row().querySelector(".bg-accent")).toBeNull();
  });

  it("keeps Sign in to Codex when its window only installs", async () => {
    instances = instances.map((instance) => instance.instanceId === "codex" ? { ...instance, install: { ...instance.install!, signInCommand: undefined } } : instance);
    await connect();
    await press(host.querySelector('[data-engine-connect="codex"]')!);
    instances = instances.map((instance) => instance.instanceId === "codex" ? { ...instance, snapshot: { state: "available", authenticated: false } } : instance);
    await advance(5000);
    expect(host.querySelector('[data-engine-connect="codex"]')!.textContent).toContain("Installed. Sign in to finish.");
  });

  it.each([["en", "Installed. Sign in to finish."], ["ko", "설치됐어요. 로그인하면 끝이에요."]] as const)(
    "highlights manual sign-in after install through a refresh in %s", async (locale, cue) => {
      persistPreference(locale);
      instances[0]!.install!.login = { args: ["auth", "login"] };
      await render();
      await click(translate(locale, "noEngines.title"));
      const row = () => host.querySelector('[data-engine-connect="claude"]')!;
      await press(row());
      expect(row().textContent).not.toContain(cue);
      const skip = [...host.querySelectorAll("button")].find((button) => button.textContent === translate(locale, "onboarding.skipForNow"))!;
      skip.focus();
      instances[0]!.snapshot = { state: "available", authenticated: false };
      await advance(5000);
      expect(row().textContent).toContain(cue);
      await act(async () => window.dispatchEvent(new Event("focus")));
      await advance(MOTION_LARGE_MS);
      expect(row().textContent).toContain(cue);
      expect(row().querySelectorAll("button")).toHaveLength(1);
      const signIn = row().querySelector<HTMLButtonElement>("[data-sign-in]")!;
      expect(signIn.textContent).toBe(`Claude${cue}${translate(locale, "engines.signIn")}`);
      expect(signIn.querySelector("svg")).not.toBeNull();
      expect(signIn.className).toContain(PRIMARY_BUTTON);
      expect(document.activeElement).toBe(skip);
      expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(true);
      expect(fetchMock.mock.calls.every(([url]) => !url.includes("/sign-in"))).toBe(true);
      await press(row());
      expect(row().textContent).not.toContain(cue);
      expect(row().textContent).toContain(translate(locale, "engines.finishInOpenedBrowser"));
      expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/sign-in"))).toEqual([
        ["/api/instances/claude/sign-in", expect.objectContaining({ method: "POST" })],
      ]);
    });

  it.each(["running", "opened"])("checks Claude sign-in after a Mac install reports %s", async (result) => {
    const openEngineInstall = vi.fn(async () => result);
    Object.assign(window.ogb!, { platform: "darwin", systemVersion: "14.3", openEngineInstall });
    const claude = instances[0]!;
    claude.install!.command!.darwin = "install-claude";
    claude.install!.signInCommand = "claude auth login";
    claude.install!.login = { args: ["auth", "login"] };
    const row = () => host.querySelector('[data-engine-connect="claude"]')!;
    const refresh = async (authenticated?: boolean, loginState?: InstanceInfo["loginState"]) => {
      instances[0] = { ...claude, loginState, snapshot: { state: "available", authChecked: true, authenticated } };
      await act(async () => { window.dispatchEvent(new Event("focus")); });
    };
    const needsLogin = () => {
      expect(row().hasAttribute("data-onboarding-ready")).toBe(false);
      expect(row().querySelectorAll("[data-sign-in]")).toHaveLength(1);
      expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(true);
    };
    await connect();
    await press(row());
    expect(openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
    await refresh(false);
    needsLogin();
    expect(row().textContent!.includes(translate("en", "engineConnect.installed"))).toBe(result === "opened");
    await refresh();
    needsLogin();
    await refresh(false, "complete");
    needsLogin();
    await refresh(false, "cancelled");
    needsLogin();
    expect(fetchMock.mock.calls.every(([url]) => !url.includes("/sign-in"))).toBe(true);
    await refresh(true, "pending");
    expect(row().hasAttribute("data-onboarding-ready")).toBe(false);
    expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(true);
    expect(row().textContent).toContain("Cancel");
    await refresh(true, "complete");
    expect(row().textContent).toContain("Claude is ready");
    expect(row().querySelector("[data-sign-in]")).toBeNull();
    expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(false);
    expect(fetchMock.mock.calls.every(([, options]) => (options?.method ?? "GET") === "GET")).toBe(true);
  });

  it.each(["running", "opened"])("requires a new Claude answer after a Mac install reports %s", async (result) => {
    Object.assign(window.ogb!, { platform: "darwin", systemVersion: "14.3", openEngineInstall: async () => result });
    const claude = instances[0]!;
    claude.install!.command!.darwin = "install-claude";
    claude.install!.login = { args: ["auth", "login"] };
    const registry = new ProviderRegistry([makeFakeDriver({ kind: "claudeAgent" }).driver]);
    const probe = async (snapshot: InstanceInfo["snapshot"]) => {
      registry.get("claude")!.snapshot = async () => snapshot;
      return (await registry.describe({ refresh: true }))[0]!.snapshot;
    };
    const row = () => host.querySelector('[data-engine-connect="claude"]')!;
    const show = async (snapshot: InstanceInfo["snapshot"], ready: boolean) => {
      instances[0] = { ...claude, snapshot };
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(row().hasAttribute("data-onboarding-ready")).toBe(ready);
      expect(row().querySelectorAll("[data-sign-in]")).toHaveLength(ready ? 0 : 1);
      expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(!ready);
    };
    try {
      await registry.load({ claude: { driver: "claudeAgent" } });
      const positive = { state: "available" as const, authenticated: true, account: "Main" };
      await probe(positive);
      claude.snapshot = await probe({ state: "unavailable", cliMissing: true });
      await connect();
      await press(row());
      const retained = await probe({ state: "available" });
      expect(retained).toMatchObject(positive);
      await show(retained, false);
      await show(await probe({ state: "available" }), false);
      await show(await probe(positive), true);
      await show(await probe({ state: "available" }), true);
      await show(await probe({ state: "available", authenticated: false }), false);
    } finally {
      await registry.disposeAll();
    }
  });

  it("checks the selected Main separately after a Mac install from Show Commands", async () => {
    Object.assign(window.ogb!, { platform: "darwin", systemVersion: "14.3" });
    const base = instances[0]!;
    base.install!.command!.darwin = "install-claude";
    base.install!.login = { args: ["auth", "login"] };
    const other = { ...base, instanceId: "other", accountOf: "claude" };
    instances = [base, { ...other, snapshot: { state: "available", authenticated: true } }];
    await render();
    await click("Continue");
    await click("Show Commands");
    await press(host.querySelector("[data-engine-connect-commands]")!);
    expect(window.ogb!.openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
    const fresh = { state: "available" as const, authenticated: true, authChecked: true };
    const retained = { ...fresh, retainedSignIn: true };
    const row = () => host.querySelector('[data-engine-connect="claude"]')!;
    const select = async (main: boolean, snapshot: InstanceInfo["snapshot"], ready: boolean) => {
      instances = [{ ...base, snapshot: fresh, pickerSnapshot: main ? snapshot : fresh },
        { ...other, accountMain: main, snapshot }];
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(row().hasAttribute("data-onboarding-ready")).toBe(ready);
      expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(!ready);
    };
    await select(true, retained, false);
    await select(false, retained, true);
    await select(true, retained, false);
    await press(row());
    expect(fetchMock).toHaveBeenCalledWith("/api/instances/other/sign-in", expect.objectContaining({ method: "POST" }));
    await advance(2000);
    expect(row().querySelector("[data-sign-in]")).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(true);
    await select(true, fresh, true);
    await select(true, retained, true);
  });

  it("does not verify a retained Claude sign-in from the login poll after installing", async () => {
    Object.assign(window.ogb!, { platform: "darwin", systemVersion: "14.3" });
    const claude = instances[0]!;
    claude.install!.command!.darwin = "install-claude";
    claude.install!.login = { args: ["auth", "login"] };
    const onVerified = vi.fn();
    const show = () => render(createElement(EngineConnect, { instances, onRefresh: refreshInstances, onVerified }));
    const row = () => host.querySelector('[data-engine-connect="claude"]')!;
    await show();
    await press(row());
    instances = [{ ...claude, snapshot: { state: "available", authenticated: true, authChecked: true, retainedSignIn: true } }];
    await show();
    await press(row());
    await advance(2000);
    expect(onVerified).not.toHaveBeenCalled();
    expect(row().querySelector("[data-sign-in]")).not.toBeNull();
    await press(row());
    instances = [{ ...claude, snapshot: { state: "available", authenticated: true } }];
    await advance(2000);
    expect(onVerified).toHaveBeenCalledExactlyOnceWith(instances[0]);
  });

  it.each([
    ["darwin", "claude", false], ["win32", "claude", true], ["darwin", "codex", true],
  ] as const)("keeps retained access on %s for %s with install %s", async (platform, id, install) => {
    Object.assign(window.ogb!, { platform, systemVersion: "14.3" });
    const engine = instances.find((item) => item.instanceId === id)!;
    engine.install!.command!.darwin = "install";
    await connect();
    const row = () => host.querySelector(`[data-engine-connect="${id}"]`)!;
    if (install) await press(row());
    engine.snapshot = { state: "available", authenticated: true, authChecked: true, retainedSignIn: true };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(row().hasAttribute("data-onboarding-ready")).toBe(true);
    expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(false);
  });

  it("keeps an existing Claude sign-in on Mac without launching setup", async () => {
    Object.assign(window.ogb!, { platform: "darwin", systemVersion: "14.3" });
    await connect();
    instances[0]!.snapshot = { state: "available", authChecked: true, authenticated: true };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    expect(row.hasAttribute("data-onboarding-ready")).toBe(true);
    expect(row.querySelector("[data-sign-in]")).toBeNull();
    expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(false);
    expect(window.ogb!.openEngineInstall).not.toHaveBeenCalled();
    await click("Continue");
    expect(host.textContent).toContain("You're all set");
    expect(host.querySelector("[data-engine-connect-panel]")).toBeNull();
  });

  describe("Windows installs from Show Commands", () => {
    const focus = () => act(async () => { window.dispatchEvent(new Event("focus")); });
    const row = () => host.querySelector('[data-engine-connect="claude"]')!;
    const next = () => host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!;

    beforeEach(() => {
      instances[0]!.install!.login = { args: ["auth", "login"] };
    });

    async function launch(locale: "en" | "ko" = "en") {
      persistPreference(locale);
      const onDone = vi.fn();
      await render(createElement(Onboarding, { onDone }));
      await click(translate(locale, "noEngines.title"));
      await click(translate(locale, "engineConnect.commands"));
      await click(translate(locale, "engines.install"), host.querySelector("[data-engine-connect-commands]")!);
      expect(window.ogb!.openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
      expect(host.textContent).not.toContain(translate(locale, "engineConnect.installed"));
      expect(next().disabled).toBe(true);
      return onDone;
    }

    it.each(["en", "ko"] as const)("highlights only the installed engine on focus and still allows skipping in %s", async (locale) => {
      const onDone = await launch(locale);
      const cue = translate(locale, "engineConnect.installed");
      const claude = row();
      for (const instance of instances.slice(0, 2)) instance.snapshot = { state: "available", authenticated: false };
      await focus();
      expect(fetchMock).toHaveBeenLastCalledWith("/api/instances?refresh=1");
      expect(row()).toBe(claude);
      expect(claude.querySelectorAll("[data-sign-in]")).toHaveLength(1);
      const signIn = claude.querySelector("[data-sign-in]")!;
      expect(signIn.textContent).toBe(`Claude${cue}${translate(locale, "engines.signIn")}`);
      expect(signIn.className).toContain(PRIMARY_BUTTON);
      expect(signIn.querySelector("svg")).not.toBeNull();
      const codex = host.querySelector('[data-engine-connect="codex"] [data-sign-in]')!;
      expect(codex.textContent).not.toContain(cue);
      expect(codex.className).not.toContain("bg-accent");
      expect(host.querySelector("[data-onboarding-ready]")).toBeNull();
      expect(next().disabled).toBe(true);
      expect(onDone).not.toHaveBeenCalled();
      await click(translate(locale, "onboarding.skipForNow"));
      await click(translate(locale, "onboarding.openOrbit"));
      expect(onDone).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls.every(([url]) => !url.includes("/sign-in"))).toBe(true);
    });

    it("claims nothing for a closed installer until the CLI is found", async () => {
      await launch();
      await focus();
      expect(row().querySelector("button")!.textContent).toBe("ClaudeOpen Again");
      expect(row().textContent).not.toContain("Installed. Sign in to finish.");
      expect(next().disabled).toBe(true);
    });

    it("waits for the selected CLI after opening a blank terminal from NoEngines", async () => {
      Object.assign(window.ogb!, { openEngineInstall: vi.fn(async () => "opened") });
      await render(createElement(NoEngines));
      await click("Show Commands");
      const commands = host.querySelector("[data-engine-connect-commands]")!;
      const card = [...commands.children].find((node) => node.querySelector("code")?.textContent === "install-codex")!;
      await click("Install", card);
      expect(window.ogb!.openEngineInstall).toHaveBeenCalledExactlyOnceWith("codex");
      expect(host.querySelector('[data-engine-connect="codex"]')!.textContent).toContain(translate("en", "engine.pasteAndEnter"));
      expect(host.textContent).not.toContain("Installed. Sign in to finish.");
      instances[1]!.snapshot = { state: "available", authenticated: false };
      await focus();
      expect(refreshInstances).toHaveBeenCalledExactlyOnceWith("passive");
      await render(createElement(NoEngines));
      expect(host.querySelector('[data-engine-connect="codex"] [data-sign-in]')!.textContent).toContain("Installed. Sign in to finish.");
      expect(row().textContent).not.toContain("Installed. Sign in to finish.");
    });

    it("does not claim an install after a failed launch", async () => {
      window.ogb!.openEngineInstall = vi.fn(async () => { throw new Error("ENOSPC"); });
      await launch();
      expect(host.textContent).toContain("Your drive is full");
      instances[0]!.snapshot = { state: "available", authenticated: false };
      await focus();
      expect(row().querySelector("[data-sign-in]")!.textContent).toBe("ClaudeSign In");
      expect(next().disabled).toBe(true);
    });

    it("leaves the manual cue off for browser sign-in", async () => {
      delete instances[0]!.install!.login;
      await launch();
      instances[0]!.snapshot = { state: "available", authenticated: false };
      await focus();
      expect(row().querySelector("[data-sign-in]")!.textContent).toBe("ClaudeSign In");
      expect(row().querySelector(".bg-accent")).toBeNull();
      expect(next().disabled).toBe(true);
    });

    it.each(["cancelled", "refused"])("returns to plain Sign In after a %s attempt", async (outcome) => {
      await launch();
      instances[0]!.snapshot = { state: "available", authenticated: false };
      await focus();
      expect(row().textContent).toContain("Installed. Sign in to finish.");
      if (outcome === "refused") fetchMock.mockResolvedValueOnce(Response.json({ error: "busy" }, { status: 409 }));
      await press(row());
      if (outcome === "cancelled") await click("Cancel", row());
      expect(row().querySelector("[data-sign-in]")!.textContent).toBe("ClaudeSign In");
      expect(row().querySelector(".bg-accent")).toBeNull();
      expect(next().disabled).toBe(true);
    });

    it.each(["pending", "failed", "cancelled", "complete"] as const)("skips the cue when sign-in is %s", async (loginState) => {
      await launch();
      const authenticated = loginState === "complete";
      instances[0] = { ...instances[0]!, loginState, snapshot: { state: "available", authenticated } };
      await focus();
      expect(row().textContent).not.toContain("Installed. Sign in to finish.");
      expect(row().querySelector(".bg-accent")).toBeNull();
      expect(row().hasAttribute("data-onboarding-ready")).toBe(authenticated);
      expect(next().disabled).toBe(!authenticated);
    });
  });

  it("keeps the cue on each manual install until that AI signs in", async () => {
    const cue = "Installed. Sign in to finish.";
    const show = () => render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const row = (id: string) => host.querySelector(`[data-engine-connect="${id}"]`)!;
    for (const instance of instances.slice(0, 2)) instance.install!.login = { args: ["login"] };
    instances[2]!.snapshot = { state: "available", authenticated: false };
    instances[3]!.snapshot = { state: "available", authenticated: true };
    await show();
    await press(row("claude"));
    await press(row("codex"));
    instances[0]!.snapshot = { state: "checking" };
    instances[1]!.snapshot = { state: "available", authenticated: false };
    await show();
    expect(row("claude").textContent).not.toContain(cue);
    expect(row("codex").textContent).toContain(cue);
    expect(row("codex").querySelector("[data-sign-in]")!.className).toContain(PRIMARY_BUTTON);
    expect(row("grok").textContent).not.toContain(cue);
    expect(row("antigravity").textContent).not.toContain(cue);
    instances[0]!.snapshot = { state: "available", authenticated: false };
    await show();
    expect(row("claude").textContent).toContain(cue);
    expect(row("codex").textContent).toContain(cue);
    instances[1] = { ...instances[1]!, loginState: "failed" };
    await show();
    expect(row("codex").textContent).not.toContain(cue);
    instances[1] = { ...instances[1]!, loginState: "complete", snapshot: { state: "available", authenticated: true } };
    await show();
    expect(row("codex").textContent).toBe("Codex is readyChatGPT account");
    expect(row("claude").textContent).toContain(cue);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("joins a sign-in already waiting for a code when the install finishes", async () => {
    instances[0]!.install!.login = { args: ["auth", "login"] };
    await connect();
    await click(CLAUDE_INSTALL);
    instances[0] = { ...instances[0]!, snapshot: { state: "available", authenticated: false }, loginState: "pending" };
    fetchMock.mockImplementation(async (url: string) => Response.json(url.endsWith("/sign-in") ? { inputGeneration: 1 } : { instances }));
    await advance(5000);
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    expect(row.querySelector("input[type=password]")).not.toBeNull();
    expect(row.querySelector("[data-sign-in]")).toBeNull();
    expect(row.textContent).not.toContain("Installed. Sign in to finish.");
    expect(fetchMock.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
  });

  it("waits for a confirmed install after a timeout and still lets the user skip", async () => {
    const onDone = vi.fn();
    instances[0]!.install!.login = { args: ["auth", "login"] };
    await render(createElement(Onboarding, { onDone }));
    await click("Connect an AI");
    await click(CLAUDE_INSTALL);
    await advance(600000);
    expect(host.textContent).toContain("Didn't finish?");
    expect(host.textContent).not.toContain("Installed. Sign in to finish.");
    await click("ClaudeTry Again");
    expect(host.textContent).not.toContain("Installed. Sign in to finish.");
    instances[0]!.snapshot = { state: "available", authenticated: false };
    await advance(5000);
    expect(host.textContent).toContain("Installed. Sign in to finish.");
    await click("Skip for now");
    await click("Open Wink");
    expect(onDone).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.every(([url]) => !url.includes("/sign-in"))).toBe(true);
  });

  it("keeps independent deadlines and stops probing when the last install completes", async () => {
    await connect();
    await click(CLAUDE_INSTALL);
    await advance(10000);
    await press(host.querySelector('[data-engine-connect="codex"]')!);
    instances = instances.map((row) => row.instanceId === "claude" ? { ...row, snapshot: { state: "available", authenticated: true } } : row);
    await advance(5000);
    expect(host.textContent).toContain("Claude is ready");
    expect(host.querySelector('[data-engine-connect="codex"]')!.textContent).toContain("Finish in the window that opened.");
    instances = instances.map((row) => ({ ...row, snapshot: { state: "available", authenticated: true } }));
    await advance(5000);
    const count = fetchMock.mock.calls.length;
    await advance(600000);
    expect(fetchMock).toHaveBeenCalledTimes(count);
  });

  it("keeps the five-second cadence when another engine starts between probes", async () => {
    await connect();
    await click(CLAUDE_INSTALL);
    await advance(2500);
    await press(host.querySelector('[data-engine-connect="codex"]')!);
    await advance(2500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advance(5000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("moves the row to Sign In as soon as the installer reports done, without waiting for the five-second probe", async () => {
    instances[0]!.install = { ...instances[0]!.install!, login: { args: ["auth", "login"] } };
    let installerDone: (() => void) | undefined;
    Object.assign(window.ogb!, { onEngineInstallDone: (cb: () => void) => { installerDone = cb; return () => { installerDone = undefined; }; } });
    await connect();
    await click(CLAUDE_INSTALL);
    const row = () => host.querySelector('[data-engine-connect="claude"]')!;
    expect(row().textContent).toContain("Open Again");
    expect(row().textContent).toContain("Finish in the window that opened.");
    expect(installerDone).toBeDefined();
    instances[0]!.snapshot = { state: "available", authenticated: false };
    const probes = fetchMock.mock.calls.length;
    await act(async () => installerDone!());
    expect(fetchMock.mock.calls.length).toBeGreaterThan(probes);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("/api/instances?refresh=1");
    expect(row().textContent).not.toContain("Open Again");
    expect(row().textContent).not.toContain("Finish in the window that opened.");
    expect(row().querySelector("[data-sign-in]")).not.toBeNull();
  });

  it("shows Sign In on the one check an installer finish starts, with the app's own Connect screen behind setup", async () => {
    instances[0]!.install = { ...instances[0]!.install!, login: { args: ["auth", "login"] } };
    const listeners = new Set<() => void>();
    Object.assign(window.ogb!, { onEngineInstallDone: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; } });
    await render(inStore(createElement(NoEngines, { key: "app" }), createElement(Onboarding, { key: "setup", onDone: vi.fn() })));
    const setup = host.querySelector('[role="dialog"]')!;
    await click("Connect an AI", setup);
    await click(CLAUDE_INSTALL, setup);
    const row = () => setup.querySelector('[data-engine-connect="claude"]')!;
    expect(row().textContent).toContain("Open Again");
    const answers: ((response: Response) => void)[] = [];
    const checks: string[] = [];
    fetchMock.mockImplementation((url: string) => new Promise<Response>((resolve) => { checks.push(url); answers.push(resolve); }));
    await act(async () => { for (const done of listeners) done(); });
    expect.soft(checks, "one check for both screens").toEqual(["/api/instances?refresh=1"]);
    instances = instances.map((instance) => instance.instanceId === "claude" ? { ...instance, snapshot: { state: "available", authenticated: false } } : instance);
    await act(async () => answers[0]!(Response.json({ instances })));
    expect.soft(row().querySelector("[data-sign-in]"), "the visible row takes the first answer").not.toBeNull();
    expect.soft(row().textContent).not.toContain("Open Again");
    expect(checks, "and no second check follows").toHaveLength(1);
  });

  it.each([1, 3])("runs one fresh check right after the one in flight when the installer reports done %i times", async (reports) => {
    instances[0]!.install = { ...instances[0]!.install!, login: { args: ["auth", "login"] } };
    let installerDone: (() => void) | undefined;
    Object.assign(window.ogb!, { onEngineInstallDone: (cb: () => void) => { installerDone = cb; return () => { installerDone = undefined; }; } });
    await connect();
    await click(CLAUDE_INSTALL);
    const row = () => host.querySelector('[data-engine-connect="claude"]')!;
    const before = Response.json({ instances });
    let answer!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await advance(5000);
    const checks = fetchMock.mock.calls.length;
    instances = instances.map((instance) => instance.instanceId === "claude" ? { ...instance, snapshot: { state: "available", authenticated: false } } : instance);
    await act(async () => { for (let i = 0; i < reports; i++) installerDone!(); });
    expect(fetchMock, "never two checks at once").toHaveBeenCalledTimes(checks);
    await act(async () => answer(before));
    expect(fetchMock).toHaveBeenCalledTimes(checks + 1);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("/api/instances?refresh=1");
    expect(row().textContent).not.toContain("Open Again");
    expect(row().querySelector("[data-sign-in]")).not.toBeNull();
  });

  it("still runs the queued check for the app's own screen when setup closes first", async () => {
    let installerDone: (() => void) | undefined;
    Object.assign(window.ogb!, { onEngineInstallDone: (cb: () => void) => { installerDone = cb; return () => {}; } });
    const app = createElement(NoEngines, { key: "app" });
    await render(inStore(app, createElement(Onboarding, { key: "setup", onDone: vi.fn() })));
    const setup = host.querySelector('[role="dialog"]')!;
    await click("Connect an AI", setup);
    await click(CLAUDE_INSTALL, setup);
    let answer!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await advance(5000);
    const checks = fetchMock.mock.calls.length;
    await act(async () => installerDone!());
    await render(inStore(app));
    const before = Response.json({ instances });
    instances = instances.map((instance) => instance.instanceId === "claude" ? { ...instance, snapshot: { state: "available", authenticated: false } } : instance);
    await act(async () => answer(before));
    expect(fetchMock).toHaveBeenCalledTimes(checks + 1);
    expect(host.querySelector('[data-engine-connect="claude"] [data-sign-in]')).not.toBeNull();
  });

  it("keeps a finished sign-in when a check from before it answers late", async () => {
    instances[0] = { ...instances[0]!, snapshot: { state: "available", authenticated: false } };
    await render();
    await click("Continue");
    await press(host.querySelector('[data-engine-connect="claude"]')!);
    const before = Response.json({ instances });
    let answer!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await act(async () => window.dispatchEvent(new Event("focus")));
    instances[0] = { ...instances[0]!, loginState: "complete", snapshot: { state: "available", authenticated: true } };
    await advance(2000);
    const primary = host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!;
    expect(primary.disabled).toBe(false);
    await act(async () => answer(before));
    expect(primary.disabled).toBe(false);
    expect(host.textContent).toContain("Claude is ready");
  });

  it.each([true, false])("rechecks when the install window exits without a marker (CLI present %s)", async (installed) => {
    const tempDir = mkdtempSync(join(tmpdir(), "wink-window-"));
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    const watch = vi.spyOn(fs, "watch");
    syncBuiltinESMExports();
    instances[0]!.install = { ...instances[0]!.install!, login: { args: ["auth", "login"] } };
    let done: (() => void) | undefined;
    Object.assign(window.ogb!, {
      onEngineInstallDone: (cb: () => void) => { done = cb; return () => { done = undefined; }; },
      openEngineInstall: async () => {
        const opened = await openInstallTerminal({ command: "install" }, "win32", (file) => {
          queueMicrotask(() => {
            child.emit("spawn");
            if (file === "cmd.exe") child.emit("exit", 0, null);
            else child.stdout.emit("data", Buffer.from("1"));
          });
          return child;
        }, { tempDir, onDone: () => done!() });
        return opened ? "running" : "manual";
      },
    });
    try {
      await connect();
      await click(CLAUDE_INSTALL);
      const row = () => host.querySelector('[data-engine-connect="claude"]')!;
      expect(row().textContent).toContain("Finish in the window that opened.");
      const watcher = watch.mock.results[0]!.value;
      const close = vi.spyOn(watcher, "close");
      if (installed) instances[0]!.snapshot = { state: "available", authenticated: false };
      const probes = fetchMock.mock.calls.length;
      await act(async () => { child.emit("exit", 1, null); child.emit("close", 1, null); });
      expect(fetchMock.mock.calls).toHaveLength(probes + 1);
      expect(row().textContent!.includes("Finish in the window that opened.")).toBe(!installed);
      expect(Boolean(row().querySelector("[data-sign-in]"))).toBe(installed);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      watch.mock.results[0]?.value?.close();
      watch.mockRestore();
      syncBuiltinESMExports();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("stops polling and focus rechecks when the screen unmounts", async () => {
    await connect();
    await click(CLAUDE_INSTALL);
    await act(async () => root!.unmount());
    root = undefined;
    const count = fetchMock.mock.calls.length;
    await advance(600000);
    window.dispatchEvent(new Event("focus"));
    expect(fetchMock).toHaveBeenCalledTimes(count);
  });

  it.each(["claude", "codex", "antigravity", "grok", "muse"])("explains a full drive when writing the %s installer fails", async (id) => {
    const handlers = new Map<string, InstallHandler>();
    registerEngineInstall({ handle: (channel, fn) => { handlers.set(channel, fn); } }, {
      trusted: () => true, server: () => ({ port: 1 }), copy: vi.fn(), blank: async () => false, platform: "win32",
      fetch: async () => ({ ok: true, json: async () => ({ command: "stub" }) }),
      open: async () => { throw Object.assign(new Error("write"), { code: "ENOSPC" }); },
    });
    Object.assign(window.ogb!, { openEngineInstall: () => handlers.get("engine:install")!({}, id) });
    await connect();
    const row = host.querySelector(`[data-engine-connect="${id}"]`)!;
    await press(row);
    expect(row.textContent).toContain("Your drive is full. Free up some space, then try again.");
    expect(row.textContent).not.toMatch(/ENOSPC|Paste|DNS|network/);
    expect(row.querySelector(".text-danger")).toBeNull();
  });

  it("offers retry and commands when the installer and clipboard fail", async () => {
    window.ogb!.openEngineInstall = vi.fn(async () => { throw new Error("No handler registered"); });
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    await connect();
    await click(CLAUDE_INSTALL);
    expect(host.textContent).toContain("Didn't finish?");
    await click("Show Commands");
    expect(host.querySelector("code")?.textContent).toBe("install-claude");
    expect(host.textContent).toContain("Try Again");
  });

  it("opens commands by default in a browser and copies the install command", async () => {
    Object.assign(window, { ogb: undefined });
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await connect();
    expect(host.querySelector("code")?.textContent).toBe("install-claude");
    expect(host.textContent).toContain("Copy Command");
    await click("Copy Command");
    expect(copy).toHaveBeenCalledWith("install-claude");
    await advance(30000);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/instances", "/api/bots?messages=0"]);
  });

  it("shares EngineConnect when an engine was installed before opening", async () => {
    instances[0]!.snapshot = { state: "available", authenticated: false };
    await render();
    await click("Continue");
    expect(host.textContent).toContain("Wink found these on your PC.");
    expect(host.querySelector("[data-engine-connect-panel]")).not.toBeNull();
    expect(host.textContent).toContain("ClaudeSign In");
    expect(host.querySelector("code")).toBeNull();
    const next = [...host.querySelectorAll("button")].find((button) => button.textContent === "Continue")!;
    expect(next.disabled).toBe(true);
    expect(next.className).not.toMatch(/flex-1|w-full/);
    expect(next.parentElement!.parentElement!.textContent).toBe("BackSkip for nowContinue");
    expect(host.textContent).not.toContain("Optional setup");
    instances[0]!.snapshot = { state: "available", authenticated: true };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.textContent).toContain("Claude is ready");
    await click("Continue");
    expect(host.textContent).toContain("You're all set");
    expect(host.textContent).toContain("Open Wink");
  });

  it("shows a ready Codex above Other AIs using the existing row", async () => {
    instances[1]!.snapshot = { state: "available", authenticated: true };
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const row = host.querySelector('[data-engine-connect="codex"]')!;
    expect(row.textContent).toContain("Codex is ready");
    expect(row.hasAttribute("data-onboarding-ready")).toBe(true);
    expect(row.querySelector("button")!.disabled).toBe(true);
    const html = host.innerHTML;
    expect(html.indexOf('data-engine-connect="codex"')).toBeLessThan(html.indexOf("Other AIs"));
    expect(html.indexOf('data-engine-connect="claude"')).toBeGreaterThan(html.indexOf("Other AIs"));
    expect(host.querySelector("code")).toBeNull();
  });

  it("shares the Claude-first desktop NoEngines screen and focus recheck", async () => {
    await render(createElement(NoEngines));
    expect(host.textContent).toContain(CLAUDE_INSTALL);
    expect(host.querySelector("code")).toBeNull();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(refreshInstances).toHaveBeenCalledExactlyOnceWith("passive");
    await click(CLAUDE_INSTALL);
    await advance(5000);
    expect(refreshInstances).toHaveBeenCalledTimes(2);
    expect(refreshInstances).toHaveBeenLastCalledWith("passive");
    expect(refreshInstances.mock.calls.every((args) => !args.includes(true))).toBe(true);
  });

  it("keeps an onboarding poll response that takes longer than five seconds, including a focus check", async () => {
    await connect();
    await click(CLAUDE_INSTALL);
    fetchMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 12000));
      return Response.json({ instances: instances.map((row) => row.instanceId === "claude"
        ? { ...row, snapshot: { state: "available", authenticated: true } } : row) });
    });
    await advance(5000);
    await advance(5000);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await advance(7000);
    expect(host.textContent).toContain("Claude is ready");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/instances", "/api/instances?refresh=1"]);
  });

  it.each(["claude", "codex", "grok", "muse"])("offers Sign In and keeps Continue off while %s's first auth check cannot tell", async (id) => {
    instances = instances.map((row) => row.instanceId === id ? { ...row, snapshot: { state: "available", authChecked: true } } : row);
    await render();
    await click("Continue");
    const row = host.querySelector(`[data-engine-connect="${id}"]`)!;
    expect(row.hasAttribute("data-onboarding-ready")).toBe(false);
    expect(row.querySelector("[data-sign-in]")).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!.disabled).toBe(true);
  });

  it("continues after verified sign-in without asking the fleet to probe again", async () => {
    await connect();
    await click(CLAUDE_INSTALL);
    instances[0] = { ...instances[0]!, snapshot: { state: "available", authenticated: false } };
    await advance(5000);
    await press(host.querySelector('[data-engine-connect="claude"]')!);
    instances[0] = { ...instances[0]!, loginState: "pending" };
    await advance(2000);
    const primary = host.querySelector<HTMLButtonElement>("[data-engine-connect-primary]")!;
    expect(primary.disabled).toBe(true);
    instances[0] = { ...instances[0]!, loginState: "complete", snapshot: { state: "available", authenticated: true } };
    fetchMock.mockImplementation(async (url: string) => url.includes("?refresh=1") ? new Response("", { status: 503 })
      : Response.json(url === "/api/instances" ? { instances } : {}));
    await advance(2000);
    expect(primary.disabled).toBe(false);
    expect(primary.textContent).toBe("Continue");
    await click("Continue");
    expect(host.textContent).toContain("You're all set");
    expect(host.textContent).toContain("Open Wink");
  });

  it("keeps Connect usable when a status refresh fails", async () => {
    await connect();
    fetchMock.mockResolvedValue(new Response("", { status: 503 }));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Wink is still getting ready");
    expect(host.textContent).toContain(CLAUDE_INSTALL);
    expect(host.textContent).toContain("Try again");
  });

  it("lets a Windows user switch languages on Welcome and Connect", async () => {
    const setLocalePreference = vi.fn(async () => {});
    Object.assign(window.ogb!, { setLocalePreference });
    await render();
    await click("한국어");
    expect(document.documentElement.lang).toBe("ko");
    expect(setLocalePreference).toHaveBeenCalledWith("ko");
    await click(translate("ko", "noEngines.title"));
    await click("English");
    expect(document.documentElement.lang).toBe("en");
    expect(host.textContent).toContain("Connect an AI");
  });

  it("explains how to use the installer command when only clipboard copy worked", async () => {
    Object.assign(window.ogb!, { openEngineInstall: vi.fn(async () => "copied") });
    await connect();
    await click(CLAUDE_INSTALL);
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    expect(row.textContent).toContain(translate("en", "engine.commandCopied"));
    expect(row.textContent).toContain(translate("en", "engine.pasteAndEnter"));
    expect(host.querySelector("[data-engine-connect-commands] code")?.textContent).toBe("install-claude");
  });

  it("keeps focus in the sign-in code field when a different installer triggers a refresh", async () => {
    instances[0] = { ...instances[0]!, snapshot: { state: "available", authenticated: false } };
    await render();
    await click("Continue");
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" || url.endsWith("/sign-in")) return Response.json({ inputGeneration: 1 });
      return Response.json({ instances: instances.map((row) => ({ ...row })) });
    });
    await press(host.querySelector('[data-engine-connect="claude"]')!);
    instances[0] = { ...instances[0]!, loginState: "pending" };
    await press(host.querySelector('[data-engine-connect="codex"]')!);
    const input = host.querySelector("input[type=password]")!;
    (input as HTMLInputElement).focus();
    await advance(5000);
    expect(document.activeElement).toBe(input);
  });

  it("shows the Codex device limit with a way to choose another engine", async () => {
    instances[1] = { ...instances[1]!, snapshot: { state: "available", authenticated: false }, loginState: "failed", loginError: "device_cap" };
    await render();
    await click("Continue");
    expect(host.querySelector('[data-engine-connect="codex"]')?.textContent).toContain("Codex reached its device limit");
    expect(host.textContent).toContain("Other AIs");
  });

  it("keeps the rows, progress and tiles of a second install while a refresh is out", async () => {
    instances[0]!.snapshot = { state: "available", authenticated: false };
    await render();
    await click("Continue");
    await press(host.querySelector('[data-engine-connect="codex"]')!);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(host.querySelector("[data-install-tiles]")).not.toBeNull();
    fetchMock.mockImplementation(() => new Promise(() => {}));
    await advance(5000);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/instances?refresh=1");
    expect(host.querySelector('[data-engine-connect="codex"]')?.textContent).toContain("Finish in the window that opened.");
    expect(host.querySelector("[data-install-tiles]")).not.toBeNull();
  });

  it("shows paste guidance and commands for a blank terminal, polling until the ten-minute deadline", async () => {
    Object.assign(window.ogb!, { platform: "linux", openEngineInstall: vi.fn(async () => "opened") });
    await connect();
    await click(CLAUDE_INSTALL);
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    expect(row.textContent).toContain("Paste the command in Terminal and press Enter.");
    expect(row.textContent).toContain("Open Again");
    expect(row.textContent).not.toContain("Finish in the window that opened.");
    expect(host.querySelector("[data-engine-connect-commands] code")?.textContent).toBe("install-claude");
    await advance(595000);
    expect(fetchMock).toHaveBeenCalledTimes(120);
    await advance(25000);
    expect(fetchMock).toHaveBeenCalledTimes(120);
    expect(row.textContent).toContain("Didn't finish?");
  });

  it.each(["claudeAgent", "codex"])("signs in the configured %s instance through the server", async (kind) => {
    const instance = instances.find((row) => row.driverKind === kind)!;
    const configured = { ...instance, instanceId: `${instance.instanceId} work/profile`,
      snapshot: { state: "available" as const, authenticated: false } };
    await render(createElement(EngineConnect, { instances: [configured], onRefresh: refreshInstances }));
    expect(host.querySelector("[data-sign-in]")?.textContent).toContain(kind === "codex" ? "Sign in to Codex" : "ClaudeSign In");
    await press(host.querySelector("[data-engine-connect]")!);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`/api/instances/${encodeURIComponent(configured.instanceId)}/sign-in`,
      expect.objectContaining({ method: "POST", body: '{"device":false}' }));
    expect(window.ogb!.openEngineSignIn).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex", "grok", "antigravity", "muse"])("renders ready %s as a row with a disabled status pill and no install help", async (id) => {
    const instance = instances.find((row) => row.instanceId === id)!;
    instance.snapshot = { state: "available", authenticated: true };
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const row = host.querySelector(`[data-engine-connect="${id}"]`)!;
    const button = row.querySelector<HTMLButtonElement>("button")!;
    expect(button.textContent?.startsWith(`${instance.displayName} is ready`)).toBe(true);
    expect(button.disabled).toBe(true);
    expect(button.className).not.toContain(PRIMARY_BUTTON);
    expect(row.className).not.toContain("bg-card");
    expect(row.querySelector("p")).toBeNull();
    expect(host.textContent).not.toContain("A window opens and installs Claude.");
  });

  it.each(["en", "ko"] as const)("shows sign-in help instead of install help for installed Claude in %s", async (locale) => {
    persistPreference(locale);
    instances[0]!.snapshot = { state: "available", authenticated: false };
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const row = host.querySelector('[data-engine-connect="claude"]')!;
    expect(row.querySelector("button")!.textContent).toBe(locale === "en" ? "ClaudeSign In" : "Claude로그인");
    expect(row.textContent).toContain(locale === "en" ? "Claude can answer once you're signed in." : "로그인하면 Claude의 답변을 받을 수 있어요.");
    expect(row.textContent).not.toContain(translate(locale, "engineConnect.paid"));
  });

  it.each(["en", "ko"] as const)("shows Claude as its name with one action and no download arrow in %s", async (locale) => {
    persistPreference(locale);
    instances[0]!.snapshot = { state: "available", authenticated: false };
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const button = host.querySelector('[data-engine-connect="claude"] button')!;
    expect(button.textContent).toBe(locale === "en" ? "ClaudeSign In" : "Claude로그인");
    expect(button.querySelector(".lucide-download")).toBeNull();
    instances[0]!.snapshot = { state: "unavailable", cliMissing: true };
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    expect(host.querySelector('[data-engine-connect="claude"] button')!.textContent).toBe(locale === "en" ? CLAUDE_INSTALL : "Claude유료 Claude 계정이 필요해요.설치");
  });

  it.each(["en", "ko"] as const)("keeps each engine's name on one row with Cancel while signing in and once connected in %s", async (locale) => {
    persistPreference(locale);
    for (const instance of instances.slice(0, 2)) instance.snapshot = { state: "available", authenticated: false };
    let signedIn = false;
    fetchMock.mockImplementation(async (url: string) => Response.json(url === "/api/instances"
      ? { instances: instances.map((row) => row.instanceId === "claude" && signedIn ? { ...row, snapshot: { state: "available", authenticated: true } } : { ...row, loginState: "pending" }) }
      : { url: "https://auth.example/sign-in" }));
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const claude = host.querySelector('[data-engine-connect="claude"]')!;
    const codex = host.querySelector('[data-engine-connect="codex"]')!;
    await press(claude);
    await press(codex);
    const cancel = locale === "en" ? "Cancel" : "취소";
    const openAgain = locale === "en" ? "Open Again" : "다시 열기";
    const browser = locale === "en" ? "Finish in the browser that opened." : "열린 브라우저에서 로그인을 마무리하세요.";
    for (const [row, name] of [[claude, "Claude"], [codex, "Codex"]] as const) {
      expect(row.querySelector("[data-sign-in]")).toBeNull();
      expect(row.textContent).toBe(`${name}${openAgain}${cancel}${browser}`);
      expect(nameRow(row).textContent).toBe(`${name}${openAgain}${cancel}`);
      expect(nameRow(row).querySelector("a")?.textContent).toBe(openAgain);
    }
    signedIn = true;
    await advance(2000);
    expect(nameRow(claude).textContent).toBe(`Claude${locale === "en" ? "Connected" : "연결됨"}`);
    expect(nameRow(codex).textContent).toBe(`Codex${openAgain}${cancel}`);
  });

  it.each(["en", "ko"] as const)("keeps the engine's name on a second AI's row while it installs in %s", async (locale) => {
    persistPreference(locale);
    instances[0]!.snapshot = { state: "available", authenticated: true };
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const codex = host.querySelector('[data-engine-connect="codex"]')!;
    await press(codex);
    expect(codex.querySelector("button")!.textContent).toBe(`Codex${locale === "en" ? "Open Again" : "다시 열기"}`);
  });

  it("keeps the browser code form under the signing-in row, not inside it", async () => {
    instances[0]!.snapshot = { state: "available", authenticated: false };
    fetchMock.mockImplementation(async (url: string) => Response.json(url === "/api/instances" ? { instances } : { url: "https://auth.example/sign-in", inputGeneration: 1 }));
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const claude = host.querySelector('[data-engine-connect="claude"]')!;
    await press(claude);
    expect(nameRow(claude).textContent).toBe("ClaudeOpen AgainCancel");
    expect(claude.querySelector("form")!.parentElement).toBe(nameRow(claude).parentElement);
  });

  it.each(["en", "ko"] as const)("names the computer-only rows on a phone in %s", async (locale) => {
    persistPreference(locale);
    Object.assign(window, { ogb: undefined });
    vi.mocked(window.matchMedia).mockReturnValue({ matches: true } as MediaQueryList);
    for (const id of ["claude", "antigravity"]) instances.find((row) => row.instanceId === id)!.snapshot = { state: "available", authenticated: false };
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const computer = locale === "en" ? "Sign in on computer" : "컴퓨터에서 로그인";
    for (const [id, name] of [["claude", "Claude"], ["antigravity", "Gemini (Antigravity)"]]) {
      expect(nameRow(host.querySelector(`[data-engine-connect="${id}"]`)!).textContent).toBe(`${name}${computer}`);
    }
  });

  it("lists only AIs left to install under Show Commands, with no sign-in boxes", async () => {
    Object.assign(window, { ogb: { platform: "win32" } });
    for (const instance of instances.slice(0, 2)) instance.snapshot = { state: "available", authenticated: false };
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    const commands = host.querySelector("[data-engine-connect-commands]")!;
    expect([...commands.querySelectorAll("code")].map((code) => code.textContent)).toEqual(["install-antigravity", "install-grok", "install-muse"]);
    expect(commands.textContent).not.toContain("Sign in to");
    expect(host.querySelector('[data-engine-connect="claude"] button')!.textContent).toBe("ClaudeSign In");
    for (const instance of instances) instance.snapshot = { state: "available", authenticated: false };
    await render(createElement(EngineConnect, { instances, onRefresh: refreshInstances }));
    expect(host.querySelector("[data-engine-connect-commands]")).toBeNull();
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Show Commands")).toBe(false);
  });

  it("keeps Show Commands as its own small link, out of the Back and Continue row", async () => {
    instances[0]!.snapshot = { state: "available", authenticated: false };
    await render();
    await click("Continue");
    const commands = [...host.querySelectorAll("button")].find((button) => button.textContent === "Show Commands")!;
    const next = [...host.querySelectorAll("button")].find((button) => button.textContent === "Continue")!;
    expect(commands.closest("div")!.contains(next)).toBe(false);
    expect(next.parentElement!.parentElement!.textContent).toBe("BackSkip for nowContinue");
  });

  it("resets the connect session on Back after an engine becomes available", async () => {
    await connect();
    instances[0]!.snapshot = { state: "available", authenticated: false };
    await act(async () => window.dispatchEvent(new Event("focus")));
    await click("Back");
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Continue")).toBe(true);
    await click("Continue");
    expect(host.textContent).toContain("Wink found these on your PC.");
  });

  it("uses the configured Antigravity display name", async () => {
    instances.find((row) => row.driverKind === "antigravityAgent")!.displayName = "Gemini Work";
    await connect();
    const row = host.querySelector('[data-engine-connect="antigravity"]')!;
    expect(row.textContent).toContain("Gemini Work");
    expect(row.textContent).not.toContain("Gemini (Antigravity)");
  });

  it("lays NoEngines out like a sign-in page: Wink logo, Claude first, every engine as the same outlined row", async () => {
    await render(createElement(NoEngines));
    const main = host.querySelector("main")!;
    expect(main.querySelector('svg[aria-label="Wink"]')).not.toBeNull();
    const buttons = [...main.querySelectorAll<HTMLButtonElement>("[data-engine-connect] button")];
    expect(buttons.some((button) => button.className.includes(PRIMARY_BUTTON))).toBe(false);
    for (const [index, name] of [CLAUDE_INSTALL, "Install Codex", "Install Gemini (Antigravity)", "Install Grok", "Install Meta Muse"].entries()) {
      const button = buttons[index]!;
      expect(button.textContent).toContain(name);
      expect(button.className).toContain("w-full");
      expect(button.className).toContain("border");
      expect(button.querySelector("svg")).not.toBeNull();
    }
  });

  it.each(["en", "ko"] as const)("shows phone copy with Try Again and Settings in %s, with no commands or idle polling", async (locale) => {
    persistPreference(locale);
    Object.assign(window, { ogb: undefined });
    vi.mocked(window.matchMedia).mockReturnValue({ matches: true } as MediaQueryList);
    await render(createElement(NoEngines));
    expect(host.textContent).toContain(locale === "en"
      ? "Your bots need an AI account. Set one up in Wink on your PC. Most people start with Claude."
      : "봇에는 AI 계정이 필요해요. PC의 Wink에서 설정하세요. 대부분 Claude로 시작해요.");
    expect(host.querySelector("code")).toBeNull();
    expect([...host.querySelectorAll("button")].map((node) => node.textContent)).toEqual(
      locale === "en" ? ["Try Again", "Settings"] : ["다시 시도", "설정"],
    );
    expect(host.querySelector('svg[aria-label="Wink"]')).not.toBeNull();
    await advance(600000);
    expect(refreshInstances).not.toHaveBeenCalled();
  });
});

describe("install tiles", () => {
  const tiles = () => host.querySelector("[data-install-tiles]");
  const loaded = () => act(async () => { await vi.dynamicImportSettled(); });
  const fadeOut = () => advance(MOTION_LARGE_MS);

  it("shows the tiles on first run while Claude installs and drops them once it is installed", async () => {
    await connect();
    expect(tiles()).toBeNull();
    await click(CLAUDE_INSTALL);
    await loaded();
    expect(tiles()).not.toBeNull();
    instances = instances.map((row) => row.instanceId === "claude" ? { ...row, snapshot: { state: "available", authenticated: false } } : row);
    await advance(5000);
    expect(host.textContent).toContain("ClaudeSign In");
    await fadeOut();
    expect(tiles()).toBeNull();
  });

  it("fades the tiles out instead of cutting them", async () => {
    await connect();
    await click(CLAUDE_INSTALL);
    await loaded();
    instances = instances.map((row) => row.instanceId === "claude" ? { ...row, snapshot: { state: "available", authenticated: false } } : row);
    await advance(5000);
    expect(tiles()?.closest("[data-fold]")?.getAttribute("data-fold")).toBe("closing");
    await fadeOut();
    expect(tiles()).toBeNull();
  });

  it("drops the tiles at once when the user prefers reduced motion", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    await connect();
    await click(CLAUDE_INSTALL);
    await loaded();
    expect(tiles()).not.toBeNull();
    instances = instances.map((row) => row.instanceId === "claude" ? { ...row, snapshot: { state: "available", authenticated: false } } : row);
    await advance(5000);
    expect(tiles()).toBeNull();
  });

  it("drops the tiles once the install runs out of time", async () => {
    await connect();
    await click(CLAUDE_INSTALL);
    await loaded();
    expect(tiles()).not.toBeNull();
    await advance(600000);
    expect(host.textContent).toContain("Didn't finish?");
    await fadeOut();
    expect(tiles()).toBeNull();
  });

  it("drops the tiles when the install window fails to open", async () => {
    window.ogb!.openEngineInstall = vi.fn(async () => { throw new Error("No handler registered"); });
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    await connect();
    await click(CLAUDE_INSTALL);
    await loaded();
    expect(host.textContent).toContain("Didn't finish?");
    await fadeOut();
    expect(tiles()).toBeNull();
  });

  it.each(["claude", "codex"])("opens the tiles right under the installing %s row, inside the card", async (id) => {
    await connect();
    await press(host.querySelector(`[data-engine-connect="${id}"]`)!);
    await loaded();
    const section = tiles()!;
    const row = host.querySelector(`[data-engine-connect="${id}"]`)!;
    expect(section).not.toBeNull();
    expect(row.contains(section)).toBe(true);
    expect(row.querySelector("[role=status]")!.nextElementSibling).toBe(section.closest("[data-fold]"));
    expect(host.querySelector("[role=dialog]")!.contains(section)).toBe(true);
    expect(host.querySelectorAll("[data-install-tiles]")).toHaveLength(1);
    expect(section.closest("[data-fold]")?.getAttribute("data-fold-soft")).toBe("true");
  });

  it.each(["win32", "darwin"])("keeps focus on the pressed row, so the list never moves, while the install window is slow to open on %s", async (platform) => {
    let opened!: (status: string) => void;
    Object.assign(window.ogb!, { platform, openEngineInstall: vi.fn(() => new Promise<string>((resolve) => { opened = resolve; })) });
    for (const row of instances) row.install!.command!.darwin = `install-${row.instanceId}`;
    await connect();
    const button = () => host.querySelector<HTMLButtonElement>('[data-engine-connect="claude"] button')!;
    button().focus();
    await act(async () => button().click());
    await loaded();
    expect(tiles()).not.toBeNull();
    await advance(5000);
    expect(document.activeElement).toBe(button());
    await act(async () => button().click());
    expect(window.ogb!.openEngineInstall, "a second press waits for the first").toHaveBeenCalledOnce();
    await act(async () => opened("running"));
    expect(document.activeElement).toBe(button());
  });

  it("never shows the tiles on the no-engines screen", async () => {
    await render(createElement(NoEngines));
    await click(CLAUDE_INSTALL);
    await loaded();
    expect(host.textContent).toContain("Open Again");
    expect(tiles()).toBeNull();
  });
});
