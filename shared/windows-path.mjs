import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

/** `path` plus every known install dir that exists right now, appended so the inherited order still wins. */
export function withKnownWindowsDirs(path, env = process.env) {
  const parts = path.split(";").filter(Boolean);
  const seen = new Set(parts.map((dir) => dir.toLowerCase()));
  for (const dir of windowsKnownDirs(env)) if (!seen.has(dir.toLowerCase()) && existsSync(dir)) parts.push(dir);
  return parts.join(";");
}
