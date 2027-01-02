// PATH augmentation contract (issues #8, #12): a CLI living in a
// well-known install dir — or an nvm bin dir — must be findable even
// when the process itself started with a bare GUI PATH.
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testHome } from "./testing/test-home.ts";

import { augmentedPath, resetPathCache, resetPathCacheForTests, splitCliString, toWslPath, windowsKnownDirs } from "./env-path.ts";
import * as paths from "./env-path.ts";
import { resolveCli } from "./procs.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const posixIt = it.skipIf(process.platform === "win32");

describe("augmentedPath", () => {
  afterEach(() => {
    delete process.env.OMB_EXTRA_PATH;
    resetPathCacheForTests();
  });

  it("reuses the disk scan at boot and finds installs and removals in one refresh", async () => {
    const bin = join(testHome(), "cached-bin");
    mkdirSync(bin, { recursive: true });
    process.env.OMB_EXTRA_PATH = bin;
    const name = "first-send-cache-probe";
    const file = join(bin, name + (process.platform === "win32" ? ".CMD" : ""));
    writeFileSync(file, "fixture");
    const refresh = Reflect.get(paths, "refreshPathCache") as ((names: string[]) => Promise<void>) | undefined;
    resetPathCacheForTests();
    if (refresh) await refresh([name]);
    const saved = paths.findCliCandidates(name);
    expect(saved).toEqual([file]);
    rmSync(file);
    resetPathCacheForTests();
    expect(paths.findCliCandidates(name)).toEqual(saved);
    await refresh!([name]);
    expect(paths.findCliCandidates(name)).toEqual([]);
    writeFileSync(file, "installed again");
    await refresh!([name]);
    expect(paths.findCliCandidates(name)).toEqual(saved);
  });

  it("keeps the existing PATH entries first", () => {
    resetPathCacheForTests();
    const path = augmentedPath();
    const firstExisting = (process.env.PATH ?? "").split(delimiter).filter(Boolean)[0];
    // OMB_EXTRA_PATH is unset here, so the inherited PATH leads
    expect(path.split(delimiter)[0]).toBe(firstExisting);
  });

  it("prepends OMB_EXTRA_PATH and dedupes", () => {
    process.env.OMB_EXTRA_PATH = ["/tmp/omb-extra", "/tmp/omb-extra"].join(delimiter);
    resetPathCacheForTests();
    const parts = augmentedPath().split(delimiter);
    expect(parts[0]).toBe("/tmp/omb-extra");
    expect(parts.filter((p) => p === "/tmp/omb-extra")).toHaveLength(1);
  });

  posixIt("includes nvm bin dirs from the home dir, newest node first", () => {
    // setup.ts points homedir at a temp dir, so this is hermetic
    const nvm = join(testHome(), ".nvm", "versions", "node");
    mkdirSync(join(nvm, "v9.0.0", "bin"), { recursive: true });
    mkdirSync(join(nvm, "v24.2.0", "bin"), { recursive: true });
    resetPathCacheForTests();

    const parts = augmentedPath().split(delimiter);
    const v24 = parts.indexOf(join(nvm, "v24.2.0", "bin"));
    const v9 = parts.indexOf(join(nvm, "v9.0.0", "bin"));
    expect(v24).toBeGreaterThan(-1);
    expect(v9).toBeGreaterThan(-1);
    // numeric sort: v24 outranks v9 despite lexicographic order
    expect(v24).toBeLessThan(v9);
  });

  posixIt("includes a user npm prefix at ~/.npm-global/bin", () => {
    const npmGlobal = join(testHome(), ".npm-global", "bin");
    mkdirSync(npmGlobal, { recursive: true });
    resetPathCacheForTests();
    expect(augmentedPath().split(delimiter)).toContain(npmGlobal);
  });

  posixIt("makes a CLI in a known install dir spawnable despite a bare PATH", async () => {
    const bin = join(testHome(), ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, "omb-fake-cli");
    writeFileSync(fake, "#!/bin/sh\necho found-me\n");
    chmodSync(fake, 0o755);
    resetPathCacheForTests();

    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        "omb-fake-cli",
        [],
        // bare GUI-style PATH + our augmentation — the augmentation must win
        { env: { PATH: augmentedPath() }, windowsHide: true },
        (err, out) => (err ? reject(err) : resolve(out)),
      );
    });
    expect(stdout.trim()).toBe("found-me");
  });

  posixIt("finds every native installer's CLI installed after launch", async () => {
    resetPathCacheForTests();
    augmentedPath();
    // Names no host has installed, so a CLI already on this machine's PATH cannot be the first hit.
    const installs = [["wink-late-claude", ".local"], ["wink-late-codex", ".local"], ["wink-late-agy", ".local"], ["wink-late-muse", ".local"], ["wink-late-grok", ".grok"]] as const;
    const files = installs.map(([name, dir]) => join(testHome(), dir, "bin", name));
    for (const file of files) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "#!/bin/sh\n");
      chmodSync(file, 0o755);
    }
    await paths.refreshPathCache(installs.map(([name]) => name));
    expect(installs.map(([name]) => paths.findCliCandidates(name)[0])).toEqual(files);
  });

  posixIt("keeps the last login-shell PATH available during a rescan", async () => {
    const shell = join(testHome(), "fake-login-shell");
    const rcOnlyBin = join(testHome(), "rc-only", "bin");
    writeFileSync(shell, `#!/bin/sh\nprintf '__OMB_PATH__%s' '${rcOnlyBin}'\n`);
    chmodSync(shell, 0o755);

    const previousShell = process.env.SHELL;
    const previousVitest = process.env.VITEST;
    try {
      process.env.SHELL = shell;
      delete process.env.VITEST;
      resetPathCacheForTests();

      augmentedPath();
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin));

      resetPathCache();
      expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin);
    } finally {
      if (previousShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = previousShell;
      if (previousVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = previousVitest;
      resetPathCacheForTests();
    }
  });

  it("skips known dirs that do not exist", () => {
    resetPathCacheForTests();
    const parts = augmentedPath().split(delimiter);
    // temp home: .volta was never created, so it must not appear
    expect(parts).not.toContain(join(testHome(), ".volta", "bin"));
  });

  it.skipIf(process.platform !== "win32")("finds Antigravity installed after launch", () => {
    const previous = process.env.LOCALAPPDATA;
    const localAppData = mkdtempSync(join(tmpdir(), "omb-localappdata-"));
    try {
      process.env.LOCALAPPDATA = localAppData;
      const agyBin = join(localAppData, "agy", "bin");
      mkdirSync(agyBin, { recursive: true });
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toContain(agyBin);
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
      resetPathCacheForTests();
      rmSync(localAppData, { recursive: true, force: true });
    }
  });
});

