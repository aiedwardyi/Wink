// Cross-platform process spawning for the agent CLIs. Three Windows
// differences are exposed to drivers through this module:
//   1. CreateProcess can't exec npm .cmd/.bat shims or node-shebang scripts
//      directly. env-path resolves those to their real .exe / `node script`
//      entry without a shell, so quoting-sensitive JSON argv stays intact.
//   2. No process-group kill (kill(-pid) is POSIX) — taskkill /T reaps the
//      whole tree, CLI + its spawned MCP proxies alike.
//   3. Console apps spawned from the GUI shell flash a console window
//      unless windowsHide is set.
import {
  spawn,
  execFile,
  type ChildProcess,
  type ChildProcessByStdio,
  type ExecException,
  type ExecFileOptions,
  type SpawnOptions,
} from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import { fileURLToPath, URL } from "node:url";
import { readFileSync, realpathSync, statSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { cliWords, findCliCandidates, hasCliFile, preferCli, resolveCliSpawn, updatedCli, type ResolvedSpawn } from "./env-path.ts";
import { accountLaunch, type AccountContext } from "./account-policy.ts";
import { shareUserSetup } from "./account-shared-setup.ts";
import { isWslCommand, wslProbeAllowed } from "./wsl-gate.ts";

export { killCliTree } from "./kill-cli-tree.ts";

type AccountLaunchOptions = { account?: AccountContext; accountDriver?: string };
type DirectStart = (launch: ResolvedSpawn, env: NodeJS.ProcessEnv) => (ResolvedSpawn & { env: NodeJS.ProcessEnv }) | null;

// Without PATHEXT Windows PowerShell opens an .exe in a new console window instead of running it; Muse's launcher is a PowerShell script.
function withPathExt(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.keys(env).some((key) => key.toUpperCase() === "PATHEXT" && env[key]) ? env : { ...env, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
}

export function resolveCli(cli: string, args: string[] = []): ResolvedSpawn {
  return resolveCliSpawn(cli, args);
}

export function spawnCli(
  cli: string,
  args: string[],
  opts: SpawnOptions & AccountLaunchOptions & { accountBaseHome?: string; direct?: DirectStart },
): ChildProcessByStdio<Writable, Readable, Readable> {
  const resolved = resolveCli(cli, args);
  const { account, accountDriver, accountBaseHome, direct, ...options } = opts;
  if (process.platform === "win32") options.env = withPathExt(options.env ?? process.env);
  if (account && accountBaseHome) shareUserSetup(accountDriver ?? "", account, accountBaseHome);
  const launch = accountLaunch(account, accountDriver ?? "", resolved.args, options.env ?? process.env, Boolean(accountBaseHome));
  const start = (command: string, argv: string[], env?: NodeJS.ProcessEnv) => spawn(command, argv, {
    ...options,
    ...(env ? { env } : {}),
    // posix: own process group so kill(-pid) reaps child MCP servers;
    // win32: taskkill /T does the reaping instead (see killCliTree)
    ...(process.platform === "win32" ? { windowsHide: true } : { detached: true }),
  }) as ChildProcessByStdio<Writable, Readable, Readable>; // callers always pipe all three
  // A failed direct start throws (bad image) or has no pid (ENOENT, EACCES); the CLI still runs.
  const startDirect = () => {
    const fast = direct?.({ command: resolved.command, args: launch.args }, launch.env);
    if (!fast) return null;
    try {
      const started = start(fast.command, fast.args, fast.env);
      if (started.pid !== undefined) return started;
      started.once("error", () => {});
    } catch {
      // fall through to the CLI
    }
    return null;
  };
  const child = startDirect() ?? start(resolved.command, launch.args, account ? launch.env : undefined);

  // A write to a dying child's stdin fails differently per platform, and one
  // of the ways is fatal. On POSIX the kill is synchronous, the stream is
  // already destroyed by the time anything writes, and the write throws into
  // the caller's try/catch. On Windows killCliTree goes through taskkill — a
  // subprocess — so there is a window where the child is dead but its pipe is
  // not, and a write during it errors *asynchronously* on the stream. No
  // driver listens for that, an unlistened stream error is an uncaught
  // exception, and the whole harness exits over one dead CLI. The error
  // carries no information the drivers don't already get from `close`, which
  // is where every one of them settles the turn — so it is swallowed, not
  // logged.
  child.stdin?.on("error", () => {});
  return child;
}

/** Windows only: POSIX cannot raise a lowered nice again, and a turn may adopt the host. Never lowers a launcher
 * (Muse's PowerShell): its engine inherits the class at start and restoring the launcher leaves the engine low. */
export function setCliPriority(child: Pick<ChildProcess, "pid" | "spawnfile">, priority: "low" | "normal"): void {
  if (process.platform !== "win32" || !child.pid) return;
  if (priority === "low" && /(^|[\\/])(powershell|pwsh|cmd|wsl)(\.exe)?$/i.test(child.spawnfile)) return;
  try { os.setPriority(child.pid, priority === "low" ? os.constants.priority.PRIORITY_BELOW_NORMAL : os.constants.priority.PRIORITY_NORMAL); } catch {}
}

const versionByBinary = new Map<string, string>();
const VERSION_CACHE_MAX = 64;

/** An explicit check (Check again, saved CLI) must re-launch `--version`. */
export function clearVersionCache(): void {
  versionByBinary.clear();
}

/** Path, inode, size, mtime and ctime of every file a spawn runs, plus its env. Null for
 * wsl.exe: its own file says nothing about the Linux CLI behind it. */
function binaryKey(cli: string, resolved: ResolvedSpawn, env: NodeJS.ProcessEnv | undefined): string | null {
  const command = isAbsolute(resolved.command) ? resolved.command : findCliCandidates(resolved.command)[0];
  if (!command || isWslCommand(cli)) return null;
  const parts = [cli, createHash("sha256").update(JSON.stringify(env ?? null)).digest("hex")];
  for (const file of [command, ...resolved.args.filter((arg) => isAbsolute(arg))]) {
    try {
      const real = realpathSync(file);
      const stat = statSync(real);
      parts.push(`${real}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`);
    } catch {
      if (file === command) return null;
    }
  }
  return parts.join("\n");
}

export function cliRevision(cli: string): string | null {
  if (!cli) return null;
  try { return binaryKey(cli, resolveCli(cli), undefined); } catch { return null; }
}

const MISSING_TARGET = "wink-cli-target-missing";
class MissingCliTarget extends Error {}
export class ScriptPolicyError extends Error {}
export class WslBlockedError extends Error {}

function claudePlaceholder(file: string): boolean {
  if (process.platform !== "win32" || !/[\\/]node_modules[\\/]@anthropic-ai[\\/]claude-code[\\/]bin[\\/]claude\.exe$/i.test(file)) return false;
  try {
    // Only the exact npm stub left by a skipped postinstall proves absence.
    return statSync(file).size === 256 && createHash("sha256").update(readFileSync(file)).digest("hex") === "c694da5264b4c60346ab7d89ab29538b15b933096ecc76c9dbb1ad7bae1a2ab2";
  } catch {
    return false;
  }
}

function wslLookup(args: string[]): string[] | null {
  let i = 0;
  while (/^(?:-d|--distribution|-u|--user|--cd)$/.test(args[i] ?? "") && args[i + 1]) i += 2;
  const options = args.slice(0, i);
  if (/^(?:-e|--exec|--)$/.test(args[i] ?? "")) i++;
  const target = args[i];
  if (!target || target.startsWith("-")) return null;
  return [...options, "--exec", "sh", "-c", `case "$1" in */*) test -f "$1";; *) command -v -- "$1" >/dev/null;; esac || printf '%s\\n' '${MISSING_TARGET}'`, "sh", target];
}

function powershellLookup(args: string[], commandAt: number): string[] {
  const source = Buffer.from(args.slice(commandAt + 1).join(" "), "utf16le").toString("base64");
  // Inspect the configured command without running its script or arguments.
  const script = String.raw`
$source = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${source}'))
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$null)
$statements = @($ast.EndBlock.Statements)
if ($statements.Count -eq 0) { return }
for ($i = 0; $i -lt $statements.Count - 1; $i++) {
  $statement = $statements[$i]
  if ($statement -isnot [System.Management.Automation.Language.AssignmentStatementAst]) { return }
  if ($statement.Left.Extent.Text -notmatch '^(?:\$env:(?!PATH$|PATHEXT$)\w+|\[(?:System\.)?Threading\.Thread\]::CurrentThread\.Current(?:UI)?Culture)$') { return }
}
$pipeline = $statements[-1].PipelineElements
if ($pipeline.Count -ne 1 -or $pipeline[0] -isnot [System.Management.Automation.Language.CommandAst]) { return }
$target = $pipeline[0].GetCommandName()
if (!$target) { return }
try { $null = Microsoft.PowerShell.Core\Get-Command -Name ([WildcardPattern]::Escape($target)) -ErrorAction Stop }
catch [System.Management.Automation.CommandNotFoundException] { '${MISSING_TARGET}' }
`;
  return [...args.slice(0, commandAt), "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

export async function cliAbsent(err: (Error & Partial<ExecException>) | null, cli: string, opts: ExecFileOptions = {}, optionalWsl = false): Promise<boolean> {
  if (!err) return false;
  if (err instanceof MissingCliTarget) return true;
  const { code, killed, signal } = err;
  if (killed || signal || code === "ABORT_ERR") return false;
  const [command = "", ...args] = cliWords(cli);
  const cwd = opts.cwd instanceof URL ? fileURLToPath(opts.cwd) : opts.cwd ?? process.cwd();
  const wsl = isWslCommand(cli);
  if (wsl && !await wslProbeAllowed()) return false;
  if (code === "ENOENT") return !hasCliFile(command, cwd, opts.env);
  if (!Number.isInteger(code)) return false;

  const launcherName = win32.basename(command);
  if (/^node(?:\.exe)?$/i.test(launcherName) && /\.[cm]?js$/i.test(args[0] ?? "") && !args[0].startsWith("-")) {
    return !hasCliFile(resolve(cwd, args[0]), cwd, opts.env);
  }
  if (process.platform === "win32" && /^cmd(?:\.exe)?$/i.test(launcherName)) {
    const mode = args.findIndex((arg) => /^\/c$/i.test(arg));
    if (mode < 0) return false;
    const target = args[mode + 1];
    if (!target || /[&|<>^%!()\r\n]/.test(target)) return false;
    if (/\s/.test(target) && !(isAbsolute(target) && /\.(?:cmd|bat|exe|com)$/i.test(target))) return false;
    return !hasCliFile(target, cwd, opts.env);
  }

  let lookup: string[] | null = null;
  if (wsl) lookup = wslLookup(args);
  else if (process.platform === "win32" && /^(?:powershell|pwsh)(?:\.exe)?$/i.test(launcherName)) {
    const mode = args.findIndex((arg) => /^-(?:c|command|f|file)$/i.test(arg));
    if (mode >= 0 && args[mode + 1]) {
      if (/^-f/i.test(args[mode])) return !hasCliFile(resolve(cwd, args[mode + 1]), cwd, opts.env);
      lookup = powershellLookup(args, mode);
    }
  }
  if (!lookup) return false;
  const launcher = resolveCli(command).command;
  const env = process.platform === "win32" ? withPathExt(opts.env ?? process.env) : opts.env;
  return new Promise<boolean>((done) => {
    execFile(launcher, lookup, { cwd: opts.cwd, env, timeout: opts.timeout ?? 8000, signal: opts.signal, windowsHide: true, encoding: "utf8" },
      (error, stdout) => done(error
        ? optionalWsl && Number.isInteger(error.code) && !error.killed && !error.signal
        : stdout.trim() === MISSING_TARGET));
  }).catch(() => false);
}

export function execCli(
  cli: string,
  args: string[],
  opts: ExecFileOptions & AccountLaunchOptions,
  cb: (err: Error | null, stdout: string, stderr?: string) => void,
): void {
  const versionProbe = args.length === 1 && args[0] === "--version";
  if (versionProbe && isWslCommand(cli)) {
    void wslProbeAllowed().then((ok) => ok ? runCli(cli, args, opts, cb) : cb(new WslBlockedError("WSL version probe is blocked"), "", ""));
    return;
  }
  runCli(cli, args, opts, cb);
}

function runCli(...[cli, args, opts, cb]: Parameters<typeof execCli>): void {
  const versionProbe = args.length === 1 && args[0] === "--version";
  const resolved = resolveCli(cli, args);
  if (versionProbe && resolved.missingTarget) return queueMicrotask(() => cb(new MissingCliTarget(resolved.missingTarget), "", ""));
  const { account, accountDriver, ...options } = opts;
  // agy's --bg-updater gets its own console, which windowsHide can't reach.
  if (process.platform === "win32") options.env = withPathExt({ ...(options.env ?? process.env), AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
  const launch = accountLaunch(account, accountDriver ?? "", resolved.args, options.env ?? process.env);
  // Every engine check asks each CLI for --version; an unchanged binary
  // answers the same, and a launch is what can stall the server on Windows.
  const versionKey = versionProbe ? binaryKey(cli, resolved, opts.env) : null;
  const known = versionKey ? versionByBinary.get(versionKey) : undefined;
  if (known !== undefined) return queueMicrotask(() => cb(null, known, ""));
  const launchError = (error: Error & Partial<ExecException>) =>
    versionProbe && !error.killed && !error.signal && error.code !== "ABORT_ERR" && error.code !== "ETIMEDOUT" && claudePlaceholder(resolved.command)
      ? new MissingCliTarget(resolved.command) : error;
  try {
    execFile(resolved.command, launch.args, { ...options, ...(account ? { env: launch.env } : {}), windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
      if (versionProbe && err && /PSSecurityException|about_Execution_Policies|running scripts is disabled|스크립트를 실행할 수 없으므로/i.test(stderr)) {
        return cb(new ScriptPolicyError("The execution policy blocked the launcher script. 실행 정책으로 시작 스크립트가 차단됐어요."), "", stderr);
      }
      if (versionProbe && !err && !stdout.trim()) return cb(new Error("Empty version"), "", stderr);
      if (versionKey && !err) {
        if (versionByBinary.size >= VERSION_CACHE_MAX) versionByBinary.clear();
        versionByBinary.set(versionKey, stdout);
      }
      cb(err && launchError(err), stdout, stderr);
    });
  } catch (error) {
    // Windows throws here, not in the callback, for a file it can't start (npm's placeholder claude.exe).
    queueMicrotask(() => cb(launchError(error instanceof Error ? error : new Error(String(error))), "", ""));
  }
}

export const timedOut = (err: (Error & { killed?: boolean; code?: string | number | null }) | null) =>
  Boolean(err && ((err.killed && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") || err.code === "ETIMEDOUT"));

/** `cli --version`, else the first later `cli` on PATH that answers, which every later spawn of `cli` then runs. */
export function cliVersion(
  cli: string,
  opts: ExecFileOptions & AccountLaunchOptions & { stopOnTimeout?: boolean },
  cb: (version: string | null, timedOut?: boolean, misses?: { cli: string; err: Error }[]) => void,
): void {
  const { stopOnTimeout, ...execOpts } = opts;
  execCli(cli, ["--version"], execOpts, (err, stdout) => {
    if (!err) return cb(stdout.trim(), false);
    if (stopOnTimeout && timedOut(err)) return cb(null, true);
    // Two npm shims can both run node.exe; only the whole launch tells them apart.
    const launch = (file: string) => JSON.stringify(resolveCli(file));
    const failed = launch(cli);
    // One slow start says nothing against the copy an update installed and checked: an older one may answer now, but not replace it.
    const keep = timedOut(err) && updatedCli(cli) !== undefined;
    if (!keep) preferCli(cli, null);
    const rest = findCliCandidates(cli).filter((file) => file !== cli && launch(file) !== failed);
    const misses = [{ cli, err }];
    let slow = timedOut(err);
    const next = (i: number): void => {
      if (i === rest.length) return cb(null, slow, misses);
      execCli(rest[i], ["--version"], execOpts, (err, stdout) => {
        if (!err) {
          if (!keep) preferCli(cli, rest[i]);
          return cb(stdout.trim(), false);
        }
        misses.push({ cli: rest[i], err });
        if (timedOut(err)) slow = true;
        next(i + 1);
      });
    };
    next(0);
  });
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Human wording for a failed CLI spawn.
 *
 * Node reports these as bare errno strings — "spawn grok ENOENT" — which
 * reads as a crash. On a CLI spawn the common codes usually mean one thing
 * each (ENOENT also fires for a missing cwd), and both are setup problems the
 * user can fix, so say which. The `setup` flag lets the UI offer "Install"
 * instead of a "Retry" that is guaranteed to fail the same way. */
type SpawnFailure = { message: string; setup: boolean; folder?: string };

export function describeSpawnFailure(err: NodeJS.ErrnoException, cli: string, cwd?: string): SpawnFailure {
  if (err.code === "ENOENT" && cwd && !isDirectory(cwd))
    return { message: `Project folder not found: \`${cwd}\`.`, setup: false, folder: cwd };
  if (err.code === "ENOENT")
    return { message: `\`${cli}\` isn't installed, or isn't on this app's PATH`, setup: true };
  if (err.code === "EACCES" || err.code === "EPERM")
    return { message: `\`${cli}\` isn't executable — check its file permissions`, setup: true };
  if (err.code === "ENAMETOOLONG" || err.code === "E2BIG")
    return { message: `spawn failed: command line too long for this OS (\`${cli}\`)`, setup: false };
  return { message: `spawn failed: ${err.message}`, setup: false };
}

/** Per-turn broker channel: unix socket on POSIX, named pipe on Windows
 * (Node can't listen on a filesystem socket path there — EACCES). */
export function brokerSocketPath(dataDir: string, tag: string): string {
  return process.platform === "win32"
    // Named pipes share a global namespace; DATA_DIR cannot isolate two
    // concurrent app instances the way a POSIX socket directory does.
    ? `\\\\.\\pipe\\openmausbot-perm-${process.pid}-${tag}`
    : join(dataDir, `perm-${tag}.sock`);
}
