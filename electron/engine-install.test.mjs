import { spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BUILT_IN_DRIVERS } from "../server/drivers/builtIn.ts";
import { createFixtureHome } from "../server/testing/test-home.ts";
import { trustedTerminalSender } from "./terminal-host.mjs";
import * as terminal from "./terminal-launch.mjs";

const install = await import("./engine-install.mjs").catch(() => ({}));
const descriptor = { driverKind: "codex", command: "npm install -g official", needsNode: true, signInCommand: "official login" };
const encodedCommand = Buffer.from(`$ErrorActionPreference='Stop'\n$env:CODEX_NON_INTERACTIVE='1'; ${descriptor.command}`, "utf16le").toString("base64");
const encodedSignIn = (script) => Buffer.from(script, "utf16le").toString("base64");

function setup(trusted = true, opened = true, platform = "win32") {
  let handler;
  const contents = { isDestroyed: () => false, getURL: () => "http://localhost:5199/", mainFrame: { url: "http://localhost:5199/" } };
  const event = { sender: trusted ? contents : {}, senderFrame: contents.mainFrame };
  const fetch = vi.fn(async () => ({ ok: true, json: async () => descriptor }));
  const copy = vi.fn();
  const open = vi.fn(async () => opened);
  const blank = vi.fn(async () => true);
  const server = vi.fn(() => ({ port: 8799, token: "test-token" }));
  install.registerEngineInstall({ handle: (channel, fn) => { expect(channel).toBe("engine:install"); handler = fn; } }, {
    trusted: (caller) => trustedTerminalSender(caller, contents, "http://localhost:5199"),
    server, fetch, copy, open, blank, platform,
  });
  return { call: (id, ...rest) => handler(event, id, ...rest), server, fetch, copy, open, blank };
}

