import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync as defaultExistsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { translate } from "./i18n.mjs";
import { userPathLines } from "./user-path.mjs";

/** Resolve only after the launcher really spawns or reports an error; `untilExit` waits for exit code 0 instead. */
function launch(executable, args, options, run = execFile, untilExit = false) {
  return new Promise((resolve) => {
    let child;
    try {
      child = run(executable, args, options);
    } catch {
      resolve(false);
      return;
    }

    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (ok) child.unref?.();
      resolve(ok);
    };
    child.once("spawn", () => { if (!untilExit) finish(true); });
    child.once("error", () => finish(false));
    if (untilExit) child.once("exit", (code) => finish(code === 0));
  });
}

/** Whether `name` resolves on PATH (PATHEXT-aware on win32). Only presence
 * matters — `start` resolves the same PATH again, so the bare name is what
 * runs either way. Deps injectable so the pwsh preference is unit-testable
 * off Windows. */
function hasOnPath(name, { platform, pathEnv, pathExt, existsSync }) {
  const delimiter = platform === "win32" ? ";" : ":";
  const exts =
    platform === "win32"
      ? (pathExt ?? ".COM;.EXE;.BAT;.CMD").split(";").map((ext) => ext.trim()).filter(Boolean)
      : [""];
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        if (existsSync(joinPath(dir, name + ext))) return true;
      } catch {
        /* unreadable dir — keep looking */
      }
    }
  }
  return false;
}

/** Open a blank terminal. Installer text is deliberately not accepted here,
 * so renderer-controlled input can never become a process argument. */
export async function openBlankTerminal(platform = process.platform, run = execFile, deps = {}) {
  if (platform === "darwin") {
    return launch(
      "osascript",
      ["-e", 'tell application "Terminal" to activate'],
      undefined,
      run,
      true,
    );
  }
  if (platform === "win32") {
    // A direct spawn opens no visible window from the packaged main (the
    // console never foregrounds), so the shell goes through `start`, which
    // opens a new window in the user's default terminal — verified against
    // the packaged build. -NoProfile: a broken user profile (seen live: a
    // PS5.1 profile importing a PS7-only Terminal-Icons) otherwise errors
    // the window out from under the paste. pwsh when present, else the
    // inbox powershell.exe. The title and every argument are fixed: no
    // renderer input reaches the command line.
    const shell = hasOnPath("pwsh", {
      platform,
      pathEnv: deps.pathEnv ?? process.env.PATH,
      pathExt: deps.pathExt ?? process.env.PATHEXT,
      existsSync: deps.existsSync ?? defaultExistsSync,
    })
      ? "pwsh"
      : "powershell.exe";
    return launch("cmd.exe", ["/c", "start", "", shell, "-NoProfile", "-NoExit"], { windowsHide: true }, run);
  }
  if (platform === "linux") {
    for (const terminal of ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"]) {
      if (await launch(terminal, [], undefined, run)) return true;
    }
  }
  return false;
}

// An installer can download for a minute before its first line; say what is coming first.
const INSTALL_NAMES = { claudeAgent: "Claude Code", codex: "Codex", antigravityAgent: "Gemini (Antigravity)", grokAgent: "Grok", museAgent: "Meta Muse" };
// Repo and worktree jobs need git, and Claude Code on Windows runs through Git Bash.
const NEEDS_GIT = new Set(["claudeAgent", "codex"]);
const installingLine = (driverKind, locale, needsGit) => translate(locale, needsGit ? "install.installingWithGit" : "install.installing", { name: INSTALL_NAMES[driverKind] ?? translate(locale, "install.theEngine") });

// Wink's own PATH predates any install, so each sign-in looks again: the registry PATH on Windows, and on macOS the native installers' dirs.
const REFRESH_PATH = "$env:Path=$env:Path+';'+[Environment]::GetEnvironmentVariable('Path', 'Machine')+';'+[Environment]::GetEnvironmentVariable('Path', 'User')";
const POSIX_PATH = 'export PATH="$HOME/.local/bin:$HOME/.grok/bin:$PATH"';
// Claude's installer and sign-in both check PATH for ~/.local/bin before the user PATH has it.
const CLAUDE_PATH = "$env:Path=(Join-Path $HOME '.local/bin')+';'+$env:Path; ";

function signInEnv(driverKind, platform) {
  if (driverKind === "antigravityAgent") return platform === "win32" ? "$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; " : "AGY_CLI_DISABLE_AUTO_UPDATE=true ";
  if (driverKind === "museAgent") return platform === "win32" ? "$env:MUSE_NO_AUTO_UPDATE='1'; " : "";
  return platform === "win32" && driverKind === "claudeAgent" ? CLAUDE_PATH : "";
}

