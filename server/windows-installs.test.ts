import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open, opendir, rename } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { junction } from "./junction.ts";
import { installOnWindows } from "./provider-updates.ts";
import { testHome } from "./testing/test-home.ts";
import { UnknownList, exportedPath, held, onceFree, pathWith, place, windowsInstaller, type WindowsJob } from "./windows-installs.ts";

afterEach(() => vi.unstubAllGlobals());

const CLAUDE = "https://downloads.claude.ai/claude-code-releases";
const PROGRAM = CLAUDE + "/2.0.0/win32-x64/claude.exe";
const AGY = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json";
const CODEX = "https://releases.openai.com/codex/channels/latest";
const GIT = "https://api.github.com/repos/git-for-windows/git/releases/latest";

const json = JSON.stringify, realFetch = fetch;
function made(answers: Record<string, string>) {
  const home = mkdtempSync(join(testHome(), "홍 길동-")), stop = new AbortController(), ran: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const answer = answers[url];
    if (answer === undefined) return new Response("not here", { status: 404 });
    return new Response(answer);
  }));
  const job: WindowsJob = {
    id: "made-up", signal: stop.signal, env: { SystemRoot: process.env.SystemRoot }, arm: false,
    home, local: join(home, "AppData", "Local"), temp: join(home, "Temp"), stall: 60_000, hold: 60_000, unseen: 15_000, halves: new Set(),
    say() {}, show() {}, async addPath() {}, async run(program) { ran.push(program); return ""; },
  };
  const install = (kind: string) => windowsInstaller(kind, { first: true, beside: false })!(job).then(() => null, (error: Error) => error);
  return { home, job, stop, ran, install, programs: () => readdirSync(home, { recursive: true }).map(String).filter((name) => /\.(exe|part)$/.test(name)) };
}