describe("engine install IPC", () => {
  it("recognizes a full drive by the system code even with a translated message", async () => {
    const d = setup(true, true, "darwin");
    d.open.mockRejectedValueOnce(Object.assign(new Error("디스크가 가득 찼습니다"), { code: "ENOSPC" }));
    await expect(d.call("codex")).rejects.toThrow(/^ENOSPC$/);
    d.open.mockRejectedValueOnce(new Error("Cannot open ENOSPC.txt"));
    await expect(d.call("codex")).rejects.toThrow("Cannot open ENOSPC.txt");
  });

  it("guards an instance during resolution, launch, and the 10-second repeat window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const d = setup();
    let resolveFetch;
    let resolveOpen;
    d.fetch.mockImplementationOnce(() => new Promise((resolve) => { resolveFetch = resolve; }));
    d.open.mockImplementationOnce(() => new Promise((resolve) => { resolveOpen = resolve; }));
    try {
      const first = d.call("codex");
      const settled = vi.fn();
      const repeat = d.call("codex", true).then(settled);
      await vi.waitFor(() => expect(d.fetch).toHaveBeenCalledTimes(1));
      expect(settled).not.toHaveBeenCalled();
      resolveFetch({ ok: true, json: async () => descriptor });
      await vi.waitFor(() => expect(d.open).toHaveBeenCalledTimes(1));
      vi.setSystemTime(Date.now() + 20000);
      const duringLaunch = d.call("codex");
      expect(settled).not.toHaveBeenCalled();
      expect(d.open).toHaveBeenCalledTimes(1);
      resolveOpen(true);
      expect(await first).toBe("running");
      await repeat;
      expect(settled).toHaveBeenCalledExactlyOnceWith("running");
      expect(await duringLaunch).toBe("running");
      vi.setSystemTime(Date.now() + 9999);
      expect(await d.call("codex")).toBe("running");
      expect(d.open).toHaveBeenCalledTimes(1);
      expect(await d.call("claude")).toBe("running");
      expect(d.open).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 1);
      expect(await d.call("codex")).toBe("running");
      expect(d.open).toHaveBeenCalledTimes(3);
      expect(d.copy).not.toHaveBeenCalled();
      expect(d.blank).not.toHaveBeenCalled();
    } finally {
      resolveFetch?.({ ok: true, json: async () => descriptor });
      resolveOpen?.(true);
      vi.useRealTimers();
    }
  });

  it.each(["opened", "copied", "rejection"])("shares pending %s with overlapping callers", async (result) => {
    const d = setup(true, false);
    const failure = new Error("offline");
    let resolveFetch;
    let rejectFetch;
    d.fetch.mockImplementationOnce(() => new Promise((resolve, reject) => { resolveFetch = resolve; rejectFetch = reject; }));
    d.blank.mockResolvedValue(result === "opened");
    const results = Promise.allSettled([d.call("codex"), d.call("codex", true)]);
    await vi.waitFor(() => expect(d.fetch).toHaveBeenCalledTimes(1));
    if (result === "rejection") rejectFetch(failure);
    else resolveFetch({ ok: true, json: async () => descriptor });
    const expected = result === "rejection" ? { status: "rejected", reason: failure } : { status: "fulfilled", value: result };
    expect(await results).toEqual([expected, expected]);
    expect(d.fetch).toHaveBeenCalledOnce();
    expect(d.open).toHaveBeenCalledTimes(result === "rejection" ? 0 : 1);
  });

  it("shares a synchronous server failure and allows the next tap to retry", async () => {
    const d = setup();
    const failure = new Error("server unavailable");
    d.server.mockImplementationOnce(() => { throw failure; });
    const results = await Promise.allSettled([d.call("codex"), d.call("codex")]);
    expect(results).toEqual([{ status: "rejected", reason: failure }, { status: "rejected", reason: failure }]);
    expect(d.fetch).not.toHaveBeenCalled();
    expect(await d.call("codex")).toBe("running");
    expect(d.server).toHaveBeenCalledTimes(2);
    expect(d.open).toHaveBeenCalledOnce();
  });

  it("allows retry after a failed resolution or clipboard fallback", async () => {
    const d = setup();
    d.fetch.mockRejectedValueOnce(new Error("offline"));
    await expect(d.call("codex")).rejects.toThrow("offline");
    d.open.mockResolvedValueOnce(false);
    expect(await d.call("codex")).toBe("opened");
    expect(await d.call("codex")).toBe("running");
    expect(d.open).toHaveBeenCalledTimes(2);
  });

  it("opens a window when an install still runs but its window can't be found", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const d = setup();
      expect(await d.call("claudeAgent")).toBe("running");
      vi.setSystemTime(Date.now() + 10000);
      expect(await d.call("claudeAgent")).toBe("running");
      expect(d.open).toHaveBeenCalledTimes(2);
      const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
      const at = main.indexOf("registerEngineInstall(ipcMain, {");
      expect(main.slice(at, main.indexOf("\n});", at))).not.toMatch(/focus|marker/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves only the id and ignores renderer command arguments", async () => {
    const d = setup();
    expect(await d.call("codex", "renderer payload")).toBe("running");
    expect(d.fetch).toHaveBeenCalledWith("http://127.0.0.1:8799/api/instances/codex/install", expect.objectContaining({ redirect: "error", headers: { Authorization: "Bearer test-token" } }));
    expect(d.open).toHaveBeenCalledExactlyOnceWith(descriptor);
    expect(JSON.stringify(d.open.mock.calls)).not.toContain("renderer payload");
    expect(d.copy).not.toHaveBeenCalled();
  });

  it.each([[true, false], [undefined, true]])("install-only %s keeps sign-in %s", async (installOnly, signIn) => {
    const d = setup();
    expect(await d.call("codex", installOnly)).toBe("running");
    const script = terminal.buildInstallScript(d.open.mock.calls[0][0], "win32");
    expect(script.includes(encodedSignIn(descriptor.signInCommand))).toBe(signIn);
    expect(script).toContain(encodedCommand);
  });

  it.each([["win32", false], ["darwin", true]])("Windows install script for an engine with a login flow contains no auth login (%s signs in %s)", async (platform, signIn) => {
    const d = setup(true, true, platform);
    const claude = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "claudeAgent").install;
    d.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ driverKind: "claudeAgent", command: claude.command.win32, signInCommand: claude.signInCommand, login: true }) });
    expect(await d.call("claudeAgent")).toBe("running");
    const children = terminal.buildInstallScript(d.open.mock.calls[0][0], "win32").split("\n").filter((line) => line.includes("-EncodedCommand"))
      .map((line) => Buffer.from(line.split(" ").pop(), "base64").toString("utf16le"));
    expect(children.some((child) => child.includes("auth login"))).toBe(signIn);
    expect(children.some((child) => child.includes(claude.command.win32))).toBe(true);
  });

  it("refuses an untrusted sender before resolving commands", async () => {
    const d = setup(false);
    await expect(d.call("codex")).rejects.toThrow("Untrusted");
    expect(d.fetch).not.toHaveBeenCalled();
    expect(d.open).not.toHaveBeenCalled();
  });

  it.each(["codex;whoami", "codex login", "", null, { instanceId: "codex", command: "whoami" }])("refuses bad instance id %j", async (id) => {
    const d = setup();
    await expect(d.call(id)).rejects.toThrow("Invalid engine id");
    expect(d.fetch).not.toHaveBeenCalled();
    expect(d.open).not.toHaveBeenCalled();
  });

  it.each([true, false])("copies the server command on launch failure (blank %s)", async (opened) => {
    const d = setup(true, false);
    d.blank.mockResolvedValue(opened);
    expect(await d.call("codex")).toBe(opened ? "opened" : "copied");
    expect(d.copy).toHaveBeenCalledExactlyOnceWith(descriptor.command);
    expect(d.blank).toHaveBeenCalledOnce();
  });

  it("logs and falls back when launching throws", async () => {
    const d = setup();
    const failure = new Error("launcher failed");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    d.open.mockRejectedValue(failure);
    try {
      expect(await d.call("codex")).toBe("opened");
      expect(log).toHaveBeenCalledWith(expect.stringContaining("[engine-install]"), failure);
      expect(d.copy).toHaveBeenCalledExactlyOnceWith(descriptor.command);
    } finally {
      log.mockRestore();
    }
  });

  it("does not launch a missing server descriptor", async () => {
    const d = setup();
    d.fetch.mockResolvedValue({ ok: false });
    await expect(d.call("missing")).rejects.toThrow();
    expect(d.open).not.toHaveBeenCalled();
    expect(d.blank).not.toHaveBeenCalled();
  });

  it("keeps a launched installer running when Windows denies directory watching", async () => {
    const d = setup();
    const window = installWindow();
    const onDone = vi.fn();
    const watch = vi.spyOn(fs, "watch").mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    syncBuiltinESMExports();
    d.open.mockImplementation((spec) => terminal.openInstallTerminal(spec, "win32", window.run, { tempDir, onDone }));
    try {
      expect(await d.call("codex")).toBe("running");
      expect(watch).toHaveBeenCalledOnce();
      expect(d.copy).not.toHaveBeenCalled();
      expect(d.blank).not.toHaveBeenCalled();
      expect(onDone).not.toHaveBeenCalled();
      await window.close();
      expect(onDone).toHaveBeenCalledOnce();
    } finally {
      watch.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("routes a trusted preload install through the default launcher and delivers the window close once", async () => {
    const window = installWindow();
    const open = terminal.openInstallTerminal;
    const launch = vi.spyOn(terminal, "openInstallTerminal").mockImplementation((spec, platform, _run, deps) =>
      open(spec, platform, window.run, { ...deps, tempDir }));
    const renderer = new EventEmitter();
    const url = "http://localhost:5199";
    const contents = { isDestroyed: () => false, getURL: () => url, mainFrame: { url }, send: (channel) => renderer.emit(channel) };
    const event = { sender: contents, senderFrame: contents.mainFrame };
    const handlers = new Map();
    renderer.invoke = vi.fn((channel, ...args) => handlers.get(channel)(event, ...args));
    let api;
    const contextBridge = { exposeInMainWorld: (_name, value) => { api = value; } };
    runInNewContext(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), {
      require: () => ({ contextBridge, ipcRenderer: renderer }), process: { platform: "win32" },
    });
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    const start = main.indexOf("registerEngineInstall(ipcMain,");
    runInNewContext(main.slice(start, main.indexOf("\n});", start) + 4), {
      ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
      registerEngineInstall: (ipc, options) => install.registerEngineInstall(ipc, {
        ...options, platform: "win32", server: () => ({ port: 1 }), blank: vi.fn(),
        fetch: async () => ({ ok: true, json: async () => descriptor }),
      }),
      trustedTerminalSender, rendererOrigin: () => url, mainWindow: { webContents: contents }, liveMainWindow: (win) => win, uiLocale: () => "en",
    });
    try {
      await expect(handlers.get("engine:install")({}, "codex")).rejects.toThrow("Untrusted");
      const done = vi.fn();
      const stop = api.onEngineInstallDone(done);
      expect(renderer.listenerCount("engine:install-done")).toBe(1);
      expect(await api.openEngineInstall("codex", true)).toBe("running");
      expect(renderer.invoke).toHaveBeenCalledExactlyOnceWith("engine:install", "codex", true);
      expect(done).not.toHaveBeenCalled();
      await window.close();
      expect(done).toHaveBeenCalledOnce();
      stop();
      expect(renderer.listenerCount("engine:install-done")).toBe(0);
    } finally {
      launch.mockRestore();
    }
  });
});

