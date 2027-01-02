import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { userPathLines } from "../electron/user-path.mjs";
import { providerVersion } from "../shared/provider-update.ts";
import { withKnownWindowsDirs } from "../shared/windows-path.mjs";
import { findCliCandidates, resetCliPath, resetPathCacheForTests } from "./env-path.ts";
import { GIT_BESIDE, GIT_INSTALL, removeHalf } from "./provider-updates.ts";
import { testHome } from "./testing/test-home.ts";

// Stands in for the network and for Git's own unpacker: nothing is downloaded or installed.
function run(name: string, { install = GIT_INSTALL, digest = "'sha256:' + (Get-FileHash $made).Hash.ToLower()", rest = "", unpack = "" } = {}) {
  const root = join(testHome(), `git-install-${name}-${Date.now()}`);
  mkdirSync(join(root, "temp"), { recursive: true });
  const made = join(root, "made");
  writeFileSync(made, "made up");
  const script = `$ErrorActionPreference = 'Stop'; $made = '${made}'
function Invoke-RestMethod { ${rest}; @{ assets = @(@{ name = 'Git-2.0.0-64-bit.exe' }, @{ name = "PortableGit-2.0.0-$arch.7z.exe"; browser_download_url = 'https://made.up/git'; digest = ${digest} }) | ForEach-Object { [pscustomobject]$_ } } }
function Invoke-WebRequest($Uri, $OutFile, [switch]$UseBasicParsing) { Copy-Item $made $OutFile }
function Start-Process($FilePath, $ArgumentList, $WindowStyle, [switch]$Wait, [switch]$PassThru) {
  Set-Content '${join(root, "started")}' "$WindowStyle $ArgumentList"
  $null = New-Item -ItemType Directory "$new\\cmd"; Copy-Item $env:SystemRoot\\System32\\hostname.exe "$new\\cmd\\git.exe"
  ${unpack}; @{ ExitCode = 0 }
}
${install}`;
  const go = () => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, LOCALAPPDATA: root, TEMP: join(root, "temp"), WINK_INSTALL: "made-up-id" },
  });
  return { root, go, git: join(root, "Programs", "Git", "cmd", "git.exe") };
}