describe.runIf(process.platform === "win32")("installs on Windows without a script", () => {
  it.each([
    ["claudeAgent", "a page instead of a version", { [CLAUDE + "/latest"]: "<html>" }],
    ["claudeAgent", "no program for this PC", { [CLAUDE + "/latest"]: "2.0.0", [CLAUDE + "/2.0.0/manifest.json"]: json({ platforms: {} }) }],
    ["claudeAgent", "a list that is gone", {}],
    ["codex", "no package", { [CODEX]: json({ tag_name: "rust-v1.0.0", assets: [] }) }],
    ["antigravityAgent", "an address that is not https", { [AGY]: json({ version: "1.0.0", url: "http://made.up/agy.exe", sha512: "0".repeat(128) }) }],
    ["git", "no checksum", { [GIT]: json({ assets: [{ name: "PortableGit-2.0.0-64-bit.7z.exe", browser_download_url: "https://made.up/git" }] }) }],
  ])("leaves %s to its maker's script: %s", async (kind, _what, answers) => {
    const f = made(answers);
    expect(await f.install(kind)).toBeInstanceOf(UnknownList);
    expect(f.ran).toEqual([]);
  });

  it.each([
    ["claudeAgent", { [CLAUDE + "/latest"]: "2.0.0", [CLAUDE + "/2.0.0/manifest.json"]: json({ platforms: { "win32-x64": { checksum: "0".repeat(64), size: 3 } } }), [CLAUDE + "/2.0.0/win32-x64/claude.exe"]: "bad" }],
    ["antigravityAgent", { [AGY]: json({ version: "1.0.0", url: "https://made.up/agy", sha512: "0".repeat(128) }), "https://made.up/agy": "bad" }],
    ["git", { [GIT]: json({ assets: [{ name: "PortableGit-2.0.0-64-bit.7z.exe", browser_download_url: "https://made.up/git", digest: "sha256:" + "0".repeat(64) }] }), "https://made.up/git": "bad" }],
  ])("starts nothing with a wrong checksum: %s", async (kind, answers) => {
    const f = made(answers);
    const error = await f.install(kind);
    expect(String(error)).toContain("checksum");
    expect(error).not.toBeInstanceOf(UnknownList);
    expect(f.ran).toEqual([]);
    expect(f.programs().filter((name) => name.endsWith(".exe"))).toEqual([]);
  });

  it("waits for another setup of Codex, and stops waiting on Cancel", async () => {
    const f = made({ [CODEX]: json({ tag_name: "rust-v1.0.0", assets: [
      { name: "codex-package-x86_64-pc-windows-msvc.tar.gz" }, { name: "codex-package_SHA256SUMS", digest: "sha256:" + "0".repeat(64) }] }) });
    const root = join(f.home, ".codex", "packages", "standalone");
    mkdirSync(root, { recursive: true });
    const theirs = await open(join(root, "install.lock"), constants.O_CREAT | constants.O_RDWR | 0x10000000);
    try {
      const done = f.install("codex");
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      f.stop.abort();
      expect(await done).toMatchObject({ name: "AbortError" });
      expect(readdirSync(root)).toEqual(["install.lock"]);
    } finally {
      await theirs.close();
    }
  });

  it("moves its own junction to a new folder, and never one of somebody else", async () => {
    const { home } = made({});
    const [own, theirs] = ["releases", "theirs"].map((name) => join(home, name));
    for (const dir of [join(own!, "1"), join(own!, "2"), theirs!]) mkdirSync(dir, { recursive: true });
    const link = join(home, "current");
    await junction(link, join(own!, "1"), own!);
    await junction(link, join(own!, "2"), own!);
    expect(realpathSync(link)).toBe(realpathSync(join(own!, "2")));
    expect(readdirSync(home).sort()).toEqual(["current", "releases", "theirs"]);
    const other = join(home, "other");
    symlinkSync(theirs!, other, "junction");
    await expect(junction(other, join(own!, "1"), own!)).rejects.toThrow("somebody else");
    expect(realpathSync(other)).toBe(realpathSync(theirs!));
    const full = join(home, "full");
    mkdirSync(full);
    writeFileSync(join(full, "notes.txt"), "theirs");
    await expect(junction(full, join(own!, "1"), own!)).rejects.toThrow();
    expect(readFileSync(join(full, "notes.txt"), "utf8")).toBe("theirs");
  });

  const download = (sha = createHash("sha256").update("made up").digest("hex")) => ({
    [CLAUDE + "/latest"]: "2.0.0", [CLAUDE + "/2.0.0/manifest.json"]: json({ platforms: { "win32-x64": { checksum: sha } } }), [PROGRAM]: "made up",
  });
  /** Answers for Claude's program like this, and for the lists as before. */
  const program = (answer: (signal: AbortSignal) => Promise<Response>) => {
    const lists = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string, init: { signal: AbortSignal }) => url === PROGRAM ? answer(init.signal) : lists(url, init)));
  };

  it.each([["before the first byte", 0], ["in the middle", 3]])("ends a download that sends nothing more: %s", async (_what, bytes) => {
    const f = made(download());
    f.job.stall = 200;
    const server = createServer((_request, response) => { if (bytes) response.write("x".repeat(bytes)); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    program((signal) => realFetch("http://127.0.0.1:" + (address instanceof Object ? address.port : 0), { signal }));
    try {
      expect(await f.install("claudeAgent")).toMatchObject({ stalled: true });
      expect(f.ran).toEqual([]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it.each([403, 429, 503])("starts no script of the maker when his server answers %i", async (status) => {
    const f = made(download());
    program(async () => new Response("no", { status }));
    const error = await f.install("claudeAgent");
    expect(String(error)).toContain("answered " + status);
    expect(error).not.toBeInstanceOf(UnknownList);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status })));
    expect(await f.install("git")).not.toBeInstanceOf(UnknownList);
  });

  it("takes no program from an address without https", async () => {
    const f = made(download());
    program(async () => Object.defineProperties(new Response("made up"), { redirected: { value: true }, url: { value: "http://made.up/claude.exe" } }));
    expect(String(await f.install("claudeAgent"))).toContain("without https");
    expect(f.ran).toEqual([]);
  });

  it("ends at once on Cancel while a scanner holds the file", async () => {
    const f = made(download());
    const file = join(f.home, ".claude", "downloads", "claude-2.0.0-win32-x64.exe");
    mkdirSync(join(file, ".."), { recursive: true });
    const held = await open(file, constants.O_CREAT | constants.O_RDWR | 0x10000000);
    const add = f.job.halves.add.bind(f.job.halves);
    f.job.halves.add = (path) => { if (path === file) f.stop.abort(); return add(path); };
    try {
      expect(await f.install("claudeAgent")).toMatchObject({ name: "AbortError" });
    } finally {
      await held.close();
    }
  });

  it("waits while a scanner holds a new file, for its place and for its start", async () => {
    const { home, job } = made({});
    const file = join(home, "new.part"), folder = join(home, "package"), program = join(home, "new.exe");
    mkdirSync(folder);
    for (const name of [file, join(folder, "codex.exe")]) writeFileSync(name, "made up");
    copyFileSync(join(process.env.SystemRoot!, "System32", "hostname.exe"), program);
    // Another program has them open for longer than the five seconds an install once waited.
    const scanner = spawn(process.execPath, ["-e", `const fs = require("fs");
      for (const file of process.argv.slice(1)) fs.openSync(file, fs.constants.O_RDONLY | 0x10000000);
      console.log("held"); setTimeout(() => process.exit(), 12_000);`, file, join(folder, "codex.exe"), program], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    try {
      await once(scanner.stdout, "data");
      const start = async (own: WindowsJob) => { await own.run(program, []); };
      const [, , done] = await Promise.all([place(job, file, join(home, "new")), place(job, folder, join(home, "release")), installOnWindows("claudeAgent", start, process.env)]);
      expect(done).toMatchObject({ code: 0, output: expect.stringMatching(/\S/) });
      expect(readFileSync(join(home, "release", "codex.exe"), "utf8")).toBe("made up");
    } finally {
      scanner.kill();
    }
  }, 60_000);

  it("ends the wait for a scanner at once on Cancel, and waits for nothing else that long", async () => {
    const { home, job, stop } = made({});
    const file = join(home, "new.part"), full = join(home, "full");
    writeFileSync(file, "made up");
    mkdirSync(join(full, "theirs"), { recursive: true });
    await expect(place({ ...job, unseen: 500 }, file, full)).rejects.toThrow();
    const held = await open(file, constants.O_RDONLY | 0x10000000);
    try {
      const done = place(job, file, join(home, "new"));
      setImmediate(() => stop.abort());
      await expect(done).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      await held.close();
    }
  }, 10_000);

  it("knows a Codex that stands by its version, also with a warning behind it", async () => {
    const f = made({ [CODEX]: json({ tag_name: "rust-v1.0.0", assets: [
      { name: "codex-package-x86_64-pc-windows-msvc.tar.gz" }, { name: "codex-package_SHA256SUMS", digest: "sha256:" + "0".repeat(64) }] }) });
    const dir = join(f.home, ".codex", "packages", "standalone", "releases", "1.0.0-x86_64-pc-windows-msvc");
    for (const name of ["codex-package.json", "bin/codex.exe", "bin/codex-code-mode-host.exe", "codex-path/rg.exe",
      "codex-resources/codex-command-runner.exe", "codex-resources/codex-windows-sandbox-setup.exe"]) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), "made up");
    }
    f.job.run = async () => "codex-cli 1.0.0\r\nWARN made up\r\n";
    expect(await f.install("codex")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("passes on that a program still runs, and that one did not start", async () => {
    const exited = Promise.resolve();
    const install = async () => { throw Object.assign(new Error("made up"), { exited, unstarted: true }); };
    vi.stubGlobal("fetch", vi.fn(async () => new Response("online")));
    await expect(installOnWindows("claudeAgent", install, {})).rejects.toMatchObject({ exited, unstarted: true });
  });

  it("leaves an install to the maker's script when the net does not answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await installOnWindows("claudeAgent", windowsInstaller("claudeAgent", { first: true, beside: false })!, {})).toBeNull();
  });

  it("keeps its patience while a scanner goes from file to file, and never past the whole wait", async () => {
    const { home, job } = made({});
    const file = join(home, "new.exe");
    writeFileSync(file, "made up");
    job.unseen = 1000;
    let tries = 0;
    const work = async () => {
      if (++tries > 12) return "done";
      const scanner = await open(file, constants.O_RDONLY | 0x10000000);
      setTimeout(() => void scanner.close(), 300);
      throw Object.assign(new Error("made up"), { code: "EBUSY" });
    };
    expect(await onceFree(job, file, work)).toBe("done");
    job.hold = 1000;
    const scanner = await open(file, constants.O_RDONLY | 0x10000000);
    try {
      await expect(place(job, file, join(home, "new"))).rejects.toMatchObject({ reason: "blocked" });
    } finally {
      await scanner.close();
    }
  }, 30_000);

  it("waits for a hold that nobody sees, and not for a start that Windows refuses", async () => {
    const { home, job } = made({});
    const folder = join(home, "package"), target = join(home, "new");
    mkdirSync(join(folder, "bin"), { recursive: true });
    // An open folder stops the move, and no file in it shows as held.
    const scanner = await opendir(join(folder, "bin"));
    setTimeout(() => void scanner.close(), 4000);
    let tries = 0;
    await onceFree(job, folder, () => { tries++; return rename(folder, target); });
    expect(tries).toBeGreaterThan(2);
    expect(readdirSync(home)).toEqual(["new"]);
    const began = Date.now();
    await expect(onceFree(job, target, async () => { throw Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" }); })).rejects.toThrow("UNKNOWN");
    expect(Date.now() - began).toBeLessThan(4000);
  }, 30_000);

  it("looks at no further file once the person cancels", async () => {
    const { home, stop } = made({});
    writeFileSync(join(home, "git.exe"), "made up");
    stop.abort();
    await expect(held(stop.signal, home)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("sets up Git although a scanner holds its helper twice with a gap", async () => {
    const f = made({ [GIT]: json({ assets: [{ name: "PortableGit-2.0.0-64-bit.7z.exe", browser_download_url: "https://made.up/git",
      digest: "sha256:" + createHash("sha256").update("made up").digest("hex") }] }), "https://made.up/git": "made up" });
    let tries = 0;
    f.job.run = async (_program, args) => {
      const fresh = join(f.job.local, "Programs", "Git-new-made-up"), helper = join(fresh, "helper.exe");
      if (args[0] === "-y") {
        mkdirSync(fresh);
        writeFileSync(helper, "made up");
        return "";
      }
      if (++tries === 1) {
        const scanner = await open(helper, constants.O_RDONLY | 0x10000000);
        setTimeout(() => void scanner.close(), 600);
      }
      if (tries < 3) throw Object.assign(new Error("made up"), { code: 1 });
      return "";
    };
    expect(await f.install("git")).toBeNull();
    expect(tries).toBe(3);
    expect(readdirSync(join(f.job.local, "Programs"))).toEqual(["Git"]);
  });

  it("keeps a hold that was seen as the reason, also when the file is free at the end", async () => {
    const { home, job } = made({});
    const file = join(home, "new.exe");
    writeFileSync(file, "made up");
    job.hold = 1500;
    const after = async (code: string) => {
      const scanner = await open(file, constants.O_RDONLY | 0x10000000);
      setTimeout(() => void scanner.close(), 600);
      let tries = 0;
      return onceFree(job, file, async () => { throw Object.assign(new Error("made up"), { code: ++tries === 1 ? "EBUSY" : code }); }).catch((error: Error) => error);
    };
    expect(await after("EBUSY")).toMatchObject({ code: "EBUSY", reason: "blocked" });
    expect(await after("ENOSPC")).not.toHaveProperty("reason");
  });

  it.each(["EACCES", "UNKNOWN"])("waits one time for a Git that Windows does not start: %s", async (code) => {
    const f = made({ [GIT]: json({ assets: [{ name: "PortableGit-2.0.0-64-bit.7z.exe", browser_download_url: "https://made.up/git",
      digest: "sha256:" + createHash("sha256").update("made up").digest("hex") }] }), "https://made.up/git": "made up" });
    f.job.unseen = 500;
    let waits = 0;
    f.job.run = async (program, args) => {
      if (args[0] === "-y") return "";
      waits++;
      return onceFree(f.job, program, async () => { throw Object.assign(new Error("spawn " + code), { code }); });
    };
    expect(await f.install("git")).toMatchObject({ code });
    expect(waits).toBe(1);
  }, 15_000);

  it("sees a scanner that holds the old file at the target", async () => {
    const { home, job } = made({});
    const file = join(home, "new.part"), target = join(home, "new");
    for (const name of [file, target]) writeFileSync(name, "made up");
    job.unseen = 500;
    const scanner = await open(target, constants.O_RDONLY | 0x10000000), free = setTimeout(() => void scanner.close(), 2500);
    try {
      await place(job, file, target);
    } finally {
      clearTimeout(free);
      await scanner.close();
    }
    expect(readdirSync(home)).toEqual(["new"]);
  });

  it("moves no file once the person cancelled", async () => {
    const { home, job, stop } = made({});
    writeFileSync(join(home, "new.part"), "made up");
    stop.abort();
    await expect(place(job, join(home, "new.part"), join(home, "new"))).rejects.toMatchObject({ name: "AbortError" });
    expect(readdirSync(home)).toEqual(["new.part"]);
  });

  it.each(["another run's", "its own"])("takes away on Cancel only an agy.exe that it put there: %s", async (whose) => {
    const f = made({ [AGY]: json({ version: "1.0.0", url: "https://made.up/agy", sha512: createHash("sha512").update("made up").digest("hex") }) });
    const target = join(f.job.local, "agy", "bin", "agy.exe"), staged = join(f.job.local, "antigravity", "staging", "agy.exe");
    const lists = fetch, theirs = whose !== "its own";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url !== "https://made.up/agy") return lists(url);
      mkdirSync(join(target, ".."), { recursive: true });
      if (theirs) writeFileSync(target, "theirs");
      return new Response("made up");
    }));
    const add = f.job.halves.add.bind(f.job.halves), early: string[] = [];
    f.job.halves.add = (path) => { if (path === target && existsSync(staged)) early.push(path); return add(path); };
    f.job.run = async () => { f.stop.abort(); throw new Error("made up"); };
    const error = await f.install("antigravityAgent");
    expect(early).toEqual([]);
    expect(f.job.halves.has(target)).toBe(!theirs);
    expect(readFileSync(target, "utf8")).toBe(theirs ? "theirs" : "made up");
    if (!theirs) expect(error).toMatchObject({ name: "AbortError" });
  });

  it("clears half a download that nobody writes any more, and never one of another run", async () => {
    const f = made(download()), dir = join(f.home, ".claude", "downloads");
    mkdirSync(dir, { recursive: true });
    for (const name of ["a.wink-old.part", "a.wink-theirs.part"]) writeFileSync(join(dir, name), "half");
    const theirs = await open(join(dir, "a.wink-theirs.part"), "r+");
    try {
      expect(await f.install("claudeAgent")).toBeNull();
      expect(readdirSync(dir).filter((name) => name.endsWith(".part"))).toEqual(["a.wink-theirs.part"]);
    } finally {
      await theirs.close();
    }
  });

  it("updates a Claude whose last try was cut off, and forces nothing else", async () => {
    const f = made(download()), ran: string[][] = [];
    const [version, launcher] = [["share", "claude", "versions", "2.0.0"], ["bin", "claude.exe"]].map((path) => join(f.home, ".local", ...path));
    // The maker's installer takes a version that lies there for one that is set up.
    f.job.run = async (_program, args) => {
      ran.push(args);
      if (!existsSync(version!) || args.includes("--force")) for (const file of [version!, launcher!]) {
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "2.0.0");
      }
      return "";
    };
    const install = (first: boolean) => windowsInstaller("claudeAgent", { first, beside: false })!(f.job);
    await install(true);
    rmSync(version!);
    writeFileSync(launcher!, "1.0.0");
    await install(false);
    expect(readFileSync(launcher!, "utf8")).toBe("2.0.0");
    await install(true);
    expect(ran).toEqual([["install", "latest"], ["install", "latest"], ["install", "latest"]]);
    writeFileSync(launcher!, "1.0.0");
    await install(false);
    expect(readFileSync(launcher!, "utf8")).toBe("2.0.0");
  });

  it("says blocked when a scanner never lets go", async () => {
    const install = async () => { throw Object.assign(new Error("spawn EBUSY"), { code: "EBUSY" }); };
    vi.stubGlobal("fetch", vi.fn(async () => new Response("online")));
    await expect(installOnWindows("claudeAgent", install, {})).rejects.toMatchObject({ reason: "blocked" });
  });
});

it("reads the PATH from what Windows exports, every letter of it", () => {
  const hex = Buffer.from("%USERPROFILE%\\bin;C:\\홍 길동's\\bin\0", "utf16le").toString("hex").match(/../g)!.join(",");
  const lines = hex.slice(0, 60) + "\\\r\n  " + hex.slice(60);
  expect(exportedPath('[HKEY_CURRENT_USER\\Environment]\r\n"Path"=hex(2):' + lines + '\r\n"TEMP"=hex(2):00,00\r\n')).toEqual({ type: "REG_EXPAND_SZ", value: "%USERPROFILE%\\bin;C:\\홍 길동's\\bin" });
  expect(exportedPath('"Path"="C:\\\\홍 길동\'s\\\\a;C:\\\\b"\r\n')).toEqual({ type: "REG_SZ", value: "C:\\홍 길동's\\a;C:\\b" });
  expect(exportedPath('"TEMP"="C:\\\\t"\r\n')).toBeNull();
  expect(() => exportedPath('"Path"=dword:00000001\r\n')).toThrow();
});

it("adds a folder to the PATH once and keeps the rest as it stands", () => {
  const env = { USERPROFILE: "C:\\홍 길동's" };
  expect(pathWith("C:\\new", "%A%;C:\\a", "", env, false)).toBe("%A%;C:\\a;C:\\new");
  expect(pathWith("C:\\new", "C:\\a", "", env, "new")).toBe("C:\\new;C:\\a");
  expect(pathWith("C:\\홍 길동's\\bin", "C:\\a;%USERPROFILE%\\BIN\\", "", env, "new")).toBeNull();
  expect(pathWith("C:\\new", "C:\\a", "C:\\New", env, false)).toBeNull();
  expect(pathWith("C:\\new", "C:\\npm;C:\\new", "", env, "always")).toBe("C:\\new;C:\\npm");
  expect(pathWith("C:\\new", "", "", env, false)).toBe("C:\\new");
});