function installWindow() {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
  return {
    run(file) {
      queueMicrotask(() => {
        child.emit("spawn");
        if (file === "cmd.exe") child.emit("exit", 0, null);
        else child.stdout.emit("data", Buffer.from("1"));
      });
      return child;
    },
    close() { child.emit("exit", 0, null); child.emit("close", 0, null); },
  };
}

// The launcher faked only at spawn: cmd.exe exits with `code` the way `start` does.
function cmdStart(code = 0) {
  return vi.fn(() => {
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => { child.emit("spawn"); child.emit("exit", code, null); });
    return child;
  });
}
const tempDir = mkdtempSync(join(tmpdir(), "wink-install-test-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));
// How Node quotes each argument onto the Windows command line cmd.exe reads.
const commandLine = (file, args) => [file, ...args].map((arg) => !arg ? '""' : /[\s"]/.test(arg) ? `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"` : arg).join(" ");

describe("install window launch line", () => {
  const where = (hasGit) => ({ pathEnv: "C:\\Program Files\\Git\\cmd", pathExt: ".EXE", existsSync: (file) => hasGit && file.toLowerCase().endsWith("git.exe"), tempDir });
  const cases = BUILT_IN_DRIVERS.filter((driver) => driver.install?.command?.win32).flatMap((driver) => ["en", "ko"].flatMap((locale) => [false, true].map((hasGit) =>
    [driver.driverKind, locale, hasGit ? "present" : "missing", { driverKind: driver.driverKind, command: driver.install.command.win32, needsNode: Boolean(driver.install.needsNode), signInCommand: driver.install.signInCommand, locale }, hasGit])));

  it("covers every Windows engine", () => {
    expect([...new Set(cases.map(([kind]) => kind))].sort()).toEqual(["antigravityAgent", "claudeAgent", "codex", "grokAgent", "museAgent"]);
  });

  it.each(cases)("%s (%s, Git %s) fits the 8191 characters cmd.exe accepts", async (_kind, _locale, _git, install, hasGit) => {
    const run = cmdStart();
    expect(await terminal.openInstallTerminal(install, "win32", run, where(hasGit))).toBe(true);
    const [file, args] = run.mock.calls[0];
    expect(commandLine(file, args).length).toBeLessThanOrEqual(8191);
  });

  it.each([false, true])("hands PowerShell the whole script in a file, not on the line (Git present %s)", async (hasGit) => {
    const run = cmdStart();
    const claude = cases.find(([kind]) => kind === "claudeAgent")[3];
    expect(await terminal.openInstallTerminal(claude, "win32", run, where(hasGit))).toBe(true);
    const [, args] = run.mock.calls[0];
    expect(args.slice(0, -1)).toEqual(["/c", "start", "", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-File"]);
    expect(args.at(-1)).toMatch(/\.ps1$/);
    expect(readFileSync(args.at(-1), "utf8")).toBe(`\ufeffRemove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue\n${terminal.buildInstallScript({ ...claude, needsGit: !hasGit }, "win32")}`);
  });

  it("answers false and leaves no file when cmd.exe refuses the start", async () => {
    const run = cmdStart(1);
    const dir = mkdtempSync(join(tempDir, "refused-"));
    expect(await terminal.openInstallTerminal(descriptor, "win32", run, { ...where(false), tempDir: dir })).toBe(false);
    expect(run).toHaveBeenCalledOnce();
    expect(existsSync(run.mock.calls[0][1].at(-1))).toBe(false);
  });

  it("does not say running when the window never opened", async () => {
    const d = setup();
    d.open.mockImplementation((install) => terminal.openInstallTerminal(install, "win32", cmdStart(1), where(false)));
    expect(await d.call("codex")).toBe("opened");
    expect(d.copy).toHaveBeenCalledExactlyOnceWith(descriptor.command);
    expect(d.blank).toHaveBeenCalledOnce();
  });
});

describe("install terminal script", () => {
  if (process.platform === "win32") it.each([
    ["antigravityAgent", "en", "Write-Error 'Check your network or DNS'", 650, "Your drive is full. Free up some space, then try again."],
    ["museAgent", "ko", "Write-Host 'Check your network or DNS' -ForegroundColor Red; exit 1", 650, "저장 공간이 가득 찼어요. 공간을 비운 뒤 다시 시도해 주세요."],
    ["codex", "en", "throw 'ENOSPC: write'", 4096, "Your drive is full. Free up some space, then try again."],
  ])("replaces the %s install wall on a full drive", (driverKind, locale, command, free, line) => {
    const home = createFixtureHome("install-full");
    const run = (install, space) => {
      const script = terminal.buildInstallScript({ driverKind, command: install, locale }, "win32");
      const harness = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Get-PSDrive { [pscustomobject]@{ Free = ${space}MB } }
& {
${script}
}
Write-Output 'still-open'`;
      return spawnSync("powershell.exe", ["-NoProfile", "-OutputFormat", "Text", "-EncodedCommand", encodedSignIn(harness)], {
        encoding: "utf8", windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, TEMP: home },
      });
    };
    const result = run(command, free);
    expect(result.stdout, result.stderr).toContain(line);
    expect(result.stdout).toContain("still-open");
    expect(result.stdout + result.stderr).not.toMatch(/network|DNS|ENOSPC|didn't finish|설치가 끝나지/);
    const other = run("throw 'Permission denied'", 650);
    expect(other.stdout + other.stderr).toContain("Permission denied");
    expect(other.stdout).not.toContain(line);
    if (free === 650) {
      const network = run(command, 4096);
      expect(network.stdout + network.stderr).toContain("Check your network or DNS");
      expect(network.stdout).not.toContain(line);
    }
  });

  it("checks npm and bootstraps Node before installing", () => {
    const script = terminal.buildInstallScript(descriptor, "win32");
    expect(script).toContain("Get-Command npm -ErrorAction SilentlyContinue");
    expect(script).toContain("winget install -e --id OpenJS.NodeJS.LTS --source winget --accept-source-agreements --accept-package-agreements");
    expect(script.indexOf("winget install")).toBeLessThan(script.indexOf(encodedCommand));
  });

  it("pins the Node install to the winget source and says what to do when a step fails", () => {
    const lines = terminal.buildInstallScript(descriptor, "win32").split("\n");
    const winget = lines.findIndex((line) => line.includes("winget install"));
    expect(lines[winget]).toContain("try { winget install -e --id OpenJS.NodeJS.LTS --source winget --accept-source-agreements --accept-package-agreements;");
    expect(lines[winget + 1]).toMatch(/^if \(-not \$node\) \{ Write-Host ".*https:\/\/nodejs\.org.*"; return \}$/);
    const failures = lines.filter((line) => line.endsWith("; return }"));
    expect(failures).toHaveLength(3);
    for (const line of failures) expect(line).toMatch(/Write-Host "[^"]+"; return \}$/);
  });

  it("installs Codex on Windows with no Node: the official standalone installer, without its prompts", () => {
    const codex = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "codex");
    expect(codex.install.command.win32).toBe("irm https://chatgpt.com/codex/install.ps1 | iex");
    expect(codex.install.needsNode).toBeFalsy();
    const script = terminal.buildInstallScript({ ...codex.install, command: codex.install.command.win32, driverKind: "codex" }, "win32");
    expect(script).not.toMatch(/winget|nodejs|Get-Command npm/);
    expect(script).toContain(encodedSignIn("$ErrorActionPreference='Stop'\n$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex"));
  });

  it("keeps a Claude install free of the Node step", () => {
    const signIn = "claude auth login";
    const lines = terminal.buildInstallScript({ driverKind: "claudeAgent", command: "irm https://claude.ai/install.ps1 | iex", needsNode: false, signInCommand: signIn }, "win32").split("\n");
    expect(lines.join("\n")).not.toMatch(/winget|nodejs/i);
    expect(lines[0]).toBe("$ErrorActionPreference='Stop'");
    expect(lines[1]).toMatch(/^Write-Host 'Installing /);
    expect(lines[4]).toBe(`powershell.exe -NoProfile -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand ${encodedSignIn("$ErrorActionPreference='Stop'\n$env:Path=(Join-Path $HOME '.local/bin')+';'+$env:Path; irm https://claude.ai/install.ps1 | iex")}`);
    expect(lines[5]).toBe("} *>&1 | ForEach-Object {");
    expect(lines[8]).toBe("if ($LASTEXITCODE -ne 0) {");
    expect(lines).toContain(`if ($LASTEXITCODE -ne 0) { Write-Host "Installing didn't finish. You can try again in Wink. The text above shows what happened."; return }`);
    expect(lines.at(-3)).toBe(`powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodedSignIn(`$env:Path=(Join-Path $HOME '.local/bin')+';'+$env:Path; ${signIn}`)}`);
  });

  it("refreshes registry PATH before the npm check", () => {
    const script = terminal.buildInstallScript(descriptor, "win32");
    expect(script.indexOf("[Environment]::GetEnvironmentVariable('Path', 'Machine')")).toBeLessThan(script.indexOf("Get-Command npm"));
  });

  it("never bootstraps Node for an irm installer", () => {
    const script = terminal.buildInstallScript({ ...descriptor, command: "irm https://npm.example.com/install.ps1 | iex" }, "win32");
    expect(script).not.toContain("winget");
    expect(script).toContain("$ErrorActionPreference='Stop'");
  });

  it("refreshes registry PATH after the install and before sign-in", () => {
    const script = terminal.buildInstallScript(descriptor, "win32");
    const refresh = script.lastIndexOf("[Environment]::GetEnvironmentVariable('Path', 'Machine')");
    expect(refresh).toBeGreaterThan(script.indexOf(encodedCommand));
    expect(refresh).toBeLessThan(script.indexOf(encodedSignIn(descriptor.signInCommand)));
    expect(script).toContain("[Environment]::GetEnvironmentVariable('Path', 'User')");
  });

  it.each(["win32", "darwin"])("skips placeholder sign-in on %s", (platform) => {
    const script = terminal.buildInstallScript({ ...descriptor, signInCommand: "official login YOUR_API_KEY" }, platform);
    expect(script).toContain(platform === "win32" ? encodedCommand : descriptor.command);
    expect(script).not.toContain("YOUR_API_KEY");
    if (platform === "win32") expect(script.split("-EncodedCommand")).toHaveLength(2);
  });

  it.each(["win32", "darwin"])("prefixes agy sign-in on %s", (platform) => {
    const script = terminal.buildInstallScript({ ...descriptor, driverKind: "antigravityAgent", signInCommand: "agy" }, platform);
    expect(script).toContain(platform === "win32" ? encodedSignIn("$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy") : "AGY_CLI_DISABLE_AUTO_UPDATE=true agy");
  });

  it("keeps a multi-statement sign-in as one encoded command", () => {
    const signInCommand = "official login\nwhoami; Remove-Item x";
    const plain = terminal.buildInstallScript({ ...descriptor, signInCommand: "official login" }, "win32").split("\n");
    const lines = terminal.buildInstallScript({ ...descriptor, signInCommand }, "win32").split("\n");
    expect(lines).toHaveLength(plain.length);
    expect(lines.at(-3)).toBe(`powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodedSignIn(signInCommand)}`);
    expect(lines.join("\n")).not.toMatch(/whoami|Remove-Item/);
  });

  it.each(["win32", "darwin", "linux"])("launches one script or falls back on %s", async (platform) => {
    const run = cmdStart();
    expect(await terminal.openInstallTerminal(descriptor, platform, run, { pathEnv: "", tempDir })).toBe(platform !== "linux");
    if (platform === "linux") expect(run).not.toHaveBeenCalled();
    else {
      expect(run).toHaveBeenCalledOnce();
      const [file, args] = run.mock.calls[0];
      expect(file).toBe(platform === "win32" ? "cmd.exe" : "osascript");
      if (platform === "win32") {
        expect(args.slice(0, -1)).toEqual(["/c", "start", "", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-File"]);
        expect(readFileSync(args.at(-1), "utf8")).toContain(terminal.buildInstallScript({ ...descriptor, needsGit: true }, platform));
      } else expect(args.join(" ")).toContain("do script");
    }
  });

  const engines = BUILT_IN_DRIVERS.filter((driver) => driver.install?.command).flatMap((driver) =>
    ["win32", "darwin"].filter((platform) => driver.install.command[platform]).map((platform) => [driver.driverKind, platform, driver]));
  it.each(engines)("says what %s is installing before any slow step on %s", (_kind, platform, driver) => {
    const install = { ...driver.install, command: driver.install.command[platform], driverKind: driver.driverKind };
    const lines = terminal.buildInstallScript(install, platform).split("\n");
    const first = platform === "win32" ? 1 : 0;
    expect(lines.slice(0, first)).toEqual(platform === "win32" ? ["$ErrorActionPreference='Stop'"] : []);
    expect(lines[first]).toMatch(platform === "win32" ? /^Write-Host '[^']+'$/ : /^echo '[^']+'$/);
    expect(lines[first]).toContain(`Installing ${driver.metadata.displayName}`.replace(/^Installing Claude$/, "Installing Claude Code"));
    expect(lines[first]).toContain("This can take 1-2 minutes...");
  });

  it("signs Gemini in with Google straight from its window, then closes it", () => {
    const driver = BUILT_IN_DRIVERS.find((entry) => entry.driverKind === "antigravityAgent");
    const lines = terminal.buildInstallScript({ ...driver.install, command: driver.install.command.win32, driverKind: driver.driverKind }, "win32").split("\n");
    expect(Buffer.from(lines.at(-3).split(" ").at(-1), "base64").toString("utf16le")).toBe("$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy acp --login");
    expect(lines.slice(-2)).toEqual(["if ($LASTEXITCODE -ne 0) { return }", "[System.Environment]::Exit(0)"]);
  });
});

// Each official installer's real target dir; they edit rc files but never the shell that ran them.
const INSTALLERS = {
  "https://claude.ai/install.sh": ["claude", ".local/bin"],
  "https://chatgpt.com/codex/install.sh": ["codex", ".local/bin"],
  "https://antigravity.google/cli/install.sh": ["agy", ".local/bin"],
  "https://x.ai/cli/install.sh": ["grok", ".grok/bin"],
  "https://dev.meta.ai/install.sh": ["muse", ".local/bin"],
};
const posixShells = process.platform === "win32"
  ? [join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe")]
  : ["/bin/bash", "/bin/zsh"];
const posixInstalls = BUILT_IN_DRIVERS.filter((driver) => driver.install?.command?.darwin)
  .map((driver) => [driver.driverKind, { ...driver.install, command: driver.install.command.darwin, driverKind: driver.driverKind }]);

describe.each(posixShells.filter((shell) => existsSync(shell)))("fresh Mac install in %s", (shell) => {
  it("explains ENOSPC in the install window and keeps the failure code", () => {
    const script = terminal.buildInstallScript({ command: "echo 'ENOSPC: write' >&2; exit 7" }, "darwin");
    const result = spawnSync(shell, ["-c", `${script}\necho still-open:$?`], { encoding: "utf8", windowsHide: true });
    expect(result.stdout).toContain("Your drive is full. Free up some space, then try again.");
    expect(result.stdout + result.stderr).not.toContain("ENOSPC");
    expect(result.stdout).toContain("still-open:7");
  });

  it("keeps an install-only window open when curl fails before writing any bytes", () => {
    const install = posixInstalls.find(([kind]) => kind === "claudeAgent")[1];
    const script = terminal.buildInstallScript({ ...install, signInCommand: undefined }, "darwin");
    const run = (curl) => spawnSync(shell, ["-c", `curl() { ${curl}; }\n${script}\necho still-open:$?`], {
      encoding: "utf8", timeout: 30000, windowsHide: true,
      env: { PATH: process.platform === "win32" ? join(shell, "..") : "/usr/bin:/bin" },
    });
    const success = run("printf 'exit 0\\n'");
    expect(success.status, success.stderr).toBe(0);
    expect(success.stdout).not.toContain("still-open");
    const failure = run("return 22");
    expect(failure.status, failure.stderr).toBe(0);
    expect(failure.stdout).toContain("still-open:22");
  });

  it.each(posixInstalls)("%s installs and signs in with no Node on PATH", (_kind, install) => {
    const home = createFixtureHome("engine-install-home");
    const bin = createFixtureHome("engine-install-bin");
    const log = join(bin, "calls.txt");
    for (const [url, [name, dir]] of Object.entries(INSTALLERS)) {
      writeFileSync(join(bin, `${name}.installer`), `mkdir -p "$HOME/${dir}"\nprintf '#!/bin/sh\\necho "${name} $*" >> "$LOG"\\n' > "$HOME/${dir}/${name}"\nchmod +x "$HOME/${dir}/${name}"\n`);
      writeFileSync(join(bin, `${name}.url`), url);
    }
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nfor url; do :; done\necho "curl $url" >> "$LOG"\nfor known in "$STUBS"/*.url; do\n  [ "$(cat "$known")" = "$url" ] && exec cat "\${known%.url}.installer"\ndone\nexit 22\n`);
    chmodSync(join(bin, "curl"), 0o755);
    // Only the tools the installers use: a host with Node in /usr/bin must not leak it onto PATH.
    const tools = createFixtureHome("engine-install-tools");
    for (const tool of ["bash", "sh", "cat", "mkdir", "chmod"]) {
      const found = ["/usr/bin", "/bin"].map((dir) => join(dir, tool)).find((file) => existsSync(file));
      if (found) symlinkSync(found, join(tools, tool));
    }
    const system = process.platform === "win32" ? join(shell, "..") : tools;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|home)$/i.test(key)));
    const run = (script, stubs = bin, fixtureHome = home) => spawnSync(shell, ["-c", script], {
      encoding: "utf8", timeout: 30000, windowsHide: true,
      env: { ...env, PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${system}`, HOME: fixtureHome, LOG: log, STUBS: stubs },
    });
    expect(run("command -v npm node").stdout).toBe("");
    const script = `${terminal.buildInstallScript(install, "darwin")}\necho still-open`;
    const result = run(script);
    const [name] = INSTALLERS[install.command.match(/https:\/\/\S+/)?.[0]] ?? [];
    const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split(/\r?\n/).map((line) => line.trim()) : [];
    expect(calls, `${result.stdout}\n${result.stderr}`).toEqual([`curl ${install.command.match(/https:\/\/\S+/)?.[0]}`, `${name} ${install.signInCommand.split(" ").slice(1).join(" ")}`.trim()]);
    expect(result.stdout).not.toContain("still-open");
    expect(run(script, createFixtureHome("engine-install-no-stubs"), createFixtureHome("engine-install-home")).stdout).toContain("still-open");
  });
});
