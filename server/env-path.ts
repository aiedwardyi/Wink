// PATH augmentation for GUI launches — the fix for "CLI not found" when
// the app is opened from Finder.
//
// A macOS app launched from Finder inherits a bare PATH
// (/usr/bin:/bin:...): no ~/.local/bin (the claude installer default),
// no /opt/homebrew/bin, and no nvm/volta/asdf shims — those only exist
// in interactive shells. The terminal sees the CLIs; the packaged app
// doesn't. So every spawn of an agent CLI goes through augmentedPath():
// the inherited PATH, plus the well-known install locations that exist
// on this machine, plus (async, best-effort) whatever PATH the user's
// real login shell reports.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, readdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { resolveDataDir } from "./data-dir.ts";

/** nvm keeps every node version's bin dir separately; newest first so a
 * CLI installed under the latest node wins. */
function nvmBinDirs(): string[] {
  try {
    const base = join(homedir(), ".nvm", "versions", "node");
    return readdirSync(base)
      .filter((v) => v.startsWith("v"))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((v) => join(base, v, "bin"));
  } catch {
    return [];
  }
}

function knownDirs(): string[] {
  const home = homedir();
  return [
    join(home, ".local", "bin"), // claude and muse installer default
    join(home, ".npm-global", "bin"), // npm prefix ~/.npm-global (claude)
    join(home, ".grok", "bin"), // x.ai installer
    join(home, ".claude", "local"), // claude "local install"
    "/opt/homebrew/bin", // brew, Apple silicon
    "/usr/local/bin", // brew Intel / classic installs
    join(home, ".volta", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".asdf", "shims"),
    join(home, ".deno", "bin"),
    join(home, "bin"),
    ...nvmBinDirs(),
  ];
}

/** Windows equivalents of knownDirs. A GUI app inherits the user PATH at
 * launch, but only at launch: a CLI installed while the app is running is
 * invisible until it restarts, because Windows never pushes PATH changes
 * into a live process. Scanning the standard install locations recovers
 * those without a restart — `~/.grok/bin` (the x.ai installer), the Meta Muse
 * native launcher, `%APPDATA%\npm` (global npm shims), and
 * `%LOCALAPPDATA%\agy\bin` cover every engine we ship an install command for. */
export function windowsKnownDirs(): string[] {
  const home = homedir();
  const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  return [
    // System32 first: wsl.exe (and taskkill) live here, and GUI-launched
    // apps often inherit a PATH without it — without this nothing
    // WSL-backed resolves, and Meta reports Not installed while `muse`
    // works fine in the user's own terminal.
    join(process.env.SystemRoot ?? "C:\\Windows", "System32"),
    join(appData, "npm"), // npm -g shims: claude, codex
    join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs"), // Node installer: runs those shims
    join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd"), // Git for Windows (winget Git.Git)
    join(localAppData, "Programs", "muse"), // Meta Muse native launcher
    join(localAppData, "Programs", "OpenAI", "Codex", "bin"), // Codex standalone installer
    join(home, ".grok", "bin"), // x.ai installer
    join(localAppData, "agy", "bin"), // Antigravity installer
    join(home, ".local", "bin"), // claude native installer
    join(home, ".claude", "local"),
    join(home, "bin"),
    join(home, ".bun", "bin"),
    join(home, ".deno", "bin"),
    join(home, "go", "bin"),
  ];
}

let cached: string | null = null;
let probed = false;
let loginShellPath: string | null = null;
let diskLoaded = false;
let scanGeneration = 0;
const candidates = new Map<string, string[]>();
const windowsFiles = new Map<string, string | null>();
// A later PATH hit that answered --version after the first one could not; held until a rescan.
const preferred = new Map<string, string>();

export function preferCli(name: string, file: string | null): void {
  if (file) preferred.set(name, file);
  else preferred.delete(name);
}

function pathCacheFile(): string {
  return join(resolveDataDir("server/env-path.ts"), "path-cache.json");
}

function pathCacheKey(): string {
  return createHash("sha256").update(JSON.stringify([
    process.platform, homedir(), process.env.PATH, process.env.PATHEXT,
    process.env.OMB_EXTRA_PATH, process.env.APPDATA, process.env.LOCALAPPDATA, process.env.SystemRoot, process.env.ProgramFiles,
  ])).digest("hex");
}

function loadPathCache(): void {
  if (diskLoaded) return;
  diskLoaded = true;
  try {
    const saved = JSON.parse(readFileSync(pathCacheFile(), "utf8"));
    if (saved.key !== pathCacheKey() || typeof saved.path !== "string" || !Array.isArray(saved.entries)) return;
    if (!saved.entries.every((entry: unknown) => Array.isArray(entry) && typeof entry[0] === "string" &&
      Array.isArray(entry[1]) && entry[1].every((path: unknown) => typeof path === "string") &&
      (entry[2] === null || typeof entry[2] === "string"))) return;
    cached = saved.path;
    loginShellPath = typeof saved.loginShellPath === "string" ? saved.loginShellPath : null;
    for (const [name, found, file] of saved.entries) {
      candidates.set(name, found);
      windowsFiles.set(name, file);
    }
  } catch {}
}

