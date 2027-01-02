// The native Windows Muse install layout: muse.cmd runs .muse-launcher.ps1,
// which runs muse-bin-<version>.exe named by .muse-version. The fake launcher
// runs `run` with node; the exe is a placeholder a test maps or leaves broken.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const museReleaseInfo = (version: string, channel = "muse-stable") =>
  JSON.stringify({
    channel,
    version,
    manifest_url: `https://lookaside.example/muse/${version}/manifest.json`,
    urgency: "none",
    notification_text: "",
    state: "public",
    min_version: null,
  });

/** What a launcher update leaves: a new exe name, and the version and release info naming it. */
export function museUpdate(dir: string, version: string): string {
  const exe = join(dir, `muse-bin-${version}.exe`);
  writeFileSync(exe, "not a real image");
  writeFileSync(join(dir, ".muse-version"), `${version}\n`);
  writeFileSync(join(dir, ".muse-release-info.json"), museReleaseInfo(version));
  return exe;
}

/** A stand-in for Meta's installer that acts as its launcher does: exit 0 and nothing installed while the number in the lock runs, or for 30 seconds after,
 * and the whole download held in memory, noted in .in-memory, unless its output is a console. Returns the command that runs it. */
export function museInstaller(dir: string, version: string): string {
  const script = join(dir, "..", "fake-install.ps1");
  writeFileSync(script, [
    `Set-Location '${dir}'`,
    "$lock = '.muse-update-lock'; $holder = Get-Content \"$lock/pid\" -ErrorAction Ignore",
    "$alive = $holder -and (Get-Process -Id $holder -ErrorAction Ignore)",
    "if (!$alive -and (Test-Path $lock) -and ([DateTime]::UtcNow - (Get-Item $lock).CreationTimeUtc).TotalSeconds -ge 30) { Remove-Item $lock -Recurse -Force }",
    "if (Test-Path $lock) { exit 0 }",
    "if ([Console]::IsOutputRedirected) { Set-Content .in-memory 1 }",
    "if (Test-Path .refuse) { [Console]::Error.WriteLine('muse: not enough space'); exit 4 }",
    `Set-Content .muse-version '${version}'`,
  ].join("\r\n"));
  return `powershell -NoProfile -ExecutionPolicy Bypass -File "${script}"`;
}

/** Run by node with the folder and a version: Meta's own hidden update, which holds the lock until its input ends. */
export const MUSE_HIDDEN_UPDATE = `
  const { mkdirSync, rmSync, writeFileSync } = require("node:fs"), [dir, version] = process.argv.slice(1), lock = dir + "/.muse-update-lock";
  mkdirSync(lock);
  writeFileSync(lock + "/pid", process.pid + "\\n");
  console.log("locked");
  process.stdin.resume().on("end", () => {
    writeFileSync(dir + "/.muse-version", version);
    rmSync(lock, { recursive: true });
  });
`;

export function fakeMuseInstall(dir: string, run: string, version = "1.4.18-R1.1"): { cli: string; exe: string } {
  writeFileSync(
    join(dir, "muse.cmd"),
    '@echo off\r\nsetlocal\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0.muse-launcher.ps1" %*\r\nexit /b %ERRORLEVEL%\r\n',
  );
  writeFileSync(join(dir, ".muse-launcher.ps1"), `& '${process.execPath}' '${run}' @args\r\nexit $LASTEXITCODE\r\n`);
  writeFileSync(join(dir, ".muse-channel"), "muse-stable\n");
  writeFileSync(join(dir, ".muse-update-checked-at"), `${Math.floor(Date.now() / 1000)}\n`);
  return { cli: join(dir, "muse.cmd"), exe: museUpdate(dir, version) };
}
