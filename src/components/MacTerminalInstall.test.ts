import "./ProfileFields.test-dom.ts";
import { execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { spawn as spawnPty } from "node-pty";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { EngineRow, EnginesSettings } from "./EnginesSettings";
import { Onboarding } from "./Onboarding";
import { inStore, stubSetupFetch } from "./Onboarding.test-store";
import { RoomToolChip } from "./GroupView";
import { CODEX_ASTRA_UPDATE } from "../../shared/codex-astra";
import { BUILT_IN_DRIVERS } from "../../server/drivers/builtIn.ts";
import { registerEngineInstall, type InstallHandler } from "../../electron/engine-install.mjs";
import { openEngineSignIn } from "../../electron/engine-signin.mjs";
import { createMacInstallLauncher, openBlankTerminal, openInstallTerminal, openSignInTerminal } from "../../electron/terminal-launch.mjs";

const providers = [
  ["claude", "claudeAgent", "Claude"],
  ["codex", "codex", "Codex"],
  ["grok", "grokAgent", "Grok"],
  ["antigravity", "antigravityAgent", "Gemini (Antigravity)"],
  ["muse", "museAgent", "Meta Muse"],
];
const rows = (): InstanceInfo[] => providers.map(([instanceId, driverKind, displayName]) => ({
  instanceId, driverKind, displayName, installHost: "darwin",
  install: BUILT_IN_DRIVERS.find((driver) => driver.driverKind === driverKind)!.install!,
  snapshot: { state: "unavailable", cliMissing: true }, models: { default: "", options: [] },
}));

function spec(id: string) {
  const row = rows().find((row) => row.instanceId === id)!;
  return { driverKind: row.driverKind, command: row.install!.command!.darwin!, signInCommand: row.install!.signInCommand, login: !!row.install!.login };
}

function bridge(code: number | "missing", blankCode = code) {
  const calls: string[] = [];
  const copied: string[] = [];
  const copy = vi.fn((text: string) => { copied.push(text); });
  // Terminal can assign the same device to a new login session after a tab closes.
  const tty = "/dev/ttys001";
  let pid = 100;
  let session: string | undefined;
  const newTab = () => { session = `${++pid} Sat Dec 12 00:00:00 2026`; };
  const focused: string[] = [];
  let focusCode = 0;
  let resolveInstall = true;
  let dispatchScript = "";
  let pauseDispatch: (() => Promise<void>) | undefined;
  let pauseActivation: Promise<void> | undefined;
  function child(file: string, args: string[], _options?: unknown, done?: (error: Error | null, stdout: string) => void) {
    expect(file).toBe("osascript");
    const script = args.filter((_, index) => index % 2).join("\n");
    const step = script.includes("do script") ? "dispatch" : script.includes("selected tab") ? "focus" : "activate";
    const result = step === "dispatch" ? code : step === "focus" ? focusCode : blankCode;
    const proc = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(async () => {
      if (result === "missing") {
        const error = new Error("ENOENT");
        if (done) done(error, "");
        else proc.emit("error", error);
        return;
      }
      calls.push(step);
      proc.emit("spawn");
      if (step === "dispatch" && pauseDispatch) await pauseDispatch();
      if (step === "activate" && pauseActivation) await pauseActivation;
      if (step === "dispatch" && result === 0) {
        dispatchScript = script;
        newTab();
      }
      let output = tty;
      if (step === "dispatch" && script.includes('return installTTY & "|" & sessionMarker')) {
        output = `${tty}|${session}`;
      }
      if (step === "focus") {
        const guard = script.split("set selected tab")[0];
        const expected = guard.match(/if my installSession\(installTTY\) is not "([^"]+)" then return false/)?.[1];
        const found = !!session && (!expected || expected === session);
        if (result === 0 && found) focused.push(expected ?? "unchecked");
        output = String(found);
      }
      proc.emit("exit", result, null);
      done?.(result === 0 ? null : new Error("Automation denied"), output);
    });
    return proc;
  }
  const blank = () => openBlankTerminal("darwin", child);
  let handle!: InstallHandler;
  registerEngineInstall({ handle: (_name, fn) => { handle = fn; } }, {
    trusted: () => true,
    server: () => ({ port: 8 }),
    platform: "darwin",
    copy, blank,
    fetch: async (url) => ({ ok: resolveInstall, json: async () => spec(url.split("/").at(-2)!) }),
    open: createMacInstallLauncher(child),
  });
  return {
    calls, copied, copy, blank,
    install: vi.fn((id: string, installOnly?: boolean) => handle({}, id, installOnly)),
    allowDispatch: () => { code = 0; },
    openManual: async (command: string) => { copy(command); return blank(); },
    signIn: (id: string) => openEngineSignIn(id, {
      resolve: async () => ({ ...spec(id), command: spec(id).signInCommand! }),
      copy, blank, open: (signIn) => openSignInTerminal(signIn, "darwin", child),
    }),
    closeTab: () => { session = undefined; },
    newTab, focused,
    get session() { return session; },
    denyFocus: () => { focusCode = 1; },
    failResolution: () => { resolveInstall = false; },
    holdDispatch: (pause: () => Promise<void>) => { pauseDispatch = pause; },
    holdActivation: (pause: Promise<void>) => { pauseActivation = pause; },
    get dispatchScript() { return dispatchScript; },
  };
}