describe.runIf(process.platform === "win32")("Git beside a first install", () => {
  it("unpacks the latest release for one user, hidden, and bots find it without a restart", () => {
    const { root, go, git } = run("whole");
    try {
      const done = go();
      expect(done.stderr).toBe("");
      expect(done.status).toBe(0);
      expect(done.stdout.split(/\r?\n/).filter((line) => line.startsWith(">"))).toEqual([
        "> Invoke-RestMethod https://api.github.com/repos/git-for-windows/git/releases/latest",
        "> Invoke-WebRequest https://made.up/git",
        expect.stringMatching(/^> PortableGit-2\.0\.0-(64-bit|arm64)\.7z\.exe -y -o.*Git-new-made-up-id$/),
      ]);
      expect(readFileSync(join(root, "started"), "utf8").trim()).toBe(`Hidden -y -o"${join(root, "Programs", "Git-new-made-up-id")}"`);
      expect(existsSync(git)).toBe(true);
      expect(readdirSync(join(root, "Programs"))).toEqual(["Git"]);
      expect(readdirSync(join(root, "temp"))).toEqual([]);
      const found = () => findCliCandidates("git").map((file) => file.toLowerCase());
      resetPathCacheForTests();
      expect(found()).not.toContain(git.toLowerCase());
      vi.stubEnv("LOCALAPPDATA", root);
      resetCliPath("git");
      expect(found()).toContain(git.toLowerCase());
    } finally {
      vi.unstubAllEnvs();
      resetPathCacheForTests();
    }
  }, 60_000);

  it("leaves folders of the same names that are somebody else's, and bots find the Git beside them", () => {
    const { root, go } = run("taken");
    const theirs = ["Git", "Git.new"].map((name) => join(root, "Programs", name, "notes.txt"));
    const downloaded = join(root, "temp", "PortableGit-2.0.0-64-bit.7z.exe");
    for (const file of theirs) mkdirSync(join(file, ".."), { recursive: true });
    for (const file of [...theirs, downloaded]) writeFileSync(file, "theirs");
    try {
      const done = go();
      expect(done.stderr).toBe("");
      for (const file of [...theirs, downloaded]) expect(readFileSync(file, "utf8")).toBe("theirs");
      expect(readdirSync(join(root, "Programs")).sort()).toEqual(["Git", "Git-wink-made-up-id", "Git.new"]);
      const git = join(root, "Programs", "Git-wink-made-up-id", "cmd", "git.exe").toLowerCase();
      vi.stubEnv("LOCALAPPDATA", root);
      resetPathCacheForTests();
      resetCliPath("git");
      expect(findCliCandidates("git").map((file) => file.toLowerCase())).toContain(git);
      const layer = "$winkUserPath = @{ Read = { '' }; Machine = { '' }; Write = { param($value) Write-Output $value | Out-Host }; Broadcast = {} }";
      const added = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", [layer, ...userPathLines("git", "en")].join("\n")],
        { encoding: "utf8", windowsHide: true, env: { ...process.env, LOCALAPPDATA: root } });
      // the temp folder may be named in its short form, PowerShell answers with the long one
      expect(added.stdout.toLowerCase()).toContain(realpathSync.native(join(git, "..")).toLowerCase());
    } finally {
      vi.unstubAllEnvs();
      resetPathCacheForTests();
    }
  }, 60_000);

  it("goes beside a Git that another install put there meanwhile", () => {
    const { root, go, git } = run("meanwhile", { unpack: "$null = New-Item -ItemType Directory (Join-Path $programs 'Git\\cmd'); Set-Content (Join-Path $programs 'Git\\cmd\\git.exe') 'theirs'" });
    expect(go().status).toBe(0);
    expect(readFileSync(git, "utf8").trim()).toBe("theirs");
    expect(readdirSync(join(root, "Programs")).sort()).toEqual(["Git", "Git-wink-made-up-id"]);
  }, 60_000);

  it("is found before a Git that does not answer, which stays", () => {
    const { root, go } = run("beside", { install: GIT_BESIDE });
    const broken = join(root, "broken", "git.exe");
    mkdirSync(join(broken, ".."), { recursive: true });
    writeFileSync(broken, "broken");
    try {
      expect(go().stderr).toBe("");
      vi.stubEnv("LOCALAPPDATA", root);
      vi.stubEnv("PATH", join(broken, ".."));
      resetPathCacheForTests();
      const git = join(root, "Programs", "Git-wink-made-up-id", "cmd");
      expect(findCliCandidates("git").map((file) => file.toLowerCase()).slice(0, 2)).toEqual([join(git, "git.exe"), broken].map((file) => file.toLowerCase()));
      expect(withKnownWindowsDirs("C:\\theirs", { ...process.env, LOCALAPPDATA: root }).split(";").slice(0, 2)).toEqual([git, "C:\\theirs"]);
    } finally {
      vi.unstubAllEnvs();
      resetPathCacheForTests();
    }
  }, 60_000);

  it("removes only what the stopped install itself unpacked", async () => {
    const { root } = run("half");
    const [own, other] = ["Git-new-a", "Git-new-b"].map((name) => join(root, "Programs", name));
    for (const dir of [own!, other!]) mkdirSync(join(dir, "cmd"), { recursive: true });
    vi.stubEnv("LOCALAPPDATA", root);
    try {
      await removeHalf("git", { id: "a", at: 0 });
      expect([existsSync(own!), existsSync(other!)]).toEqual([false, true]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["no internet", { rest: "throw 'offline'" }],
    ["a damaged download", { digest: "'sha256:0'" }],
    ["a stopped unpacking", { unpack: "return @{ ExitCode = 1 }" }],
  ])("never counts a half Git: %s", (name, how) => {
    const { go, git } = run(name.replaceAll(" ", "-"), how);
    expect(go().status).not.toBe(0);
    expect(existsSync(git)).toBe(false);
  }, 60_000);
});

it("reads Git's version, and adds its folder to the user PATH", () => {
  expect(providerVersion("git version 2.56.1.windows.2")).toBe("2.56.1");
  expect(userPathLines("git", "en").join("\n")).toContain("'Git-wink-*'");
});