describe("windowsKnownDirs", () => {
  it("leads with System32 so wsl.exe resolves under a GUI-launched PATH", () => {
    const dirs = windowsKnownDirs();
    expect(dirs.length).toBeGreaterThan(0);
    expect(dirs[0]).toMatch(/system32$/i);
  });

  it("finds Codex where its standalone installer puts it", () => {
    vi.stubEnv("LOCALAPPDATA", "C:\\Users\\tester\\AppData\\Local");
    try {
      expect(windowsKnownDirs()).toContain(join("C:\\Users\\tester\\AppData\\Local", "Programs", "OpenAI", "Codex", "bin"));
    } finally { vi.unstubAllEnvs(); }
  });
});

// Windows CLI resolution — spawn(cli) alone finds nothing on Windows (no
// PATHEXT in libuv, no #!, and a .cmd throws outright since Node's
// CVE-2024-27980 fix). Fixtures are the two real npm shim shapes.
const winOnly = describe.skipIf(process.platform !== "win32");

// the exact bytes npm writes for a CLI whose bin is a native binary
const EXE_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\pkg\\bin\\ombfake.exe"   %*
`;

// ...and for one whose bin is a node script (the "_prog" dance)
const JS_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\bin\\ombfake.js" %*
`;

const POWERSHELL_SHIM = `@echo off
"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0.muse-launcher.ps1" %*
`;

describe("resolveCli", () => {
  it.skipIf(process.platform === "win32")("is identity off Windows — the kernel already resolves PATH and #!", () => {
    expect(resolveCli("claude", ["-p", "hi"])).toEqual({ command: "claude", args: ["-p", "hi"] });
  });
});

