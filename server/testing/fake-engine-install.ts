// Throwaway installs of the five AIs, each laid out and updated the way its own installer does
// it, so an update can be proven against running work without touching a real install.
//   Codex   releases/<version>/bin/codex behind a "current" link the installer retargets
//   Claude  ~/.local/share/claude/versions/<version>, linked (Mac, Linux) or copied (Windows) to ~/.local/bin/claude
//   Muse    a launcher that runs the muse-bin-<version> .muse-version names
//   Grok    ~/.grok/bin/grok.exe copied over, renamed to grok.exe.old first when it is running (Windows);
//           ~/.grok/downloads/grok-<platform> moved into place behind a link (Mac, Linux)
//   Gemini  agy renames itself to agy.<n>.old and writes the new build in its place
// The executable is a copy of cmd.exe (Windows) or a shell script (Mac, Linux): started with piped
// input it waits for that input, so a test can keep an old version running and stop it.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const windows = process.platform === "win32";
const exe = (name: string) => (windows ? name + ".exe" : name);

export type FakeKind = "codex" | "claudeAgent" | "museAgent" | "grokAgent" | "antigravityAgent";
export interface FakeEngine {
  kind: FakeKind;
  /** Name a playbook command or Wink's spawn uses. */
  cli: string;
  /** Folder to put on PATH. */
  bin: string;
  /** Sign-in and settings files that must come through an update unchanged. */
  account: string;
  /** The version a launch by name runs now. */
  version(): string | null;
  /** Starts the version a launch by name runs now and keeps it running. */
  run(): ChildProcess;
  install(version: string): void;
}

function writeExe(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  if (windows) copyFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), path);
  else {
    writeFileSync(path, "#!/bin/sh\ncat >/dev/null\n");
    chmodSync(path, 0o755);
  }
}

function link(target: string, path: string) {
  try { unlinkSync(path); } catch { /* first install */ }
  symlinkSync(target, path, "junction");
}

/** Copies over the exe, or renames a running one aside first, as Grok's Windows installer does. */
function copyAside(from: string, to: string, aside: string) {
  try {
    copyFileSync(from, to);
  } catch {
    renameSync(to, aside);
    copyFileSync(from, to);
  }
}

const read = (path: string) => {
  try { return readFileSync(path, "utf8").trim(); } catch { return null; }
};

export function fakeEngineInstall(kind: FakeKind, home: string, version: string): FakeEngine {
  const account = join(home, `.${kind}-account`, "auth.json");
  mkdirSync(dirname(account), { recursive: true });
  writeFileSync(account, JSON.stringify({ kind, token: "signed-in" }));
  const start = (file: string) => spawn(file, [], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  let engine: Omit<FakeEngine, "kind" | "account">;
  if (kind === "codex") {
    const root = join(home, ".codex", "packages", "standalone");
    const bin = join(home, "Programs", "OpenAI", "Codex", "bin");
    mkdirSync(dirname(bin), { recursive: true });
    engine = {
      cli: "codex", bin,
      version: () => basename(dirname(dirname(realpathSync.native(join(bin, exe("codex")))))).split("-")[0] ?? null,
      run: () => start(join(bin, exe("codex"))),
      install: (next) => {
        const release = join(root, "releases", `${next}-fake-target`);
        writeExe(join(release, "bin", exe("codex")));
        writeFileSync(join(release, "bin", "codex-exec-server"), "helper");
        link(release, join(root, "current"));
        if (!existsSync(bin)) link(join(root, "current", "bin"), bin);
      },
    };
  } else if (kind === "claudeAgent") {
    const bin = join(home, ".local", "bin");
    const launcher = join(bin, exe("claude"));
    const versions = join(home, ".local", "share", "claude", "versions");
    engine = {
      cli: "claude", bin,
      version: () => (windows ? read(launcher + ".version") : basename(realpathSync.native(launcher))),
      run: () => start(launcher),
      install: (next) => {
        writeExe(join(versions, next));
        mkdirSync(bin, { recursive: true });
        if (windows) {
          copyAside(join(versions, next), launcher, launcher + ".old");
          writeFileSync(launcher + ".version", next);
        } else {
          try { unlinkSync(launcher); } catch { /* first install */ }
          symlinkSync(join(versions, next), launcher);
        }
      },
    };
  } else if (kind === "museAgent") {
    const bin = join(home, "AppData", "Local", "Programs", "muse");
    const binary = (v: string) => join(bin, exe(`muse-bin-${v}`));
    mkdirSync(bin, { recursive: true });
    if (windows) writeFileSync(join(bin, "muse.cmd"), "@echo off\r\nset /p v=<\"%~dp0.muse-version\"\r\n\"%~dp0muse-bin-%v%.exe\" %*\r\n");
    else {
      writeFileSync(join(bin, "muse"), '#!/bin/sh\nexec "$(dirname "$0")/muse-bin-$(cat "$(dirname "$0")/.muse-version")" "$@"\n');
      chmodSync(join(bin, "muse"), 0o755);
    }
    engine = {
      cli: "muse", bin,
      version: () => read(join(bin, ".muse-version")),
      run: () => start(binary(read(join(bin, ".muse-version"))!)),
      install: (next) => {
        writeExe(binary(next));
        writeFileSync(join(bin, ".muse-version.tmp"), next + "\n");
        renameSync(join(bin, ".muse-version.tmp"), join(bin, ".muse-version"));
      },
    };
  } else if (kind === "grokAgent") {
    const bin = join(home, ".grok", "bin");
    const download = join(home, ".grok", "downloads", exe("grok-fake-platform"));
    engine = {
      cli: "grok", bin,
      version: () => read(realpathSync.native(join(bin, exe("grok"))) + ".version"),
      run: () => start(join(bin, exe("grok"))),
      install: (next) => {
        writeExe(download + ".tmp");
        renameSync(download + ".tmp", download);
        writeFileSync(download + ".version", next);
        mkdirSync(bin, { recursive: true });
        for (const name of ["grok", "agent"]) {
          const target = join(bin, exe(name));
          if (windows) {
            copyAside(download, target, target + ".old");
            writeFileSync(target + ".version", next);
          } else if (!existsSync(target)) symlinkSync(download, target);
        }
      },
    };
  } else {
    const bin = join(home, "AppData", "Local", "agy", "bin");
    const launcher = join(bin, exe("agy"));
    let n = 0;
    engine = {
      cli: "agy", bin,
      version: () => read(launcher + ".version"),
      run: () => start(launcher),
      install: (next) => {
        mkdirSync(bin, { recursive: true });
        if (existsSync(launcher)) renameSync(launcher, `${launcher}.${Date.now()}${n++}.old`);
        writeExe(launcher);
        writeFileSync(launcher + ".version", next);
      },
    };
  }
  engine.install(version);
  return { kind, account, ...engine };
}
