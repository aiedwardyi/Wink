import "./ProfileFields.test-dom.ts";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { EngineRow } from "./EnginesSettings";
import { Onboarding } from "./Onboarding";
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
  snapshot: { state: "unavailable" }, models: { default: "", options: [] },
}));

function spec(id: string) {
  const row = rows().find((row) => row.instanceId === id)!;
  return { driverKind: row.driverKind, command: row.install!.command!.darwin!, signInCommand: row.install!.signInCommand, login: !!row.install!.login };
}

function bridge(code: number | "missing", blankCode = code) {
  const calls: string[] = [];
  const copied: string[] = [];
  const copy = vi.fn((text: string) => { copied.push(text); });
  let exists = false;
  let focusCode = 0;
  let dispatchScript = "";
  let pauseDispatch: (() => Promise<void>) | undefined;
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
      if (step === "dispatch" && result === 0) {
        dispatchScript = script;
        exists = true;
      }
      proc.emit("exit", result, null);
      done?.(result === 0 ? null : new Error("Automation denied"), step === "focus" ? String(exists) : "/dev/ttys001");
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
    fetch: async (url) => ({ ok: true, json: async () => spec(url.split("/").at(-2)!) }),
    open: createMacInstallLauncher(child),
  });
  return {
    calls, copied, copy, blank,
    install: (id: string) => handle({}, id),
    signIn: (id: string) => openEngineSignIn(id, {
      resolve: async () => ({ ...spec(id), command: spec(id).signInCommand! }),
      copy, blank, open: (signIn) => openSignInTerminal(signIn, "darwin", child),
    }),
    closeTab: () => { exists = false; },
    denyFocus: () => { focusCode = 1; },
    holdDispatch: (pause: () => Promise<void>) => { pauseDispatch = pause; },
    get dispatchScript() { return dispatchScript; },
  };
}

let host: HTMLDivElement;
let root: Root;
let fleet: InstanceInfo[];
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
  vi.stubGlobal("fetch", fetcher);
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
  Object.assign(window, { ogb: { platform: "darwin", openEngineInstall: b.install, openEngineSignIn: b.signIn } });
}

async function onboard(b: ReturnType<typeof bridge>) {
  useBridge(b);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(Onboarding, { onDone: vi.fn() }))));
  await act(async () => host.querySelector("button")!.click());
}
const row = () => host.querySelector<HTMLElement>('[data-engine-connect="claude"]')!;
const press = () => act(async () => row().querySelector("button")!.click());

describe("Mac first launch", () => {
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
    expect(row().textContent).toContain("Install failed.");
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
    ["en", "black Terminal window", "Allow", "usually takes a minute or two"],
    ["ko", "검은색 터미널 창", "허용", "보통 1~2분"],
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
    expect(row().querySelector("button")!.disabled).toBe(true);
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
