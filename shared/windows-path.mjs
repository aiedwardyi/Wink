import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

/** Git that Wink put beside one that is somebody else's or does not answer. It comes first on PATH, or the broken one would win. */
export function ownGitDirs(env = process.env) {
  const programs = join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs");
  let names = [];
  try { names = readdirSync(programs).filter((name) => name.startsWith("Git-wink-")); } catch { /* no such folder yet */ }
  return names.map((name) => join(programs, name, "cmd"));
}

/** Windows equivalents of knownDirs. A GUI app inherits the user PATH at
 * launch, but only at launch: a CLI installed while the app is running is
 * invisible until it restarts, because Windows never pushes PATH changes
 * into a live process. Scanning the standard install locations recovers
 * those without a restart - `~/.grok/bin` (the x.ai installer), the Meta Muse
 * native launcher, `%APPDATA%\\npm` (global npm shims), and
 * `%LOCALAPPDATA%\\agy\\bin` cover every engine we ship an install command for. */
export function windowsKnownDirs(env = process.env) {
  const home = homedir();
  const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  return [
    // System32 first: wsl.exe (and taskkill) live here, and GUI-launched
    // apps often inherit a PATH without it - without this nothing
    // WSL-backed resolves, and Meta reports Not installed while `muse`
    // works fine in the user's own terminal.
    join(env.SystemRoot ?? "C:\\Windows", "System32"),
    join(appData, "npm"), // npm -g shims: claude, codex
    join(env.ProgramFiles ?? "C:\\Program Files", "nodejs"), // Node installer: runs those shims
    join(env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd"), // Git for Windows (winget Git.Git)
    join(localAppData, "Programs", "Git", "cmd"), // Git for one user, with no administrator question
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

/** `path` plus every known install dir that exists right now, appended so the inherited order still wins; only Wink's own Git comes first. */
export function withKnownWindowsDirs(path, env = process.env) {
  const parts = [...ownGitDirs(env), ...path.split(";").filter(Boolean)];
  const seen = new Set(parts.map((dir) => dir.toLowerCase()));
  for (const dir of windowsKnownDirs(env)) if (!seen.has(dir.toLowerCase()) && existsSync(dir)) parts.push(dir);
  return parts.join(";");
}

function fileStat(p) {
  try {
    return statSync(p, { throwIfNoEntry: false });
  } catch {
    return null;
  }
}

function isFile(p) {
  return fileStat(p)?.isFile() ?? false;
}

/** PATHEXT-aware `which`. A path-ish cli is probed where it points. */
export function windowsFile(cli, path, pathExt) {
  const exts = (pathExt ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  // an extensionless name is not runnable on Windows, so PATHEXT wins over
  // the bare file — npm installs both `claude` (a sh script) and `claude.cmd`
  const probe = (base) => {
    const order = extname(base) ? [base, ...exts.map((e) => base + e)] : [...exts.map((e) => base + e), base];
    return order.find(isFile) ?? null;
  };
  if (/[\\/]/.test(cli) || /^[a-zA-Z]:/.test(cli)) return probe(cli);
  for (const dir of path.split(";")) {
    if (!dir) continue;
    const hit = probe(join(dir, cli));
    if (hit) return hit;
  }
  return null;
}

/** node.exe to run a script with: the one npm's shim would pick, else PATH,
 * else this executable only when it really is Node. In a packaged app,
 * process.execPath is Electron and must never be mistaken for node.exe. */
export function windowsNode(near, whichWin) {
  const local = join(near, "node.exe");
  if (isFile(local)) return local;
  // Ask for the executable explicitly so a custom PATHEXT ordering cannot
  // make a stray node.cmd hide the real node.exe beside it.
  const onPath = whichWin("node.exe");
  if (onPath && extname(onPath).toLowerCase() === ".exe") return onPath;
  return process.versions.electron ? null : process.execPath;
}

/** npm/pnpm .cmd shims all spell their target as "%dp0%\..." (or
 * "%~dp0\..."). Whatever of those exists on disk is what the shim runs. */
export function parseCmdShim(shim, nodeExe, onMissing) {
  let text;
  try {
    text = readFileSync(shim, "utf8");
  } catch {
    return null;
  }
  const dir = dirname(shim);
  let missing;
  const powershellScript = text.match(/(?:-File|\/File)\s+"%~?dp0([^"\r\n]+\.ps1)"/i)?.[1];
  if (powershellScript) {
    const script = join(dir, powershellScript);
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const stat = fileStat(script);
    if (stat?.isFile() && isFile(powershell)) {
      return { command: powershell, args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script] };
    }
    if (stat === undefined) missing = script;
  }
  const targets = [...text.matchAll(/"%~?dp0%?\\?([^"]+)"/g)]
    .flatMap((m) => {
      const file = join(dir, m[1]);
      if (basename(file).toLowerCase() === "node.exe") return [];
      const stat = fileStat(file);
      if (stat === undefined && /^node_modules[\\/].+\.(?:[cm]?js|exe)$/i.test(m[1]) && /^[ \t]+%\*/.test(text.slice(m.index + m[0].length))) missing = file;
      return stat?.isFile() ? [file] : [];
    });
  const script = targets.find((p) => /\.[cm]?js$/i.test(p));
  if (script) {
    const node = nodeExe(dir);
    if (node) return { command: node, args: [script] };
  }
  const exe = targets.find((p) => extname(p).toLowerCase() === ".exe");
  if (!script && !exe && missing) onMissing?.(missing);
  return exe ? { command: exe, args: [] } : null;
}