winOnly("resolveCli (Windows)", () => {
  let dir: string;
  const onPath = () => {
    process.env.OMB_EXTRA_PATH = dir;
    resetPathCacheForTests();
  };
  const shimWith = (name: string, body: string, target: string, targetBody: string) => {
    writeFileSync(join(dir, name), body);
    mkdirSync(join(dir, "node_modules", "pkg", "bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "bin", target), targetBody);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-shim-"));
  });
  afterEach(async () => {
    delete process.env.OMB_EXTRA_PATH;
    resetPathCacheForTests();
    // These tests spawn the shims out of this directory; a just-exited one can
    // still be holding it for a beat after the call returns.
    await removeTempDir(dir);
  });

  it("parses an npm .cmd shim down to the .exe it wraps", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    onPath();
    expect(resolveCli("ombfake", ["-p", "hi"])).toEqual({
      command: join(dir, "node_modules", "pkg", "bin", "ombfake.exe"),
      args: ["-p", "hi"],
    });
  });

  it("runs a PowerShell launcher through powershell.exe without spawning the .cmd", () => {
    const script = ".muse-launcher.ps1";
    writeFileSync(join(dir, "muse.cmd"), POWERSHELL_SHIM);
    writeFileSync(join(dir, script), "Write-Output launcher");
    onPath();
    const resolved = resolveCli("muse", ["serve"]);
    expect(resolved.command.toLowerCase()).toMatch(/powershell\.exe$/);
    expect(resolved.args).toEqual([
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      join(dir, script),
      "serve",
    ]);
  });

  it("parses an npm .cmd shim down to `node <cli.js>`, never the shim's own node.exe", async () => {
    shimWith("ombfake.cmd", JS_SHIM, "ombfake.js", "console.log('js target ' + process.argv.slice(2).join(','));\n");
    onPath();
    const r = resolveCli("ombfake", ["-p", "hi"]);
    expect(r.args).toEqual([join(dir, "node_modules", "pkg", "bin", "ombfake.js"), "-p", "hi"]);
    expect(r.command.toLowerCase()).toMatch(/node\.exe$/);
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, { windowsHide: true }, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe("js target -p,hi");
  });

  it("runs a .js shim through the Node installed after launch, off PATH", () => {
    const previous = { PATH: process.env.PATH, ProgramFiles: process.env.ProgramFiles };
    const programFiles = mkdtempSync(join(tmpdir(), "omb-programfiles-"));
    try {
      shimWith("ombfake.cmd", JS_SHIM, "ombfake.js", "");
      mkdirSync(join(programFiles, "nodejs"));
      writeFileSync(join(programFiles, "nodejs", "node.exe"), "MZ-not-really");
      process.env.PATH = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
      process.env.ProgramFiles = programFiles;
      onPath();
      expect(resolveCli("ombfake", []).command).toBe(join(programFiles, "nodejs", "node.exe"));
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(programFiles, { recursive: true, force: true });
    }
  });

  it("finds Git installed after launch once the engines re-probe", () => {
    const previous = { PATH: process.env.PATH, ProgramFiles: process.env.ProgramFiles };
    const programFiles = mkdtempSync(join(tmpdir(), "omb-programfiles-"));
    try {
      process.env.PATH = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
      process.env.ProgramFiles = programFiles;
      resetPathCacheForTests();
      expect(paths.findCliCandidates("git")).toEqual([]);
      mkdirSync(join(programFiles, "Git", "cmd"), { recursive: true });
      writeFileSync(join(programFiles, "Git", "cmd", "git.exe"), "MZ-not-really");
      resetPathCache();
      expect(paths.findCliCandidates("git").map((file) => file.toLowerCase())).toEqual([join(programFiles, "Git", "cmd", "git.exe").toLowerCase()]);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(programFiles, { recursive: true, force: true });
    }
  });

  it("prefers the PATHEXT hit over the extensionless sibling npm installs beside it", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    writeFileSync(join(dir, "ombfake"), "#!/bin/sh\n# the POSIX shim — unrunnable here\n");
    onPath();
    expect(resolveCli("ombfake", []).command).toBe(join(dir, "node_modules", "pkg", "bin", "ombfake.exe"));
  });

  it("runs a #!node script through node — Windows has no shebang support", async () => {
    const script = join(dir, "ombfake-cli.ts");
    writeFileSync(script, "#!/usr/bin/env node\nconsole.log('shebang ' + process.argv.slice(2).join(','));\n");
    const r = resolveCli(script, ["a", "b"]);
    expect(r.command.toLowerCase()).toMatch(/node(\.exe)?$/);
    expect(r.args).toEqual([script, "a", "b"]);

    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, { windowsHide: true }, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe("shebang a,b");
  });

  it("never crosses the no-shell boundary for an unparseable shim", () => {
    const shim = join(dir, "ombfake.cmd");
    writeFileSync(shim, "@ECHO OFF\ncustom-launcher %*\n");
    onPath();
    const payload = JSON.stringify({
      mcpServers: {
        ogb: {
          command: "C:\\Program Files\\nodejs\\node.exe",
          args: ["a b", "%PATH%", "x&y|z", "q^r", "<in>out"],
          env: { TOK: 'he said "hi"' },
        },
      },
    });
    const resolved = resolveCli("ombfake", ["--mcp-config", payload]);
    expect(resolved.command.toLowerCase()).toBe(shim.toLowerCase());
    expect(resolved.args).toEqual(["--mcp-config", payload]);
  });

  it("hands an unknown CLI back untouched so spawn reports its own ENOENT", () => {
    onPath();
    expect(resolveCli("definitely-not-installed", ["-p"])).toEqual({
      command: "definitely-not-installed",
      args: ["-p"],
    });
  });
});