let host: HTMLDivElement;
let root: Root;
let fleet: InstanceInfo[];
const bots = providers.map(([id]) => ({ id, modelSelection: { instanceId: id } }));
const refreshInstances = vi.fn(async () => {});
// Setup runs in the real store; a screen rendered on its own gets this one.
vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return { ...actual, useStore: () => {
    try { return actual.useStore(); } catch { return { state: { instances: fleet, bots }, refreshInstances }; }
  } };
});

const fetcher = vi.fn(async (_url: string, _options?: RequestInit) => new Response(JSON.stringify({ instances: fleet })));
beforeEach(() => {
  fleet = rows();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("localStorage", window.localStorage);
  persistPreference("en");
  vi.useFakeTimers();
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  fetcher.mockClear();
  stubSetupFetch(fetcher);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(window, { ogb: undefined });
});

function useBridge(b: ReturnType<typeof bridge>) {
  Object.assign(window, { ogb: { platform: "darwin", openEngineInstall: b.install, openEngineSignIn: b.signIn, openInstallTerminal: b.openManual } });
}

async function onboard(b: ReturnType<typeof bridge>) {
  useBridge(b);
  await act(async () => root.render(createElement(I18nProvider, null, inStore(createElement(Onboarding, { onDone: vi.fn() })))));
  await act(async () => host.querySelector("button")!.click());
}
const row = () => host.querySelector<HTMLElement>('[data-engine-connect="claude"]')!;
const press = () => act(async () => row().querySelector("button")!.click());

async function settings(b: ReturnType<typeof bridge>) {
  useBridge(b);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(EnginesSettings))));
  await act(async () => host.querySelector("button")!.click());
}

const shell = process.platform === "win32"
  ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe")
  : process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";

function installerScript(dispatchScript: string): string {
  const dispatch = dispatchScript.match(/^do script (.+) in terminalTab$/m);
  return JSON.parse(dispatch![1]);
}

function failInstaller(dispatchScript: string) {
  const script = installerScript(dispatchScript);
  return execFileSync(shell, ["-c", `export PATH=/usr/bin:/bin\ncurl() { return 22; }\n${script}\necho still-open:$?`], { encoding: "utf8", windowsHide: true, timeout: 10000 });
}