/** Refresh filesystem discovery without walking PATH on the server loop. */
export async function refreshPathCache(names: readonly string[]): Promise<void> {
  const generation = scanGeneration;
  const key = pathCacheKey();
  const dirs = process.platform === "win32" ? windowsKnownDirs() : knownDirs();
  const known = await Promise.all(dirs.map(async (dir) => (await stat(dir).catch(() => null)) ? dir : ""));
  const path = mergePaths([
    ...(process.env.OMB_EXTRA_PATH ?? "").split(delimiter),
    ...(process.env.PATH ?? "").split(delimiter),
    ...(loginShellPath ?? "").split(delimiter),
    ...known,
  ]);
  const listings = await Promise.all(path.split(delimiter).map(async (dir) => ({
    dir,
    files: new Set((await readdir(dir).catch(() => [])).map((name) => process.platform === "win32" ? name.toLowerCase() : name)),
  })));
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const entries = await Promise.all([...new Set(names)].filter((name) => name && !/[/\\\r\n]/.test(name)).map(async (name) => {
    const found: string[] = [];
    let file: string | null = null;
    for (const { dir, files } of listings) {
      const has = (word: string) => files.has(process.platform === "win32" ? word.toLowerCase() : word);
      const candidate = exts.map((ext) => name + ext).find(has);
      if (candidate && await stat(join(dir, candidate)).catch(() => null)) found.push(join(dir, candidate));
      if (process.platform !== "win32" || file) continue;
      const order = extname(name) ? [name, ...exts.map((ext) => name + ext)] : [...exts.map((ext) => name + ext), name];
      for (const word of order.filter(has)) {
        const target = join(dir, word);
        if ((await stat(target).catch(() => null))?.isFile()) { file = target; break; }
      }
    }
    return [name, found, file] as const;
  }));
  if (generation !== scanGeneration || key !== pathCacheKey()) return;
  cached = path;
  diskLoaded = true;
  candidates.clear();
  windowsFiles.clear();
  for (const [name, found, file] of entries) {
    candidates.set(name, found);
    windowsFiles.set(name, file);
  }
  const file = pathCacheFile();
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify({ key, path, loginShellPath, entries }), { mode: 0o600 });
  } catch {}
}

/** A rescan must re-probe the login shell without losing its last usable PATH. */
export function resetPathCache(): void {
  cached = null;
  preferred.clear();
  probed = false;
  diskLoaded = true;
  scanGeneration += 1;
  candidates.clear();
  windowsFiles.clear();
}

/** Current best PATH, synchronously. Cheap after the first call. */
export function augmentedPath(): string {
  loadPathCache();
  if (cached === null) {
    cached = mergePaths([
      ...(process.env.OMB_EXTRA_PATH ? process.env.OMB_EXTRA_PATH.split(delimiter) : []),
      ...(process.env.PATH ? process.env.PATH.split(delimiter) : []),
      // Keep the last successful login-shell result while a rescan starts a
      // fresh asynchronous probe. Otherwise resetPathCache() would make
      // rc-only CLIs disappear again for the response that triggered it.
      ...(loginShellPath ? loginShellPath.split(delimiter) : []),
      // Both platforms scan their standard install locations; only the
      // login-shell probe below stays unix-only, since Windows has no
      // equivalent rc file to source.
      ...(process.platform === "win32" ? windowsKnownDirs() : knownDirs()).filter((d) => existsSync(d)),
    ]);
  }
  // belt-and-braces: fold in the login shell's PATH once, in the
  // background — catches anything the known-dirs list doesn't (custom
  // rc exports). Never blocks a spawn; the next one benefits.
  if (!probed && !process.env.VITEST && process.platform !== "win32") {
    probed = true;
    probeLoginShellPath();
  }
  return cached;
}

function mergePaths(parts: string[]): string {
  return [...new Set(parts.filter(Boolean))].join(delimiter);
}

function probeLoginShellPath(): void {
  const shell = process.env.SHELL || "/bin/zsh";
  // -l -i: nvm and friends live in .zshrc/.bashrc, which only interactive
  // shells read. A marker isolates $PATH from any rc-file noise.
  execFile(
    shell,
    ["-l", "-i", "-c", 'printf "__OMB_PATH__%s" "$PATH"'],
    { timeout: 5000 },
    (err, stdout) => {
      if (err || !stdout) return;
      const m = /__OMB_PATH__([^\n]*)/.exec(stdout);
      if (!m || !m[1]) return;
      if (loginShellPath !== m[1]) {
        scanGeneration += 1;
        candidates.clear();
        windowsFiles.clear();
      }
      loginShellPath = m[1];
      cached = mergePaths([...(cached ?? "").split(delimiter), ...m[1].split(delimiter)]);
    },
  );
}