describe("splitCliString", () => {
  it("splits wrapper command + fixed args, honoring quotes", () => {
    expect(splitCliString("/usr/local/bin/ag claude agp")).toEqual(["/usr/local/bin/ag", "claude", "agp"]);
    expect(splitCliString('"/opt/my tools/cli" --flag with space')).toEqual(["/opt/my tools/cli", "--flag", "with", "space"]);
    expect(splitCliString("claude")).toEqual(["claude"]);
    expect(splitCliString("  ")).toEqual([]);
  });

  it("strips quotes from a lone quoted path — the spaced-path case", () => {
    // a user quoting a path with spaces pastes ONE token; the quotes must
    // not survive into the spawn, or every turn dies ENOENT on a filename
    // that literally contains quote characters
    expect(splitCliString('"/opt/my tools/claude"')).toEqual(["/opt/my tools/claude"]);
  });
});

describe("resolveCli with wrapper commands", () => {
  it("keeps an existing apostrophe path whole", () => {
    const root = mkdtempSync(join(tmpdir(), "cli-apostrophe-"));
    const bin = join(root, "O'Brien");
    mkdirSync(bin);
    const cli = join(bin, "claude.exe");
    writeFileSync(cli, "fixture");
    try {
      expect(paths.resolveCliSpawn(cli, ["--help"])).toEqual({ command: cli, args: ["--help"] });
      expect(paths.resolveCliSpawn(`"${cli}" fixed`, ["--help"])).toEqual({ command: cli, args: ["fixed", "--help"] });
      expect(paths.resolveCliSpawn("audit-missing-cli", ["--help"])).toEqual({ command: "audit-missing-cli", args: ["--help"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  posixIt("puts wrapper subcommands BEFORE invocation args", () => {
    const resolved = resolveCli("/usr/local/bin/ag claude agp", ["--help"]);
    expect(resolved.command).toBe("/usr/local/bin/ag");
    expect(resolved.args).toEqual(["claude", "agp", "--help"]);
  });

  posixIt("strips quotes from a single-token quoted path", () => {
    expect(resolveCli('"/opt/my tools/claude"', ["--help"])).toEqual({
      command: "/opt/my tools/claude",
      args: ["--help"],
    });
  });

  posixIt("keeps an EXISTING unquoted spaced path whole — what the candidates list emits", () => {
    const bin = join(testHome(), ".local", "bin");
    mkdirSync(bin, { recursive: true });
    // simulate "/Applications/My Tools/claude": a real file at a spaced path
    const spacedDir = join(bin, "omb space dir");
    mkdirSync(spacedDir, { recursive: true });
    const spaced = join(spacedDir, "myclaude");
    writeFileSync(spaced, "#!/bin/sh\n");
    expect(resolveCli(spaced, ["--version"])).toEqual({
      command: spaced,
      args: ["--version"],
    });
    // a NONEXISTENT spaced string still splits (wrapper interpretation)
    expect(resolveCli(join(spacedDir, "nope two words"), ["--version"])).toEqual({
      command: join(bin, "omb"),
      args: ["space", "dir/nope", "two", "words", "--version"],
    });
  });
});

describe("toWslPath", () => {
  it("maps drive-letter paths onto the WSL mount", () => {
    expect(toWslPath("C:\\Users\\ed\\proj")).toBe("/mnt/c/Users/ed/proj");
    expect(toWslPath("D:/data")).toBe("/mnt/d/data");
    expect(toWslPath("c:\\lower")).toBe("/mnt/c/lower");
  });

  it("strips wsl$ distro paths to the distro filesystem root", () => {
    expect(toWslPath("\\\\wsl$\\Ubuntu\\home\\ed")).toBe("/home/ed");
    expect(toWslPath("\\\\WSL$\\Ubuntu\\home\\ed")).toBe("/home/ed");
    expect(toWslPath("\\\\wsl$\\Ubuntu")).toBe("/");
    expect(toWslPath("\\\\wsl$\\")).toBe("\\\\wsl$\\");
  });

  it("strips wsl.localhost distro paths the same way", () => {
    expect(toWslPath("\\\\wsl.localhost\\Ubuntu\\home\\ed")).toBe("/home/ed");
    expect(toWslPath("\\\\WSL.LOCALHOST\\Ubuntu\\home\\ed")).toBe("/home/ed");
    expect(toWslPath("\\\\wsl.localhost\\Ubuntu")).toBe("/");
    expect(toWslPath("\\\\wsl.localhost\\")).toBe("\\\\wsl.localhost\\");
  });

  it("leaves POSIX and drive-relative values alone", () => {
    expect(toWslPath("/home/ed/proj")).toBe("/home/ed/proj");
    expect(toWslPath("C:proj")).toBe("C:proj");
    expect(toWslPath("")).toBe("");
  });
});