describe("Mac first launch", () => {
  it.each(["opened", "copied", "running"])("keeps room paste help with the clipboard after Astra Update (%s)", async (status) => {
    const b = bridge(1, status === "opened" ? 0 : 1);
    useBridge(b);
    fleet.find((row) => row.instanceId === "codex")!.snapshot = { state: "available", version: "0.177.0", authenticated: true };
    await act(async () => root.render(createElement(I18nProvider, null,
      createElement(RoomToolChip, { message: {
        id: "grok", at: 1, role: "bot", kind: "activity", from: { botId: "grok", name: "Grok", color: "blue" },
        tool: { name: "error: cli missing", ok: false, setup: true },
      } }),
      createElement(RoomToolChip, { message: {
        id: "codex", at: 2, role: "bot", kind: "activity", from: { botId: "codex", name: "Codex", color: "blue" },
        tool: { name: CODEX_ASTRA_UPDATE, updateInstanceId: "codex" },
      } }),
    )));
    const grok = host.firstElementChild!;
    const update = host.lastElementChild!.querySelector("button")!;
    await act(async () => grok.querySelector("button")!.click());
    expect(b.copied).toEqual([spec("grok").command]);
    expect(grok.textContent).toContain("Command copied");
    if (status === "running") b.allowDispatch();
    await act(async () => update.click());
    expect(b.install).toHaveBeenLastCalledWith("codex", true);
    expect(update.disabled).toBe(true);
    if (status === "running") {
      expect(b.copied).toEqual([spec("grok").command]);
      expect(grok.textContent).toContain("Command copied");
      expect(update.title).toBe("");
      return;
    }
    expect(b.copied.at(-1)).toBe(spec("codex").command);
    expect(grok.textContent).not.toMatch(/Command copied|paste/i);
    expect(update.textContent).toBe(status === "opened" ? "Terminal opened" : "Command copied");
    expect(update.title).toContain(status === "opened" ? "Paste the command in Terminal" : "Open Terminal, paste");
    await act(async () => grok.querySelector("button")!.click());
    expect(b.copied.at(-1)).toBe(spec("grok").command);
    expect(update.title).toBe("");
    expect(update.textContent).toBe("Update");
    expect(update.disabled).toBe(false);
  });

  describe.each(["en", "ko"] as const)("Terminal tab ownership in %s", (locale) => {
    describe.each(["onboarding", "Settings"])("%s", (surface) => {
      it.each([
        ["Codex", ["dispatch", "dispatch", "dispatch"]],
        ["an unrelated tab", ["dispatch", "focus", "dispatch"]],
        ["live Claude", ["dispatch", "focus"]],
      ] as const)("routes a Claude retry with %s on the device", async (owner, calls) => {
        persistPreference(locale);
        const b = bridge(0);
        await (surface === "onboarding" ? onboard(b) : settings(b));
        const engine = (id: string) => host.querySelector<HTMLElement>(`[data-engine-connect="${id}"], [data-engine-row="${id}"]`)!;
        const click = (id: string) => act(async () => engine(id).querySelector("button")!.click());
        await click("claude");
        const original = b.session;
        if (owner !== "live Claude") {
          b.closeTab();
          if (owner === "Codex") await click("codex");
          else b.newTab();
        }
        await act(async () => vi.advanceTimersByTimeAsync(600001));
        await click("claude");
        expect(b.focused).toEqual(owner === "live Claude" ? [original] : []);
        expect(b.calls).toEqual(calls);
        expect(b.dispatchScript).toContain(spec("claude").command);
        expect(engine("claude").textContent).toContain(locale === "en" ? "Setting up Claude" : "Claude 설정 중");
        expect(b.copied).toEqual([]);
      });
    });
  });

  it.each(["onboarding", "Settings"])("retires the previous paste instructions before activation finishes in %s", async (surface) => {
    const b = bridge(1);
    await (surface === "onboarding" ? onboard(b) : settings(b));
    const engine = (id: string) => host.querySelector<HTMLElement>(`[data-engine-connect="${id}"], [data-engine-row="${id}"]`)!;
    await act(async () => engine("claude").querySelector("button")!.click());
    expect(engine("claude").textContent).toContain("Command copied");
    let release!: () => void;
    b.holdActivation(new Promise<void>((resolve) => { release = resolve; }));
    try {
      await act(async () => engine("codex").querySelector("button")!.click());
      expect(b.copied.at(-1)).toBe(spec("codex").command);
      expect(engine("claude").textContent).not.toMatch(/Command copied|paste and press Return/);
    } finally {
      await act(async () => release());
    }
    expect(engine("codex").querySelector("code")?.textContent).toBe(spec("codex").command);
  });

  it.each(["failed", "closed"])("allows manual retries when lookup fails after a %s install", async (state) => {
    const b = bridge(0, 1);
    await onboard(b);
    await press();
    if (state === "failed") expect(failInstaller(b.dispatchScript)).toContain("still-open:22");
    else b.closeTab();
    await act(async () => vi.advanceTimersByTimeAsync(600000));
    b.failResolution();
    await press();
    await press();
    expect(b.copied).toEqual([spec("claude").command, spec("claude").command]);
    expect(b.calls.slice(-2)).toEqual(["activate", "activate"]);
    expect(row().textContent).toContain("Open Terminal, paste and press Return.");
  });

  it("checks the live tab even without a descriptor and refuses an uncertain retry", async () => {
    const b = bridge(0);
    await b.install("claude");
    b.failResolution();
    expect(await b.install("claude")).toBe("running");
    b.denyFocus();
    await expect(b.install("claude")).rejects.toThrow("Could not find the install Terminal tab");
    expect(b.calls).toEqual(["dispatch", "focus", "focus"]);
    expect(b.copied).toEqual([]);
  });

  it.each(providers)("keeps the %s setup guide available in Settings when copying fails", async (id) => {
    const b = bridge(1);
    b.copy.mockImplementation(() => { throw new Error("Clipboard unavailable"); });
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Clipboard unavailable"));
    await settings(b);
    const engine = host.querySelector<HTMLElement>(`[data-engine-row="${id}"]`)!;
    for (let attempt = 0; attempt < 2; attempt++) {
      await act(async () => engine.querySelector("button")!.click());
      expect(engine.textContent).not.toContain("Command copied");
      expect(engine.querySelector("a")?.getAttribute("href")).toBe(fleet.find((row) => row.instanceId === id)!.install!.docsUrl);
      expect(engine.querySelector("code")?.textContent).toBe(spec(id).command);
    }
  });

  it("restores Copy in Show Commands when setup times out", async () => {
    const b = bridge(0);
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await onboard(b);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-engine-connect-panel] button[aria-controls]")!.click());
    const card = host.querySelector<HTMLElement>("[data-engine-connect-commands] [data-sign-in-card]")!;
    const copy = card.querySelector<HTMLButtonElement>('[aria-label="Copy Command"]')!;
    await act(async () => card.querySelector("button")!.click());
    expect(copy.disabled).toBe(true);
    expect(failInstaller(b.dispatchScript)).toContain("still-open:22");
    await act(async () => vi.advanceTimersByTimeAsync(1200000));
    expect(card.textContent).toContain("Try Again");
    expect(copy.disabled).toBe(false);
    await act(async () => copy.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(spec("claude").command);
    expect(card.textContent).toContain("Command copied");
  });

  it("offers the manual command after a failed install lookup", async () => {
    const b = bridge(0, 1);
    b.failResolution();
    await onboard(b);
    await press();
    expect(row().textContent).toContain("Open Terminal, paste and press Return.");
    expect(row().querySelector("code")?.textContent).toBe(spec("claude").command);
    expect(b.copied).toEqual([spec("claude").command]);
    expect(b.calls).toEqual(["activate"]);
  });

  it.each(["onboarding", "Settings"] as const)("keeps only the latest copied command in %s", async (surface) => {
    const b = bridge(1);
    const attribute = surface === "onboarding" ? "data-engine-connect" : "data-engine-row";
    const engine = (id: string) => host.querySelector<HTMLElement>(`[${attribute}="${id}"]`)!;
    if (surface === "onboarding") await onboard(b);
    else await settings(b);
    await act(async () => engine("claude").querySelector("button")!.click());
    expect(engine("claude").querySelector("code")?.textContent).toBe(spec("claude").command);
    await act(async () => engine("codex").querySelector("button")!.click());
    expect(engine("codex").querySelector("code")?.textContent).toBe(spec("codex").command);
    expect(engine("claude").textContent).not.toContain("Command copied");
    expect(engine("claude").querySelector("code")).toBeNull();
    expect(b.copied).toEqual([spec("claude").command, spec("codex").command]);
  });

  it.each(["onboarding", "Settings"] as const)("keeps one Terminal heads-up in %s after the first install starts", async (surface) => {
    const b = bridge(0);
    const notices = () => host.textContent?.match(/A black Terminal window/g) ?? [];
    if (surface === "onboarding") await onboard(b);
    else await settings(b);
    expect(notices()).toHaveLength(1);
    const claude = host.querySelector<HTMLElement>('[data-engine-connect="claude"], [data-engine-row="claude"]')!;
    await act(async () => claude.querySelector("button")!.click());
    expect(claude.textContent).toContain("Setting up Claude");
    expect(notices()).toHaveLength(1);
  });
  it("keeps paste help visible after a nonzero dispatch, including past the setup deadline", async () => {
    const b = bridge(1);
    await onboard(b);
    await press();
    expect(row().textContent).toContain("Open Terminal, paste and press Return.");
    await act(async () => vi.advanceTimersByTimeAsync(600000));
    expect(row().textContent).toContain("Open Terminal, paste and press Return.");
    expect(b.copied).toEqual([spec("claude").command]);
  });

  it.each(providers)("copies the %s command after a nonzero dispatch", async (id) => {
    const b = bridge(1);
    expect(await b.install(id)).toBe("copied");
    expect(b.copied).toEqual([spec(id).command]);
    expect(b.calls).toEqual(["dispatch", "activate"]);
  });

  it("a real child process that starts but exits 1 cannot confirm dispatch", async () => {
    const opened = await openInstallTerminal(spec("claude"), "darwin", (file) => {
      expect(file).toBe("osascript");
      return execFile(process.execPath, ["-e", "process.exit(1)"], { windowsHide: true });
    });
    expect(opened).toBe(false);
  });

  it("a failed activation cannot claim a blank Terminal opened", async () => {
    expect(await bridge(1).blank()).toBe(false);
  });

  it("Terminal-only sign-in cannot report running on a failed dispatch", async () => {
    expect(await bridge(1).signIn("codex")).toBe("copied");
  });

  it("successful dispatch runs, and successful blank activation offers paste help", async () => {
    const dispatched = bridge(0);
    expect(await dispatched.install("claude")).toBe("running");
    expect(dispatched.copied).toEqual([]);
    const blank = bridge("missing", 0);
    expect(await blank.install("claude")).toBe("opened");
    expect(blank.copied).toEqual([spec("claude").command]);
  });

  it("uses in-app sign-in for an installed engine", async () => {
    fleet[0].snapshot = { state: "available", authenticated: false, authChecked: true };
    const b = bridge(0);
    await onboard(b);
    await press();
    expect(fetcher.mock.calls.some(([url, opts]) => url === "/api/instances/claude/sign-in" && opts?.method === "POST")).toBe(true);
    expect(b.calls).toEqual([]);
  });

  it("skips Connect for an authenticated engine", async () => {
    fleet[0].snapshot = { state: "available", authenticated: true, authChecked: true };
    const b = bridge(0);
    await onboard(b);
    expect(host.textContent).toContain("Open Wink");
    expect(row()).toBeNull();
    expect(b.calls).toEqual([]);
  });

  it.each([
    ["en", "Command copied", "Open Terminal, paste and press Return."],
    ["ko", "명령을 복사했어요", "터미널을 열고 붙여넣은 다음 Return 키를 누르세요."],
  ] as const)("shows the selected copied command in %s when both launch attempts fail", async (locale, copied, paste) => {
    persistPreference(locale);
    const b = bridge("missing");
    await onboard(b);
    await press();
    expect(row().textContent).toContain(copied);
    expect(row().textContent).toContain(paste);
    expect(row().querySelector("[data-sign-in-card] code")?.textContent).toBe(spec("claude").command);
  });

  it("keeps a clipboard failure separate", async () => {
    const b = bridge(1);
    b.copy.mockImplementation(() => { throw new Error("Clipboard unavailable"); });
    await onboard(b);
    await press();
    expect(row().textContent).toContain("Installing didn't finish.");
    expect(row().textContent).not.toContain("Command copied");
    expect(row().querySelector("code")).toBeNull();
    expect(b.calls).toEqual(["dispatch"]);
  });

  it("shares concurrent clicks while dispatch is pending", async () => {
    const b = bridge(0);
    const results = await Promise.all([b.install("claude"), b.install("claude")]);
    expect(results).toEqual(["running", "running"]);
    expect(b.calls).toEqual(["dispatch"]);
  });

  it("Open Again focuses the same tab before and after ten seconds, then reopens a closed tab", async () => {
    const b = bridge(0);
    await onboard(b);
    await press();
    expect(row().querySelector("button")!.textContent).toContain("Open Again");
    await act(async () => vi.advanceTimersByTimeAsync(9999));
    await press();
    expect(b.calls).toEqual(["dispatch", "focus"]);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await press();
    expect(b.calls).toEqual(["dispatch", "focus", "focus"]);
    b.closeTab();
    await press();
    expect(b.calls).toEqual(["dispatch", "focus", "focus", "focus", "dispatch"]);
  });

  it("dispatches once more after Ctrl+C returns a live install to the prompt", async () => {
    vi.useRealTimers();
    const b = bridge(0);
    await b.install("claude");
    const pty = spawnPty(shell, process.platform === "darwin" ? ["-f", "-i"] : ["--noprofile", "--norc", "-i"], {
      cols: 160, env: { ...process.env, TERM: "dumb", HISTFILE: "/dev/null", PS1: "ready> " },
    });
    let output = "";
    let exited = false;
    pty.onExit(() => { exited = true; });
    pty.onData((data) => { output += data; });
    const waitFor = (text: string) => vi.waitFor(() => expect(output).toContain(text), { timeout: 5000 });
    try {
      await waitFor("ready>");
      pty.write("export PATH=/usr/bin:/bin; curl() { echo waiting-$$ >&2; read -r line; return 22; }; claude() { return 22; }\r");
      pty.write(installerScript(b.dispatchScript).replaceAll("\n", "\r") + "\r");
      await vi.waitFor(() => expect(output).toMatch(/waiting-\d+/), { timeout: 5000 });
      output = "";
      pty.write("\x03");
      await waitFor("ready>");
      pty.write("echo interrupted-$?\r");
      await waitFor("interrupted-130");
      await b.install("claude");
      await b.install("claude");
      expect(b.calls).toEqual(["dispatch", "dispatch", "focus"]);
    } finally {
      pty.write("exit\r");
      await vi.waitFor(() => expect(exited).toBe(true), { timeout: 3000 }).catch(() => pty.kill());
    }
  });

  it("Try Again starts a fresh install after the shell fails and leaves its tab open", async () => {
    const b = bridge(0);
    await onboard(b);
    await press();
    expect(failInstaller(b.dispatchScript)).toContain("still-open:22");
    await act(async () => vi.advanceTimersByTimeAsync(600000));
    expect(row().querySelector("button")!.textContent).toContain("Try Again");
    await press();
    expect(b.calls.filter((step) => step === "dispatch")).toHaveLength(2);
    expect(b.copied).toEqual([]);
  });

  it("does not rerun or copy after a failed focus lookup", async () => {
    const b = bridge(0);
    expect(await b.install("claude")).toBe("running");
    b.denyFocus();
    await expect(b.install("claude")).rejects.toThrow("Could not find the install Terminal tab");
    expect(b.calls).toEqual(["dispatch", "focus"]);
    expect(b.copied).toEqual([]);
  });

  it("keeps activation and resizing errors after dispatch cosmetic", async () => {
    const b = bridge(0);
    expect(await b.install("claude")).toBe("running");
    expect(b.dispatchScript).toMatch(/do script [^\n]+ in terminalTab\ntry\nactivate\nend try\ntry\nset number of columns[^\n]+\nset number of rows[^\n]+\nend try\nreturn installTTY/);
    expect(b.calls).toEqual(["dispatch"]);
    expect(b.copied).toEqual([]);
  });

  it.each([
    ["en", "black Terminal window", "Follow any prompts", "usually takes a minute or two"],
    ["ko", "검은색 터미널 창", "안내가 나오면", "보통 1~2분"],
  ] as const)("explains Terminal before setup and shows progress in %s", async (locale, terminal, allow, timing) => {
    persistPreference(locale);
    const b = bridge(0);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    b.holdDispatch(() => pending);
    await onboard(b);
    expect(row().textContent).toContain(terminal);
    expect(row().textContent).toContain(allow);
    expect(row().querySelector("[data-sign-in-card]")).not.toBeNull();
    expect(b.calls).toEqual([]);
    await press();
    expect(row().textContent).toContain(timing);
    expect(row().querySelector("button")!.getAttribute("aria-disabled")).toBe("true");
    expect(row().querySelector("[data-sign-in-card]")).not.toBeNull();
    await act(async () => release());
    expect(row().textContent).toContain(timing);
  });

  it("shows the same selected command and paste help in Settings Connections", async () => {
    const b = bridge(1);
    useBridge(b);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { instance: fleet[0], showInstallGuide: true }))));
    expect(host.querySelector("[data-sign-in-card]")?.textContent).toContain("A black Terminal window");
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("Command copied");
    expect(host.textContent).toContain("Open Terminal, paste and press Return.");
    expect(host.querySelector("[data-sign-in-card] code")?.textContent).toBe(spec("claude").command);
  });

  it("shows setup progress and focuses the installer on a second Settings click", async () => {
    const b = bridge(0);
    useBridge(b);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(EngineRow, { instance: fleet[0] }))));
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector("[data-sign-in-card]")?.textContent).toContain("Setting up Claude");
    await act(async () => host.querySelector("button")!.click());
    expect(b.calls).toEqual(["dispatch", "focus"]);
  });
});
