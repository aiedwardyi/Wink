import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync as defaultExistsSync, mkdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename as basenamePath, join as joinPath } from "node:path";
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

/** What Terminal types to install: the script itself, or a call that runs it from a file when the login shell (fish) can't read it. */
function macInstallCommand(script, { shell = userInfo().shell, tempDir = tmpdir() } = {}) {
  if (!shell || /\/(?:ba|da|k|z)?sh$/.test(shell)) return script;
  const file = joinPath(tempDir, `wink-install-${randomUUID()}.zsh`);
  writeFileSync(file, `rm -f -- "$0"\n${script}\n`, { mode: 0o600 });
  return `/bin/zsh '${file.replaceAll("'", "'\\''")}' && exit`;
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

export function createMacInstallLauncher(run = execFile, deps = {}) {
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
      `do script ${JSON.stringify(macInstallCommand(buildInstallScript(install, "darwin", failureFile), deps))} in terminalTab`,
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

// A failed download can blame DNS when writing the download ran out of space.
const diskError = "ENOSPC|no space left on device|not enough space on the disk|disk is full|디스크 공간이 부족";
const downloadError = "[Nn]etwork|DNS|dns|네트워크";

export function buildInstallScript({ command, needsNode, needsGit, signInCommand, driverKind, locale }, platform, failureFile, doneFile) {
  const signIn = signInCommand && !/\bYOUR_[A-Z0-9_]+\b/.test(signInCommand) ? signInCommand : null;
  const driveFull = translate(locale, "install.driveFull");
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
      "$winkOutput = & {",
      "$ErrorActionPreference='Continue'",
      `powershell.exe -NoProfile -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand ${Buffer.from(`$ErrorActionPreference='Stop'\n${installEnv}${command}`, "utf16le").toString("base64")}`,
      "} *>&1 | ForEach-Object {",
      `if ($_ -is [System.Management.Automation.ErrorRecord] -or $_ -match '${diskError}|${downloadError}') { $_ } else { Write-Host $_ }`,
      "}",
      "if ($LASTEXITCODE -ne 0) {",
      `$full = $winkOutput -match '${diskError}'`,
      `if (-not $full -and ($winkOutput -match '${downloadError}')) {`,
      "foreach ($dir in $HOME, $env:LOCALAPPDATA, $env:TEMP) {",
      "if ($dir -match '^([A-Za-z]):') {",
      "$free = (Get-PSDrive -Name $Matches[1] -ErrorAction SilentlyContinue).Free",
      "if ($null -ne $free -and $free -lt 1GB) { $full = $true; break }",
      "}",
      "}",
      "}",
      `if ($full) { Write-Host "${driveFull}"; return }`,
      "}",
      "foreach ($line in $winkOutput) { if ($line -is [System.Management.Automation.ErrorRecord]) { [Console]::Error.WriteLine($line.ToString()) } else { Write-Host $line } }",
      `if ($LASTEXITCODE -ne 0) { Write-Host "${translate(locale, "install.failed")}"; return }`,
      ...userPathLines(driverKind, locale),
      REFRESH_PATH,
      ...(signIn ? [
        `powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(`${signInEnv(driverKind, platform)}${signIn}`, "utf16le").toString("base64")}`,
        "if ($LASTEXITCODE -ne 0) { return }",
      ] : []),
      // Only a successful install can signal before the window closes.
      ...(doneFile ? [`New-Item -ItemType File -Path '${doneFile.replaceAll("'", "''")}' -ErrorAction SilentlyContinue | Out-Null`] : []),
      CLOSE_WINDOW,
    ].join("\n");
  }
  const install = [
    "(",
    "wink_install() {",
    `local output result line disk='${diskError}' network='${downloadError}'`,
    "set -o pipefail",
    "output=$( (",
    command,
    ') 2>&1 | while IFS= read -r line || [ -n "$line" ]; do',
    `  if [[ "$line" =~ $disk || "$line" =~ $network ]]; then printf '%s\\n' "$line"; else printf '%s\\n' "$line" >&3; fi`,
    "done )",
    "result=$?",
    'if [ "$result" -ne 0 ] && [ -n "$output" ]; then',
    '  if [[ "$output" =~ $disk ]] ||',
    `    [ -n "$(df -Pk "$HOME" "\${TMPDIR:-/tmp}" 2>/dev/null | awk 'NR>1 && $4 ~ /^[0-9]+$/ && $4 < 1048576 { print $4 }')" ]; then`,
    `    output='${driveFull}'`,
    "  fi",
    "fi",
    `[ -z "$output" ] || printf '%s\\n' "$output"`,
    'return "$result"',
    "}",
    "wink_install 3>&1",
    ")",
  ].join("\n");
  const steps = `${install}${signIn ? ` && ${POSIX_PATH} && ${signInEnv(driverKind, platform)}${signIn}` : ""}`;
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

// A hidden PowerShell holds the visible window's process handle so early closes reach Wink too.
const installWindow = [
  "param([switch]$Install)",
  "if (-not $Install) {",
  `$window = Start-Process -PassThru -ErrorAction Stop -FilePath "$PSHOME\\powershell.exe" -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -NoExit -File "' + $PSCommandPath + '" -Install')`,
  "[Console]::Write('1')",
  "$window.WaitForExit()",
  "return",
  "}",
  "",
].join("\n");

function launchInstallWindow(file, run) {
  return new Promise((resolve) => {
    const child = run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { windowsHide: true });
    const closed = new Promise((done) => child.once("close", done));
    child.once("error", () => resolve(null));
    child.stdout.once("data", (chunk) => {
      if (chunk.toString() !== "1") return;
      child.unref?.();
      resolve({ closed });
    });
    closed.then(() => resolve(null));
  });
}

