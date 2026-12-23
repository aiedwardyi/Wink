import { execFile, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { translate } from "./i18n.mjs";
import { buildInstallScript, createMacInstallLauncher, openBlankTerminal, openInstallTerminal, openSignInTerminal } from "./terminal-launch.mjs";

const tempDir = mkdtempSync(join(tmpdir(), "wink-install-test-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));
const written = (call) => readFileSync(call.args.at(-1), "utf8");

describe("install PATH refresh", () => {
  it("merges registry paths with the inherited session PATH before checking npm", () => {
    const script = buildInstallScript({ command: "npm install -g official", needsNode: true }, "win32");
    const refreshes = script.split("\n").filter((line) => line.startsWith("$env:Path="));
    expect(refreshes).toHaveLength(3);
    for (const refresh of refreshes) {
      expect(refresh).toContain("[Environment]::GetEnvironmentVariable('Path', 'Machine')");
      expect(refresh).toContain("[Environment]::GetEnvironmentVariable('Path', 'User')");
      expect(refresh.slice("$env:Path=".length)).toMatch(/\$env:Path\b/);
    }
    expect(script.indexOf(refreshes[0])).toBeLessThan(script.indexOf("Get-Command npm"));
  });
});

describe("install Git step", () => {
  const claude = { driverKind: "claudeAgent", command: "irm https://claude.ai/install.ps1 | iex", signInCommand: "claude auth login" };
  const where = (hasGit) => ({ pathEnv: "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd", pathExt: ".EXE", existsSync: (file) => hasGit && file.toLowerCase().endsWith("git.exe"), tempDir });
  const opened = async (install, hasGit) => {
    const fake = launcher(["spawn"]);
    expect(await openInstallTerminal(install, "win32", fake.run, where(hasGit))).toBe(true);
    return written(fake.calls[0]);
  };

  it.each([["claudeAgent"], ["codex"]])("installs Git with %s only when git is not on PATH", async (driverKind) => {
    expect(await opened({ ...claude, driverKind }, false)).toContain("winget install -e --id Git.Git --source winget --accept-source-agreements --accept-package-agreements");
    expect(await opened({ ...claude, driverKind }, true)).not.toContain("Git.Git");
  });

  it("leaves engines that never touch a repo without the Git step", async () => {
    expect(await opened({ ...claude, driverKind: "grokAgent" }, false)).not.toContain("Git.Git");
  });

  it("installs Git before the engine, refreshes PATH after it, and keeps going when it fails", () => {
    const lines = buildInstallScript({ ...claude, needsGit: true }, "win32").split("\n");
    const winget = lines.findIndex((line) => line.includes("Git.Git"));
    expect(lines.slice(winget - 2, winget)).toEqual(["if (-not (Get-Command git -ErrorAction SilentlyContinue)) {", "do {"]);
    expect(lines[winget + 3]).toMatch(/^\$env:Path=.*GetEnvironmentVariable\('Path', 'Machine'\)/);
    expect(winget).toBeLessThan(lines.findIndex((line) => line.includes("-EncodedCommand")));
  });

  it("says plainly that Git was skipped and asks again on G in the same window", () => {
    const lines = buildInstallScript({ ...claude, needsGit: true }, "win32").split("\n");
    const winget = lines.findIndex((line) => line.includes("Git.Git"));
    expect(lines[winget + 1]).toBe(`if (-not $git) { Write-Host "Git wasn't installed. Chat works fine without it; it's only needed for coding projects. Press G to try again." }`);
    expect(lines[winget + 2]).toBe("} while (-not $git -and $(try { [Console]::ReadKey($true).Key -eq 'G' } catch { $false }))");
    expect(buildInstallScript({ ...claude, needsGit: true, locale: "ko" }, "win32")).toContain("Git은 설치하지 않았어요. 채팅은 Git 없이도 잘 돼요.");
  });
});

describe("install window language", () => {
  const claude = { driverKind: "claudeAgent", command: "irm https://claude.ai/install.ps1 | iex", signInCommand: "claude auth login" };
  const said = (script) => script.split("\n").flatMap((line) => [...line.matchAll(/Write-Host ["']([^"']+)["']/g)].map((match) => match[1]));

  it("speaks Korean in the Windows window the launcher opens", async () => {
    const fake = launcher(["spawn"]);
    expect(await openInstallTerminal({ ...claude, command: "npm install -g official", needsNode: true, locale: "ko" }, "win32", fake.run, { pathEnv: "", tempDir })).toBe(true);
    expect(said(written(fake.calls[0]))).toEqual([
      "Claude Code 설치 중이에요. 먼저 Git이 필요해서 관리자 확인 창이 한 번 뜨고, 5분 정도 걸려요...",
      "Git은 설치하지 않았어요. 채팅은 Git 없이도 잘 돼요. 코딩 프로젝트에만 필요해요. 다시 하려면 G를 누르세요.",
      "Wink에 필요한 도우미(Node.js)가 설치되지 않았어요. https://nodejs.org 에서 받은 뒤 Wink에서 다시 해 보세요.",
      "저장 공간이 가득 찼어요. 공간을 비운 뒤 다시 시도해 주세요. Wink 설정 > 저장 공간",
      "설치가 끝나지 않았어요. Wink에서 다시 해 볼 수 있어요. 무슨 일이 있었는지는 위 내용에 있어요.",
      "완료: Wink가 $winkDir 폴더를 PATH에 추가했어요.",
    ]);
  });

  it.each([
    ["Claude Code", "claudeAgent", "en", "Installing Claude Code. It needs Git first: one admin popup, about 5 minutes..."],
    ["Claude Code", "claudeAgent", "ko", "Claude Code 설치 중이에요. 먼저 Git이 필요해서 관리자 확인 창이 한 번 뜨고, 5분 정도 걸려요..."],
    ["Codex", "codex", "en", "Installing Codex. It needs Git first: one admin popup, about 5 minutes..."],
    ["Codex", "codex", "ko", "Codex 설치 중이에요. 먼저 Git이 필요해서 관리자 확인 창이 한 번 뜨고, 5분 정도 걸려요..."],
  ])("says up front when %s (%s, %s) needs Git", async (name, driverKind, locale, line) => {
    const opened = async (hasGit) => {
      const fake = launcher(["spawn"]);
      const where = { pathEnv: "C:\\Program Files\\Git\\cmd", pathExt: ".EXE", existsSync: (file) => hasGit && file.toLowerCase().endsWith("git.exe"), tempDir };
      expect(await openInstallTerminal({ ...claude, driverKind, locale }, "win32", fake.run, where)).toBe(true);
      return said(written(fake.calls[0]))[0];
    };
    expect(await opened(true)).toBe(translate(locale, "install.installing", { name }));
    expect(await opened(false)).toBe(line);
  });

  it.each([["en"], ["ko"]])("keeps every %s install line safe inside the quotes it is written in", (locale) => {
    const keys = [...new Set(readFileSync(new URL("./i18n.mjs", import.meta.url), "utf8").match(/"install\.\w+"/g))].map((key) => key.slice(1, -1));
    expect(keys.length).toBeGreaterThan(5);
    for (const key of keys) expect(translate(locale, key), key).not.toMatch(/["`$]/);
    // The first line is single-quoted: Write-Host '...' on Windows, echo '...' on macOS.
    for (const key of ["install.installing", "install.installingWithGit", "install.theEngine"]) expect(translate(locale, key), key).not.toContain("'");
  });

  it("keeps English when no language is given", () => {
    expect(said(buildInstallScript(claude, "win32"))[0]).toBe("Installing Claude Code. This can take 1-2 minutes...");
    expect(buildInstallScript({ ...claude, locale: "ko" }, "darwin").split("\n")[0]).toBe("echo 'Claude Code 설치 중이에요. 1~2분 정도 걸릴 수 있어요...'");
  });
});

describe("sign-in right after an install", () => {
  const engines = ["claudeAgent", "codex", "antigravityAgent", "grokAgent", "museAgent"];
  const signedIn = async (driverKind, platform) => {
    const fake = launcher(["spawn"]);
    expect(await openSignInTerminal({ driverKind, command: "engine login" }, platform, fake.run)).toBe(true);
    return fake.calls[0].args;
  };

  it.each(engines)("finds %s on Windows the way the install window does", async (driverKind) => {
    const lines = buildInstallScript({ driverKind, command: "install", signInCommand: "engine login" }, "win32").split("\n");
    const decode = (base64) => Buffer.from(base64, "base64").toString("utf16le");
    const signIn = lines.findLastIndex((line) => line.includes("-EncodedCommand"));
    expect(decode((await signedIn(driverKind, "win32")).at(-1))).toBe(`${lines[signIn - 1]}\n${decode(lines[signIn].split(" ").at(-1))}`);
  });

  it.each(engines)("finds %s on macOS the way the install window does", async (driverKind) => {
    const afterInstall = buildInstallScript({ driverKind, command: "install", signInCommand: "engine login" }, "darwin").split("\n) && ")[1].replace(/ && exit$/, "");
    expect((await signedIn(driverKind, "darwin")).join("\n")).toContain(`do script ${JSON.stringify(afterInstall)}`);
  });
});

describe("install window after the engine installs", () => {
  const engines = [["claudeAgent", "Join-Path $HOME '.local\\bin'"], ["codex", "Join-Path $env:LOCALAPPDATA 'Programs\\OpenAI\\Codex\\bin'"],
    ["antigravityAgent", "Join-Path $env:LOCALAPPDATA 'agy\\bin'"], ["grokAgent", "Join-Path $HOME '.grok\\bin'"], ["museAgent", "Join-Path $env:LOCALAPPDATA 'Programs\\muse'"]];
  const script = (driverKind, extra = {}) => buildInstallScript({ driverKind, command: "install", signInCommand: "engine login", ...extra }, "win32").split("\n");

  it.each(engines)("puts %s's folder on the user PATH after the install and before sign-in", (driverKind, dir) => {
    const lines = script(driverKind);
    const at = lines.indexOf(`$winkDir = ${dir}`);
    const done = lines.findIndex((line) => line.includes("Done: Wink added $winkDir to your PATH."));
    expect(at).toBeGreaterThan(lines.findIndex((line) => line.startsWith("if ($LASTEXITCODE -ne 0)")));
    expect(done).toBe(at + 1);
    expect(lines[done]).toBe('try { if ((Test-Path -LiteralPath $winkDir) -and (Add-WinkUserPath $winkDir $winkUserPath)) { Write-Host "Done: Wink added $winkDir to your PATH." } } catch {}');
    expect(done).toBeLessThan(lines.findLastIndex((line) => line.startsWith("$env:Path=")));
    expect(done).toBeLessThan(lines.findLastIndex((line) => line.includes("-EncodedCommand")));
  });

  it("installer child for claudeAgent has ~/.local/bin on PATH", () => {
    const child = (driverKind) => Buffer.from(script(driverKind).find((line) => line.startsWith("powershell.exe") && line.includes("-EncodedCommand")).split(" ").pop(), "base64").toString("utf16le");
    expect(child("claudeAgent")).toBe("$ErrorActionPreference='Stop'\n$env:Path=(Join-Path $HOME '.local/bin')+';'+$env:Path; install");
    expect(child("grokAgent")).toBe("$ErrorActionPreference='Stop'\ninstall");
  });

  it("says the PATH line in Korean", () => {
    expect(script("grokAgent", { locale: "ko" })).toContain('try { if ((Test-Path -LiteralPath $winkDir) -and (Add-WinkUserPath $winkDir $winkUserPath)) { Write-Host "완료: Wink가 $winkDir 폴더를 PATH에 추가했어요." } } catch {}');
  });

  it("writes the registry as REG_EXPAND_SZ and tells new terminals", () => {
    const text = script("claudeAgent").join("\n");
    expect(text).toContain("GetValue('Path', '', 'DoNotExpandEnvironmentNames')");
    expect(text).toContain("$kind = 'ExpandString'; try { $kind = $key.GetValueKind('Path') } catch {}");
    expect(text).toMatch(/SendMessageTimeout\(\[IntPtr\]0xffff, 0x1a, .*'Environment'/);
    expect(text).not.toMatch(/SetEnvironmentVariable|setx/i);
  });

});

describe("install window closes itself once the install worked", () => {
  const engines = ["claudeAgent", "codex", "antigravityAgent", "grokAgent", "museAgent"];
  const signIns = [["with", "engine login"], ["without", undefined]];

  it.each(engines.flatMap((driverKind) => signIns.map(([label, signInCommand]) => [driverKind, label, signInCommand])))("%s, %s a sign-in, ends the Windows window only after every step passed", (driverKind, _label, signInCommand) => {
    const lines = buildInstallScript({ driverKind, command: "install", needsNode: true, needsGit: true, signInCommand }, "win32").split("\n");
    // -NoExit keeps the window after the script, and a plain `exit` only leaves the script.
    expect(lines.at(-1)).toBe("[System.Environment]::Exit(0)");
    expect(lines.filter((line) => line.includes("Exit("))).toHaveLength(1);
    const steps = lines.filter((line) => line.startsWith("powershell.exe"));
    expect(steps).toHaveLength(signInCommand ? 2 : 1);
    // Each step's failure returns before the close, which leaves the window open on its error.
    const install = lines.indexOf(steps[0]);
    expect(lines[install + 1]).toBe("} *>&1 | ForEach-Object {");
    expect(lines[install + 4]).toBe("if ($LASTEXITCODE -ne 0) {");
    expect(lines.findIndex((line) => /^if \(\$LASTEXITCODE -ne 0\) \{ Write-Host "Installing didn't finish\..*"; return \}$/.test(line))).toBeGreaterThan(install);
    if (signInCommand) expect(lines[lines.indexOf(steps[1]) + 1]).toBe("if ($LASTEXITCODE -ne 0) { return }");
  });

  it("keeps the window open on failure, and the file it opens ends by closing it", async () => {
    const fake = launcher(["spawn"]);
    expect(await openInstallTerminal({ driverKind: "codex", command: "install", signInCommand: "engine login" }, "win32", fake.run, { pathEnv: "", tempDir })).toBe(true);
    expect(fake.calls[0].args).toContain("-NoExit");
    expect(written(fake.calls[0]).trimEnd().split("\n").at(-1)).toBe("[System.Environment]::Exit(0)");
  });

  it.each(engines.flatMap((driverKind) => signIns.map(([label, signInCommand]) => [driverKind, label, signInCommand])))("%s, %s a sign-in, exits the macOS shell only when everything succeeded", (driverKind, _label, signInCommand) => {
    const script = buildInstallScript({ driverKind, command: "a\nb", signInCommand }, "darwin");
    expect(script).toMatch(/\nset -o pipefail\noutput=\$\( \(\na\nb\n\) 2>&1 \| while /);
    expect(script).toMatch(/\ndone \)\nresult=\$\?/);
    expect(script).toMatch(/\nwink_install 3>&1\n\).* && exit$/);
    expect(script.match(/\bexit\b/g)).toHaveLength(1);
  });
});

describe("install done signal", () => {
  it("cleans up without reporting completion when the shell cannot open the install window", async () => {
    const fake = launcher(["refused"]);
    const onDone = vi.fn();
    expect(await openInstallTerminal({ command: "install" }, "win32", fake.run, { tempDir, onDone })).toBe(false);
    expect(existsSync(fake.calls[0].args.at(-1))).toBe(false);
    expect(onDone).not.toHaveBeenCalled();
  });

  if (process.platform === "win32") it("tracks the PowerShell window through a close before the marker", async () => {
    const dir = mkdtempSync(join(tempDir, "hidden window "));
    const cli = join(dir, "installed.cmd");
    const run = (file, args, options) => {
      expect(file).toBe("powershell.exe");
      expect(options.windowsHide).toBe(true);
      const script = args.at(-1);
      const text = readFileSync(script, "utf8");
      expect(text).toContain("Start-Process -PassThru");
      writeFileSync(script, text.replace("Start-Process -PassThru", "Start-Process -WindowStyle Hidden -PassThru")
        .replace("New-Item -ItemType File", "[Environment]::Exit(7)\nNew-Item -ItemType File"));
      return execFile(file, args, { windowsHide: true, env: { ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, TEMP: dir, TEST_CLI: cli } });
    };
    const { promise, resolve } = Promise.withResolvers();
    const opened = await openInstallTerminal({ command: "Set-Content -LiteralPath $env:TEST_CLI -Value stub; exit 0" },
      "win32", run, { tempDir: dir, onDone: () => resolve(existsSync(cli)) });
    expect(opened).toBe(true);
    expect(await promise).toBe(true);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".done") || name.endsWith(".ps1"))).toEqual([]);
  });

  it("reports completion once even when PowerShell still holds the marker open", async () => {
    const fake = launcher(["spawn"]);
    const onDone = vi.fn();
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    const watch = vi.spyOn(fs, "watch").mockReturnValue(watcher);
    const remove = vi.spyOn(fs, "rmSync").mockImplementation(() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
    syncBuiltinESMExports();
    try {
      expect(await openInstallTerminal({ command: "install" }, "win32", fake.run, { tempDir, onDone })).toBe(true);
      const name = basename(written(fake.calls[0]).match(/New-Item -ItemType File -Path '([^']+)'/)[1]);
      const change = watch.mock.calls[0][1];
      expect(() => change("rename", name)).not.toThrow();
      change("change", name);
      fake.close();
      await Promise.resolve();
      expect(remove).toHaveBeenCalledExactlyOnceWith(join(tempDir, name), { force: true });
      expect(watcher.close).toHaveBeenCalledOnce();
      expect(onDone).toHaveBeenCalledOnce();
    } finally {
      remove.mockRestore();
      watch.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("writes the done marker only when asked, just before the window closes", () => {
    const doneFile = join(tempDir, "engine.done");
    const lines = buildInstallScript({ driverKind: "claudeAgent", command: "install" }, "win32", undefined, doneFile).split("\n");
    expect(lines.at(-1)).toBe("[System.Environment]::Exit(0)");
    expect(lines.at(-2)).toContain(`New-Item -ItemType File -Path '${doneFile}'`);
    expect(buildInstallScript({ driverKind: "claudeAgent", command: "install" }, "win32").split("\n").at(-2)).not.toContain("New-Item");
  });

  it("calls onDone when the installer writes its done marker, and removes the marker", async () => {
    const fake = launcher(["spawn"]);
    const onDone = vi.fn();
    expect(await openInstallTerminal({ driverKind: "codex", command: "install" }, "win32", fake.run, { pathEnv: "", tempDir, onDone })).toBe(true);
    const doneFile = written(fake.calls[0]).match(/New-Item -ItemType File -Path '([^']+)'/)?.[1];
    expect(doneFile).toBeDefined();
    writeFileSync(doneFile, "");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1), { timeout: 5000, interval: 20 });
    expect(existsSync(doneFile)).toBe(false);
  });
});

function launcher(outcomes) {
  const calls = [];
  let child;
  const run = (executable, args, options) => {
    calls.push({ executable, args, options });
    child = new EventEmitter();
    if (executable === "powershell.exe") child.stdout = new EventEmitter();
    child.unref = () => {};
    const outcome = outcomes.shift() ?? "spawn";
    queueMicrotask(() => {
      if (outcome === "throw") child.emit("error", new Error("missing terminal"));
      else {
        child.emit("spawn");
        if (child.stdout && outcome === "refused") child.emit("close", 1);
        else if (child.stdout) child.stdout.emit("data", Buffer.from("1"));
        else child.emit("exit", 0, null);
      }
    });
    return child;
  };
  return { calls, run, close: () => child.emit("close", 0) };
}

describe("blank terminal launcher", () => {
  it("runs the trusted sign-in in a visible Windows PowerShell and disables agy updates", async () => {
    const fake = launcher(["spawn"]);
    expect(await openSignInTerminal({ driverKind: "antigravityAgent", command: "agy" }, "win32", fake.run)).toBe(true);
    const call = fake.calls[0];
    expect(call.executable).toBe("cmd.exe");
    expect(call.args.slice(0, 8)).toEqual(["/c", "start", "", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit"]);
    expect(call.args).toContain("-NoExit");
    expect(call.args).toContain("-EncodedCommand");
    expect(Buffer.from(call.args.at(-1), "base64").toString("utf16le")).toMatch(/\n\$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy$/);
  });

  it("runs macOS sign-in via Terminal without reading credentials", async () => {
    const fake = launcher(["spawn"]);
    expect(await openSignInTerminal({ driverKind: "antigravityAgent", command: "agy" }, "darwin", fake.run)).toBe(true);
    expect(fake.calls[0].args.join(" ")).toContain('&& AGY_CLI_DISABLE_AUTO_UPDATE=true agy"');
  });

  it("disables Muse auto-updates in Windows sign-in terminals only", async () => {
    const win = launcher(["spawn"]);
    expect(await openSignInTerminal({ driverKind: "museAgent", command: "muse login" }, "win32", win.run)).toBe(true);
    expect(Buffer.from(win.calls[0].args.at(-1), "base64").toString("utf16le")).toMatch(/\n\$env:MUSE_NO_AUTO_UPDATE='1'; muse login$/);
    const mac = launcher(["spawn"]);
    expect(await openSignInTerminal({ driverKind: "museAgent", command: "muse login" }, "darwin", mac.run)).toBe(true);
    expect(mac.calls[0].args.join(" ")).toContain('&& muse login"');
    expect(mac.calls[0].args.join(" ")).not.toContain("MUSE_NO_AUTO_UPDATE");
    const linux = launcher([]);
    expect(await openSignInTerminal({ driverKind: "museAgent", command: "muse login" }, "linux", linux.run)).toBe(false);
    const installLines = buildInstallScript({ driverKind: "museAgent", command: "install", signInCommand: "muse login" }, "win32").split("\n");
    const encoded = installLines.filter((line) => line.includes("-EncodedCommand")).map((line) => Buffer.from(line.split(" ").at(-1), "base64").toString("utf16le"));
    expect(encoded[0]).not.toContain("MUSE_NO_AUTO_UPDATE");
    expect(encoded[1]).toBe("$env:MUSE_NO_AUTO_UPDATE='1'; muse login");
  });

  it.each([
    ["sign-in", (run) => openSignInTerminal({ driverKind: "antigravityAgent", command: "agy" }, "darwin", run)],
    ["install", (run) => openInstallTerminal({ command: "curl -fsSL https://antigravity.google/install.sh | bash", signInCommand: "agy", driverKind: "antigravityAgent" }, "darwin", run)],
  ])("opens the macOS %s Terminal big enough for agy's code box", async (_, open) => {
    const fake = launcher(["spawn"]);
    expect(await open(fake.run)).toBe(true);
    const script = fake.calls[0].args.filter((_, index) => index % 2).join("\n");
    const size = (what) => Number(script.match(new RegExp(`set number of ${what} of (\\w+) to (\\d+)`))?.[2] ?? 0);
    expect(script).toMatch(/set (\w+) to do script "[^\n]*agy/);
    expect([size("columns") >= 100, size("rows") >= 34]).toEqual([true, true]);
  });

  it("keeps unsupported Linux sign-in on the copy path", async () => {
    const fake = launcher([]);
    expect(await openSignInTerminal({ driverKind: "codex", command: "codex login" }, "linux", fake.run)).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it("opens Terminal on macOS without a command argument", async () => {
    const fake = launcher(["spawn"]);
    await expect(openBlankTerminal("darwin", fake.run)).resolves.toBe(true);
    expect(fake.calls).toEqual([
      {
        executable: "osascript",
        args: ["-e", 'tell application "Terminal" to activate'],
        options: undefined,
      },
    ]);
  });

  it("opens a visible window on Windows through start, without a profile", async () => {
    const fake = launcher(["spawn"]);
    const deps = { pathEnv: "", pathExt: ".EXE", existsSync: () => false };
    await expect(openBlankTerminal("win32", fake.run, deps)).resolves.toBe(true);
    expect(fake.calls).toEqual([
      {
        executable: "cmd.exe",
        args: ["/c", "start", "", "powershell.exe", "-NoProfile", "-NoExit"],
        options: { windowsHide: true },
      },
    ]);
  });

  it("prefers pwsh on Windows when it is on PATH, still profile-free", async () => {
    const fake = launcher(["spawn"]);
    const deps = {
      pathEnv: "C:\\Windows\\System32;C:\\Program Files\\PowerShell\\7",
      pathExt: ".COM;.EXE",
      existsSync: (candidate) => candidate.toLowerCase().endsWith("pwsh.exe"),
    };
    await expect(openBlankTerminal("win32", fake.run, deps)).resolves.toBe(true);
    expect(fake.calls).toEqual([
      {
        executable: "cmd.exe",
        args: ["/c", "start", "", "pwsh", "-NoProfile", "-NoExit"],
        options: { windowsHide: true },
      },
    ]);
  });

  it("never passes installer text to the Windows shell", async () => {
    const fake = launcher(["spawn"]);
    const deps = { pathEnv: "", pathExt: ".EXE", existsSync: () => false };
    await openBlankTerminal("win32", fake.run, deps);
    const argv = [fake.calls[0].executable, ...fake.calls[0].args].join(" ");
    for (const needle of ["curl", "install.sh", "http", "bash", "|"]) {
      expect(argv).not.toContain(needle);
    }
  });

  it("tries the next Linux terminal after an asynchronous launch error", async () => {
    const fake = launcher(["throw", "spawn"]);
    await expect(openBlankTerminal("linux", fake.run)).resolves.toBe(true);
    expect(fake.calls.map((call) => call.executable)).toEqual([
      "x-terminal-emulator",
      "gnome-terminal",
    ]);
    expect(fake.calls.every((call) => call.args.length === 0)).toBe(true);
  });

  it("returns false when no Linux terminal launches", async () => {
    const fake = launcher(["throw", "throw", "throw", "throw"]);
    await expect(openBlankTerminal("linux", fake.run)).resolves.toBe(false);
  });

  it("returns false when the launcher throws synchronously", async () => {
    const run = () => {
      throw new Error("launch failed");
    };
    await expect(openBlankTerminal("darwin", run)).resolves.toBe(false);
  });
});

describe("macOS install and the login shell", () => {
  const bash = process.platform === "win32" ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe") : "/bin/bash";
  const typed = (args) => JSON.parse(args.map((arg) => arg.match(/do script ("(?!").*")(?: in terminalTab)?$/)?.[1]).find(Boolean));
  const viaTerminal = async (install, shell) => {
    const fake = launcher(["spawn"]);
    expect(await openInstallTerminal(install, "darwin", fake.run, { tempDir, shell })).toBe(true);
    return typed(fake.calls[0].args);
  };
  const viaLauncher = async (install, shell) => {
    const calls = [];
    const run = (_file, args, _options, done) => { calls.push(args); done(null, "/dev/ttys001|123 Mon"); };
    expect(await createMacInstallLauncher(run, { shell, tempDir })(install, "fixture")).toBe(true);
    return typed(calls[0]);
  };
  const scriptFile = (command) => command.match(/^\/bin\/zsh '([^']+)' && exit$/)?.[1];

  it.each([["one window", viaTerminal], ["tracked tab", viaLauncher]])("types only a zsh call into fish, with the script in a file (%s)", async (_, open) => {
    for (const shell of ["/opt/homebrew/bin/fish", "/usr/local/bin/fish"]) {
      const command = await open({ driverKind: "codex", command: "echo official", signInCommand: "codex login" }, shell);
      expect(scriptFile(command), command).toBeDefined();
      expect(readFileSync(scriptFile(command), "utf8")).toContain("echo official\n");
    }
  });

  it.each([["one window", viaTerminal], ["tracked tab", viaLauncher]])("types the script itself into zsh and bash (%s)", async (_, open) => {
    for (const shell of ["/bin/zsh", "/bin/bash", "/opt/homebrew/bin/bash", null]) {
      const command = await open({ driverKind: "codex", command: "echo official" }, shell);
      expect(command).toMatch(/^echo '[^']+'\n\(/);
      expect(command).toMatch(/ && exit$/);
      expect(command).not.toContain("/bin/zsh");
    }
  });

  it.runIf(existsSync(bash))("closes the window on success, keeps it on failure, and leaves no script behind", async () => {
    for (const [command, open] of [["echo installed", false], ["(exit 7)", true]]) {
      const line = await viaLauncher({ driverKind: "codex", command }, "/usr/local/bin/fish");
      const file = scriptFile(line);
      expect(file, line).toBeDefined();
      const result = spawnSync(bash, ["-c", `${line.replace("/bin/zsh", () => `'${bash}'`)}\necho still-open:$?`], {
        encoding: "utf8", windowsHide: true, timeout: 30000, env: { ...process.env, PATH: process.platform === "win32" ? join(bash, "..") : "/usr/bin:/bin" },
      });
      expect(result.stdout.includes("installed"), result.stderr).toBe(!open);
      expect(result.stdout.includes("still-open:7"), result.stderr).toBe(open);
      expect(existsSync(file)).toBe(false);
    }
  });
});