/** Terminal opens at 80x24, which hides agy's sign-in code box below the fold. */
function openMacTerminal(script, run) {
  return launch("osascript", [
    "-e", 'tell application "Terminal"',
    "-e", `set terminalTab to do script ${JSON.stringify(script)}`,
    ...sizeMacTerminal.flatMap((line) => ["-e", line]),
    "-e", "end tell",
  ], undefined, run, true);
}

// The command has already been queued. A presentation error must not send it again.
const sizeMacTerminal = [
  "try", "activate", "end try",
  "try", "set number of columns of terminalTab to 120", "set number of rows of terminalTab to 40", "end try",
];

// Each dispatch opens a fresh Terminal session. Its leader (state flag "s")
// keeps the same PID and start time as foreground installer processes change.
const installSession = [
  "on installSession(deviceName)",
  `set sessionMarker to do shell script ("LC_ALL=C TZ=UTC0 /bin/ps -o pid= -o lstart= -o state= -t " & quoted form of deviceName & " | /usr/bin/awk '$NF ~ /s/ { NF--; print }'")`,
  'if sessionMarker is "" then error "Could not identify the Terminal session"',
  "return sessionMarker",
  "end installSession",
];

export function createMacInstallLauncher(run = execFile) {
  const tabs = new Map();
  const retire = (id, tab) => {
    tabs.delete(id);
    // Cleanup must not turn a successful replacement dispatch into a failure.
    try { rmSync(tab.failureFile, { force: true }); } catch { /* best effort */ }
  };
  const runScript = (lines) => new Promise((resolve) => {
    run("osascript", lines.flatMap((line) => ["-e", line]), undefined, (error, stdout) => {
      resolve(error ? null : stdout.trim());
    });
  });
  return async (install, instanceId) => {
    const previous = tabs.get(instanceId);
    if (previous && !defaultExistsSync(previous.failureFile)) {
      if (!previous.tty || !previous.session) throw new Error("Could not identify the install Terminal tab");
      const found = await runScript([
        ...installSession,
        'if application "Terminal" is not running then return false',
        'tell application "Terminal"',
        "repeat with terminalWindow in windows",
        "repeat with terminalTab in tabs of terminalWindow",
        "set installTTY to tty of terminalTab",
        `if installTTY is ${JSON.stringify(previous.tty)} then`,
        `if my installSession(installTTY) is not ${JSON.stringify(previous.session)} then return false`,
        "try", "set selected tab of terminalWindow to contents of terminalTab", "end try",
        "try", "set index of terminalWindow to 1", "activate", "end try",
        "return true",
        "end if", "end repeat", "end repeat", "end tell",
        "return false",
      ]);
      if (!defaultExistsSync(previous.failureFile)) {
        if (found === "true") return true;
        if (found !== "false") throw new Error("Could not find the install Terminal tab");
      }
    }
    if (previous) retire(instanceId, previous);
    // A missing descriptor permits a tab check, never a new dispatch.
    if (!install) return false;
    // A failed installer leaves its shell open even though the attempt ended.
    const failureFile = joinPath(tmpdir(), `wink-install-${randomUUID()}.failed`);
    const dispatched = await runScript([
      ...installSession,
      'tell application "Terminal"',
      'set terminalTab to do script ""',
      "set installTTY to tty of terminalTab",
      'if installTTY is "" then error "Terminal tab has no tty"',
      "set sessionMarker to my installSession(installTTY)",
      `do script ${JSON.stringify(buildInstallScript(install, "darwin", failureFile))} in terminalTab`,
      ...sizeMacTerminal,
      'return installTTY & "|" & sessionMarker',
      "end tell",
    ]).catch(() => null);
    if (dispatched === null) return false;
    const [tty, session] = dispatched.split("|");
    for (const [id, tab] of tabs) {
      if (tab.tty === tty) retire(id, tab);
    }
    tabs.set(instanceId, { tty, session, failureFile });
    return true;
  };
}

export async function openSignInTerminal({ command, driverKind }, platform = process.platform, run = execFile) {
  if (platform === "win32") {
    const script = `${REFRESH_PATH}\n${signInEnv(driverKind, platform)}${command}`;
    return launch("cmd.exe", ["/c", "start", "", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true }, run);
  }
  if (platform === "darwin") {
    return openMacTerminal(`${POSIX_PATH} && ${signInEnv(driverKind, platform)}${command}`, run);
  }
  return false;
}