/** Test hook — the cache is process-wide otherwise. */
export function resetPathCacheForTests(): void {
  cached = null;
  preferred.clear();
  probed = false;
  loginShellPath = null;
  diskLoaded = false;
  scanGeneration += 1;
  candidates.clear();
  windowsFiles.clear();
}

/** Every `name` binary on the augmented PATH, in PATH order; a path is returned as-is. */
export function findCliCandidates(name: string): string[] {
  if (!name || /[\n\r]/.test(name)) return [];
  if (/[/\\]/.test(name) || /^[a-zA-Z]:/.test(name)) return [name];
  augmentedPath();
  const saved = candidates.get(name);
  if (saved) return [...saved];
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const out: string[] = [];
  for (const dir of augmentedPath().split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext);
      if (existsSync(p)) {
        out.push(p);
        break;
      }
    }
  }
  return out;
}

// Windows CLI resolution ───────────────────────────────────────────────
// PATH alone is not enough on Windows. libuv ignores PATHEXT, so
// spawn("claude") never finds claude.cmd — and since Node's
// CVE-2024-27980 fix, spawning a .cmd without shell:true throws
// synchronously anyway. shell:true is not an option here: the drivers
// pass raw JSON in argv (claude's --mcp-config), which cmd would mangle.
// Windows also has no #! support, so a node-shebang script (every fake
// CLI in server/testing) is unspawnable as itself.
//
// So resolve the real file ourselves, PATHEXT-aware, and turn what we
// find into a spawn that needs no shell: npm's .cmd shims are parsed
// down to the .exe or node script they wrap, and shebang scripts become
// `node <script>`. An unknown shim is deliberately left unspawnable instead
// of crossing the repository's no-shell security boundary.

export interface ResolvedSpawn {
  command: string;
  args: string[];
}

/** Split a `cli` string into [command, ...fixedArgs] on unquoted whitespace —
 * a mini tokenizer, never a shell. Quotes group segments (paths with spaces,
 * fixed args with spaces); no escapes, no substitution, nothing evaluated. */
export function splitCliString(cli: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (const ch of cli.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function isFile(p: string): boolean {
  try {
    return statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

/** PATHEXT-aware `which`. A path-ish cli is probed where it points. */
function whichWin(cli: string): string | null {
  augmentedPath();
  if (preferred.has(cli)) return preferred.get(cli)!;
  if (windowsFiles.has(cli)) return windowsFiles.get(cli)!;
  const exts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  // an extensionless name is not runnable on Windows, so PATHEXT wins over
  // the bare file — npm installs both `claude` (a sh script) and `claude.cmd`
  const probe = (base: string) => {
    const order = extname(base) ? [base, ...exts.map((e) => base + e)] : [...exts.map((e) => base + e), base];
    return order.find(isFile) ?? null;
  };
  if (/[\\/]/.test(cli) || /^[a-zA-Z]:/.test(cli)) return probe(cli);
  for (const dir of augmentedPath().split(delimiter)) {
    if (!dir) continue;
    const hit = probe(join(dir, cli));
    if (hit) return hit;
  }
  return null;
}

/** node.exe to run a script with: the one npm's shim would pick, else PATH,
 * else this executable only when it really is Node. In a packaged app,
 * process.execPath is Electron and must never be mistaken for node.exe. */
function nodeExe(near: string): string | null {
  const local = join(near, "node.exe");
  if (isFile(local)) return local;
  // Ask for the executable explicitly so a custom PATHEXT ordering cannot
  // make a stray node.cmd hide the real node.exe beside it.
  const onPath = whichWin("node.exe");
  if (onPath && extname(onPath).toLowerCase() === ".exe") return onPath;
  return (process.versions as Record<string, string | undefined>).electron ? null : process.execPath;
}

/** npm/pnpm .cmd shims all spell their target as "%dp0%\..." (or
 * "%~dp0\..."). Whatever of those exists on disk is what the shim runs. */
function parseCmdShim(shim: string): ResolvedSpawn | null {
  let text: string;
  try {
    text = readFileSync(shim, "utf8");
  } catch {
    return null;
  }
  const dir = dirname(shim);
  const powershellScript = text.match(/(?:-File|\/File)\s+"%~?dp0([^"\r\n]+\.ps1)"/i)?.[1];
  if (powershellScript) {
    const script = join(dir, powershellScript);
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (isFile(script) && isFile(powershell)) {
      return { command: powershell, args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script] };
    }
  }
  const targets = [...text.matchAll(/"%~?dp0%?\\?([^"]+)"/g)]
    .map((m) => join(dir, m[1]))
    .filter((p) => isFile(p) && basename(p).toLowerCase() !== "node.exe");
  const script = targets.find((p) => /\.[cm]?js$/i.test(p));
  if (script) {
    const node = nodeExe(dir);
    if (node) return { command: node, args: [script] };
  }
  const exe = targets.find((p) => extname(p).toLowerCase() === ".exe");
  return exe ? { command: exe, args: [] } : null;
}

/** `#!/usr/bin/env node` → `node <script>`. Only node: nothing else has a
 * meaningful Windows equivalent worth guessing at. */
function parseNodeShebang(file: string): ResolvedSpawn | null {
  let head = "";
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(128);
    const n = readSync(fd, buf, 0, buf.length, 0);
    head = buf.subarray(0, n).toString("utf8").split("\n", 1)[0];
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* best-effort descriptor cleanup */
      }
    }
  }
  if (!/^#!.*\bnode(\.exe)?\b/.test(head)) return null;
  const node = nodeExe(dirname(file));
  return node ? { command: node, args: [file] } : null;
}

