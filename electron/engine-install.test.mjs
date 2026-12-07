import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BUILT_IN_DRIVERS } from "../server/drivers/builtIn.ts";
import { createFixtureHome } from "../server/testing/test-home.ts";
import { trustedTerminalSender } from "./terminal-host.mjs";
import * as terminal from "./terminal-launch.mjs";
import { macInstallEnv, macInstallScript, runMacInstall } from "./mac-install.mjs";

const install = await import("./engine-install.mjs").catch(() => ({}));
const descriptor = { driverKind: "codex", command: "npm install -g official", needsNode: true, signInCommand: "official login" };
const encodedCommand = Buffer.from(`$ErrorActionPreference='Stop'\n$env:CODEX_NON_INTERACTIVE='1'; ${descriptor.command}`, "utf16le").toString("base64");
const encodedSignIn = (script) => Buffer.from(script, "utf16le").toString("base64");

function setup(trusted = true, opened = true) {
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
    server, fetch, copy, open, blank,
  });
  return { call: (id, ...rest) => handler(event, id, ...rest), server, fetch, copy, open, blank };
}

describe("engine install IPC", () => {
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

  describe("on a Mac", () => {
    const mac = (finished) => {
      let handler;
      const d = { copy: vi.fn(), open: vi.fn(async () => true), blank: vi.fn(async () => true), background: vi.fn(async () => finished) };
      install.registerEngineInstall({ handle: (_channel, fn) => { handler = fn; } }, {
        trusted: () => true, server: () => ({ port: 8799 }), fetch: async () => ({ ok: true, json: async () => descriptor }), platform: "darwin", ...d,
      });
      return { ...d, call: (...args) => handler({}, "codex", ...args) };
    };

    it.each([[true, undefined, "sign-in"], [true, true, "installed"], [false, undefined, "failed"]])("answers when the install ends (finished %s, install-only %s): %s", async (finished, installOnly, answer) => {
      const d = mac(finished);
      expect(await d.call(installOnly)).toBe(answer);
      expect(d.background).toHaveBeenCalledExactlyOnceWith(installOnly ? { ...descriptor, signInCommand: undefined } : descriptor);
      expect(d.open).not.toHaveBeenCalled();
      expect(d.blank).not.toHaveBeenCalled();
      expect(d.copy).not.toHaveBeenCalled();
    });

    it("leaves a placeholder sign-in to the user", async () => {
      const d = mac(true);
      d.background.mockImplementation(async () => true);
      const placeholder = { ...descriptor, signInCommand: "official login YOUR_API_KEY" };
      let handler;
      install.registerEngineInstall({ handle: (_channel, fn) => { handler = fn; } }, {
        trusted: () => true, server: () => ({ port: 8799 }), fetch: async () => ({ ok: true, json: async () => placeholder }), platform: "darwin", ...d,
      });
      expect(await handler({}, "muse")).toBe("installed");
    });

    it("shares one running install with repeat taps, then lets the next tap install again", async () => {
      const d = mac(true);
      let finish;
      d.background.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const first = d.call();
      const repeat = d.call();
      await vi.waitFor(() => expect(d.background).toHaveBeenCalledOnce());
      finish(false);
      expect(await Promise.all([first, repeat])).toEqual(["failed", "failed"]);
      expect(await d.call()).toBe("sign-in");
      expect(d.background).toHaveBeenCalledTimes(2);
    });

    it("copies the command and opens a blank Terminal only when the install cannot start", async () => {
      const d = mac(null);
      expect(await d.call()).toBe("opened");
      expect(d.copy).toHaveBeenCalledExactlyOnceWith(descriptor.command);
      expect(d.open).not.toHaveBeenCalled();
    });
  });

  it("wires the command-free preload and main handler", () => {
    expect(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8")).toContain('openEngineInstall: (instanceId, installOnly) => invoke("engine:install", instanceId, installOnly)');
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    expect(main).toContain("registerEngineInstall(ipcMain,");
    expect(main).toContain("trusted: (event) => trustedTerminalSender(event, mainWindow?.webContents, rendererOrigin())");
  });
});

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
    expect(failures).toHaveLength(2);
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
    expect(lines[2]).toBe(`powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodedSignIn("$ErrorActionPreference='Stop'\nirm https://claude.ai/install.ps1 | iex")}`);
    expect(lines[3]).toMatch(/^if \(\$LASTEXITCODE -ne 0\) \{ Write-Host "[^"]+"; return \}$/);
    expect(lines.at(-2)).toBe(`powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodedSignIn(`$env:Path=(Join-Path $HOME '.local/bin')+';'+$env:Path; ${signIn}`)}`);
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

  it("skips placeholder sign-in", () => {
    const script = terminal.buildInstallScript({ ...descriptor, signInCommand: "official login YOUR_API_KEY" }, "win32");
    expect(script).toContain(encodedCommand);
    expect(script).not.toContain("YOUR_API_KEY");
    expect(script.split("-EncodedCommand")).toHaveLength(2);
  });

  it("prefixes agy sign-in", () => {
    const script = terminal.buildInstallScript({ ...descriptor, driverKind: "antigravityAgent", signInCommand: "agy" }, "win32");
    expect(script).toContain(encodedSignIn("$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy"));
  });

  it("keeps a multi-statement sign-in as one encoded command", () => {
    const signInCommand = "official login\nwhoami; Remove-Item x";
    const plain = terminal.buildInstallScript({ ...descriptor, signInCommand: "official login" }, "win32").split("\n");
    const lines = terminal.buildInstallScript({ ...descriptor, signInCommand }, "win32").split("\n");
    expect(lines).toHaveLength(plain.length);
    expect(lines.at(-2)).toBe(`powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodedSignIn(signInCommand)}`);
    expect(lines.join("\n")).not.toMatch(/whoami|Remove-Item/);
  });

  it.each(["win32", "darwin", "linux"])("launches one script or falls back on %s", async (platform) => {
    const run = cmdStart();
    // A Mac installs inside Wink (mac-install.mjs), never in a Terminal window.
    expect(await terminal.openInstallTerminal(descriptor, platform, run, { pathEnv: "", tempDir })).toBe(platform === "win32");
    if (platform !== "win32") expect(run).not.toHaveBeenCalled();
    else {
      expect(run).toHaveBeenCalledOnce();
      const [file, args] = run.mock.calls[0];
      expect(file).toBe("cmd.exe");
      expect(args.slice(0, -1)).toEqual(["/c", "start", "", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-File"]);
      expect(readFileSync(args.at(-1), "utf8")).toContain(terminal.buildInstallScript({ ...descriptor, needsGit: true }, platform));
    }
  });

  const engines = BUILT_IN_DRIVERS.filter((driver) => driver.install?.command?.win32).map((driver) => [driver.driverKind, driver]);
  it.each(engines)("says what %s is installing before any slow step on Windows", (_kind, driver) => {
    const install = { ...driver.install, command: driver.install.command.win32, driverKind: driver.driverKind };
    const lines = terminal.buildInstallScript(install, "win32").split("\n");
    expect(lines[0]).toBe("$ErrorActionPreference='Stop'");
    expect(lines[1]).toMatch(/^Write-Host '[^']+'$/);
    expect(lines[1]).toContain(`Installing ${driver.metadata.displayName}`.replace(/^Installing Claude$/, "Installing Claude Code"));
    expect(lines[1]).toContain("This can take 1-2 minutes...");
  });

  it("signs Gemini in with Google straight from its window and ends on where to go next", () => {
    const driver = BUILT_IN_DRIVERS.find((entry) => entry.driverKind === "antigravityAgent");
    const lines = terminal.buildInstallScript({ ...driver.install, command: driver.install.command.win32, driverKind: driver.driverKind }, "win32").split("\n");
    expect(Buffer.from(lines.at(-2).split(" ").at(-1), "base64").toString("utf16le")).toBe("$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy acp --login");
    expect(lines.at(-1)).toBe('if ($LASTEXITCODE -eq 0) { Write-Host "Signed in. Go back to Wink; you can close this window." }');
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
// The Codex installer's own last step: it asks "Start Codex now?" and, on a yes, runs Codex.
const CODEX_PROMPT = readFileSync(new URL("../test/fixtures/codex-install-prompt.sh", import.meta.url), "utf8");
const posixShells = process.platform === "win32"
  ? [join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe")]
  : ["/bin/bash", "/bin/zsh"];
const posixInstalls = BUILT_IN_DRIVERS.filter((driver) => driver.install?.command?.darwin)
  .map((driver) => [driver.driverKind, { ...driver.install, command: driver.install.command.darwin, driverKind: driver.driverKind }]);

describe.each(posixShells.filter((shell) => existsSync(shell)))("fresh Mac install in %s", (shell) => {
  function fixture() {
    const home = createFixtureHome("engine-install-home");
    const bin = createFixtureHome("engine-install-bin");
    const log = join(bin, "calls.txt");
    for (const [url, [name, dir]] of Object.entries(INSTALLERS)) {
      const install = `mkdir -p "$HOME/${dir}"\nprintf '#!/bin/sh\necho "${name} $*" >> "$LOG"\n' > "$HOME/${dir}/${name}"\nchmod +x "$HOME/${dir}/${name}"\n`;
      const launch = name === "codex" ? `step() { echo "$*"; }\nBIN_PATH="$HOME/${dir}/codex"\n${CODEX_PROMPT}\nmaybe_launch_codex_now\n` : "";
      writeFileSync(join(bin, `${name}.installer`), install + launch);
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
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|home)$/i.test(key)));
    const path = `${bin}${process.platform === "win32" ? ";" : ":"}${system}`;
    const env = (kind) => ({ ...macInstallEnv(kind, { ...base, HOME: home, LOG: log, STUBS: bin }), PATH: path });
    const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split(/\r?\n/).map((line) => line.trim()) : [];
    return { env, calls, path, home, log, bin };
  }

  it.each(posixInstalls)("%s installs inside Wink with no Node on PATH, and leaves the sign-in to Wink", async (kind, install) => {
    const { env, calls, path, home, log, bin } = fixture();
    expect(spawnSync(shell, ["-c", "command -v npm node"], { encoding: "utf8", windowsHide: true, env: { PATH: path, HOME: home, LOG: log, STUBS: bin } }).stdout).toBe("");
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runMacInstall(install, { env: env(kind), shell }), JSON.stringify(output.mock.calls)).toBe(true);
    } finally {
      output.mockRestore();
    }
    const url = install.command.match(/https:\/\/\S+/)?.[0];
    const [name, dir] = INSTALLERS[url];
    expect(calls()).toEqual([`curl ${url}`]);
    expect(existsSync(join(home, dir, name))).toBe(true);
  });

  it("never lets the Codex installer start Codex itself", async () => {
    const { env, calls } = fixture();
    const codex = posixInstalls.find(([kind]) => kind === "codex")[1];
    expect(env("codex").CODEX_NON_INTERACTIVE).toBe("1");
    expect(await runMacInstall(codex, { env: env("codex"), shell })).toBe(true);
    expect(calls()).toEqual(["curl https://chatgpt.com/codex/install.sh"]);
  });

  it("reports a failed download as a failed install", async () => {
    const { env, calls } = fixture();
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runMacInstall({ driverKind: "claudeAgent", command: "curl -fsSL https://example.invalid/install.sh | bash" }, { env: env("claudeAgent"), shell })).toBe(false);
    } finally {
      output.mockRestore();
    }
    expect(calls()).toEqual(["curl https://example.invalid/install.sh"]);
  });
});

describe("Mac install environment", () => {
  it("adds the system and Homebrew dirs a Finder-opened app lacks, once each, after its own PATH", () => {
    const env = macInstallEnv("claudeAgent", { PATH: "/usr/bin:/bin:/custom", HOME: "/Users/me" });
    expect(env.PATH).toBe("/usr/bin:/bin:/custom:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin");
    expect(env.HOME).toBe("/Users/me");
    expect(env.CODEX_NON_INTERACTIVE).toBeUndefined();
    expect(macInstallEnv("codex", { PATH: "" }).CODEX_NON_INTERACTIVE).toBe("1");
  });

  it("runs the installer alone, after the installers' own bin dirs go on PATH", () => {
    expect(macInstallScript("curl -fsSL https://claude.ai/install.sh | bash").split("\n")).toEqual([
      "set -o pipefail",
      'export PATH="$HOME/.local/bin:$HOME/.grok/bin:$PATH"',
      "curl -fsSL https://claude.ai/install.sh | bash",
    ]);
  });

  it("starts in its own session with no stdin, so no installer can ask on a terminal", async () => {
    const spawn = vi.fn(() => {
      const child = new EventEmitter();
      queueMicrotask(() => { child.emit("spawn"); child.emit("exit", 0, null); });
      return child;
    });
    expect(await runMacInstall({ driverKind: "codex", command: "install" }, { spawn, env: { HOME: "/Users/me", PATH: "/usr/bin" } })).toBe(true);
    const [file, args, options] = spawn.mock.calls[0];
    expect([file, args[0]]).toEqual(["/bin/bash", "-c"]);
    expect(options).toMatchObject({ cwd: "/Users/me", detached: true, stdio: ["ignore", "pipe", "pipe"] });
  });

  it.each([["fails to start", null], ["exits non-zero", false]])("answers when the install %s", async (_what, expected) => {
    const spawn = vi.fn(() => {
      const child = new EventEmitter();
      queueMicrotask(() => expected === null ? child.emit("error", new Error("ENOENT")) : (child.emit("spawn"), child.emit("exit", 1, null)));
      return child;
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runMacInstall({ command: "install" }, { spawn, env: { HOME: "/Users/me" } })).toBe(expected);
    } finally {
      log.mockRestore();
    }
  });
});