// Every step that fails returns and leaves the window open on its error. Success closes it, so the user is back on Wink;
// the window runs under -NoExit, where a plain `exit` only leaves the script, so this ends the process.
const CLOSE_WINDOW = "[System.Environment]::Exit(0)";

export function buildInstallScript({ command, needsNode, needsGit, signInCommand, driverKind, locale }, platform, failureFile) {
  const signIn = signInCommand && !/\bYOUR_[A-Z0-9_]+\b/.test(signInCommand) ? signInCommand : null;
  if (platform === "win32") {
    // The Codex installer otherwise ends on a "Start Codex now?" prompt the sign-in step would wait behind.
    const installEnv = driverKind === "codex" ? "$env:CODEX_NON_INTERACTIVE='1'; " : driverKind === "claudeAgent" ? CLAUDE_PATH : "";
    return [
      "$ErrorActionPreference='Stop'",
      `Write-Host '${installingLine(driverKind, locale, needsGit)}'`,
      ...(needsGit ? [
        REFRESH_PATH,
        "if (-not (Get-Command git -ErrorAction SilentlyContinue)) {",
        "do {",
        "$git = $false; try { winget install -e --id Git.Git --source winget --accept-source-agreements --accept-package-agreements; $git = $LASTEXITCODE -eq 0 } catch {}",
        `if (-not $git) { Write-Host "${translate(locale, "install.gitFailed")}" }`,
        "} while (-not $git -and $(try { [Console]::ReadKey($true).Key -eq 'G' } catch { $false }))",
        REFRESH_PATH,
        "}",
      ] : []),
      ...(needsNode && /^\s*npm(?:\s|$)/.test(command) ? [
        REFRESH_PATH,
        "if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {",
        "$node = $false; try { winget install -e --id OpenJS.NodeJS.LTS --source winget --accept-source-agreements --accept-package-agreements; $node = $LASTEXITCODE -eq 0 } catch {}",
        `if (-not $node) { Write-Host "${translate(locale, "install.nodeFailed")}"; return }`,
        REFRESH_PATH,
        "}",
      ] : []),
      `powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(`$ErrorActionPreference='Stop'\n${installEnv}${command}`, "utf16le").toString("base64")}`,
      `if ($LASTEXITCODE -ne 0) { Write-Host "${translate(locale, "install.failed")}"; return }`,
      ...userPathLines(driverKind, locale),
      REFRESH_PATH,
      ...(signIn ? [
        `powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(`${signInEnv(driverKind, platform)}${signIn}`, "utf16le").toString("base64")}`,
        "if ($LASTEXITCODE -ne 0) { return }",
      ] : []),
      CLOSE_WINDOW,
    ].join("\n");
  }
  const steps = `(\nset -o pipefail\n${command}\n)${signIn ? ` && ${POSIX_PATH} && ${signInEnv(driverKind, platform)}${signIn}` : ""}`;
  // Ctrl+C can skip the interactive shell's trailing commands. Catch it in
  // the foreground job without changing the user's shell traps.
  const attempt = failureFile ? [
    "(",
    `wink_install_failed() { : > '${failureFile.replaceAll("'", "'\\''")}'; exit "$1"; }`,
    "trap 'wink_install_failed 130' INT",
    `${steps} || wink_install_failed $?`,
    ")",
  ].join("\n") : steps;
  return `echo '${installingLine(driverKind, locale)}'\n${attempt} && exit`;
}

export async function openInstallTerminal(install, platform = process.platform, run = execFile, deps = {}) {
  if (platform === "win32") {
    const needsGit = NEEDS_GIT.has(install.driverKind) && !hasOnPath("git", {
      platform,
      pathEnv: deps.pathEnv ?? process.env.PATH,
      pathExt: deps.pathExt ?? process.env.PATHEXT,
      existsSync: deps.existsSync ?? defaultExistsSync,
    });
    // cmd.exe refuses a line over 8191 chars, so the script rides in a file; the BOM makes PowerShell 5.1 read Korean as UTF-8.
    const dir = deps.tempDir ?? joinPath(tmpdir(), "wink-install");
    mkdirSync(dir, { recursive: true });
    const file = joinPath(dir, `install-${randomUUID()}.ps1`);
    writeFileSync(file, `\ufeffRemove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue\n${buildInstallScript({ ...install, needsGit }, platform)}`);
    // start can spawn and still refuse (line too long, missing program); only its exit code says a window opened.
    const opened = await launch("cmd.exe", ["/c", "start", "", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-File", file], { windowsHide: true }, run, true);
    if (!opened) rmSync(file, { force: true });
    return opened;
  }
  if (platform === "darwin") {
    return openMacTerminal(buildInstallScript(install, platform), run);
  }
  return false;
}