// Bound directory watching even if a failed install leaves the window open indefinitely.
const DONE_WATCH_MS = 600000;

function watchDoneFile(dir, doneFile, onDone, closed) {
  const name = basenamePath(doneFile);
  let settled = false;
  let watcher;
  let timer;
  const stop = () => {
    clearTimeout(timer);
    watcher?.close();
    watcher = undefined;
  };
  const fire = () => {
    if (settled) return;
    settled = true;
    stop();
    try { rmSync(doneFile, { force: true }); } catch { /* PowerShell can still have the marker open. */ }
    onDone();
  };
  closed.then(fire);
  try {
    watcher = watch(dir, (_event, filename) => { if (filename === name) fire(); });
  } catch {
    // The window is already open and its process still signals when it closes.
    return;
  }
  watcher.unref?.();
  watcher.on("error", stop);
  timer = setTimeout(stop, DONE_WATCH_MS);
  timer.unref?.();
  if (defaultExistsSync(doneFile)) queueMicrotask(fire);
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
    const doneFile = deps.onDone ? joinPath(dir, `install-${randomUUID()}.done`) : undefined;
    writeFileSync(file, `\ufeff${doneFile ? installWindow : ""}Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue\n${buildInstallScript({ ...install, needsGit }, platform, undefined, doneFile)}`);
    if (doneFile) {
      const window = await launchInstallWindow(file, run).catch(() => null);
      if (!window) rmSync(file, { force: true });
      else watchDoneFile(dir, doneFile, deps.onDone, window.closed);
      return Boolean(window);
    }
    // start can spawn and still refuse (line too long, missing program); only its exit code says a window opened.
    const opened = await launch("cmd.exe", ["/c", "start", "", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-File", file], { windowsHide: true }, run, true);
    if (!opened) rmSync(file, { force: true });
    return opened;
  }
  if (platform === "darwin") {
    return openMacTerminal(macInstallCommand(buildInstallScript(install, platform), deps), run);
  }
  return false;
}