/**
 * How to actually spawn `cli` with `args` on this platform. Identity
 * everywhere but win32 — POSIX already resolves PATH and #! itself.
 */
/** Resolve a single command word (no tokenizer) — the platform spawn rules. */
function resolveWord(cli: string, args: string[]): ResolvedSpawn {
  if (process.platform !== "win32") return { command: preferred.get(cli) ?? cli, args };
  const file = whichWin(cli);
  // not found: hand back the name so spawn reports its own ENOENT
  if (!file) return { command: cli, args };
  const ext = extname(file).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    const direct = parseCmdShim(file);
    return direct ? { command: direct.command, args: [...direct.args, ...args] } : { command: file, args };
  }
  if (ext === ".exe" || ext === ".com") return { command: file, args };
  const viaNode = parseNodeShebang(file);
  return viaNode ? { command: viaNode.command, args: [...viaNode.args, ...args] } : { command: file, args };
}

export function resolveCliSpawn(cli: string, args: string[]): ResolvedSpawn {
  // Candidate paths may contain spaces or apostrophes without shell quoting.
  const trimmed = cli.trim();
  if (existsSync(trimmed)) return resolveWord(trimmed, args);
  // A `cli` value may carry fixed leading arguments — wrapper scripts like
  // `/usr/local/bin/ag claude agp` are one string in the Engines panel. ONE
  // tokenizer pass, then resolve the head directly (never re-tokenized: a
  // quoted token may itself contain spaces, so feeding it back through the
  // splitter would shred it). Fixed args go BEFORE invocation args — a
  // wrapper's subcommand must lead (`ag claude agp --help`), or the wrapper
  // swallows the flag itself.
  const split = splitCliString(cli);
  if (split.length > 1 || split[0] !== trimmed) {
    const [head, ...fixed] = split;
    // empty input → hand the raw string to spawn so IT reports the ENOENT
    if (!head) return { command: cli, args };
    return resolveWord(head, [...fixed, ...args]);
  }
  return resolveWord(cli, args);
}

/** Translate a Windows path for a Linux process behind the wsl wrapper
 * (`C:\Users\ed` → `/mnt/c/Users/ed`, wslpath-style). Drive-letter paths
 * are rewritten onto the WSL mount; a `\\wsl$\<distro>\...` or
 * `\\wsl.localhost\<distro>\...` path already names the target distro's own
 * filesystem, so it strips to a root path. POSIX paths and drive-relative
 * fragments pass through, so applying it off-Windows is a no-op for real
 * paths. */
export function toWslPath(value: string): string {
  // Either WSL hostname, matched case-insensitively; the tail keeps its
  // case — Linux paths are case-sensitive.
  const lower = value.toLowerCase();
  const prefix = lower.startsWith("\\\\wsl$\\")
    ? "\\\\wsl$\\"
    : lower.startsWith("\\\\wsl.localhost\\")
      ? "\\\\wsl.localhost\\"
      : null;
  if (prefix !== null) {
    const rest = value.slice(prefix.length);
    const i = rest.indexOf("\\");
    // Bare prefix or empty distro name: malformed, leave alone.
    if (rest === "" || i === 0) return value;
    // Bare distro with no tail is the filesystem root.
    if (i < 0) return "/";
    const tail = rest.slice(i + 1).replace(/\\/g, "/");
    return tail ? `/${tail}` : "/";
  }
  const match = value.match(/^([A-Za-z]):[\\/]/);
  if (!match) return value;
  return `/mnt/${match[1].toLowerCase()}${value.slice(2).replace(/\\/g, "/")}`;
}
