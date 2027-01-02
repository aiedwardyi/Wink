import { createHash } from "node:crypto";
import { constants, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testHome } from "./testing/test-home.ts";
import { windowsInstaller, type WindowsJob } from "./windows-installs.ts";

afterEach(() => vi.unstubAllGlobals());

const AGY = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json";
const GIT = "https://api.github.com/repos/git-for-windows/git/releases/latest";
const json = JSON.stringify;

describe.runIf(process.platform === "win32")("Windows installs concurrency, apostrophe paths, and failure reporting", () => {
  it("reports a failed agy.exe install instead of counting it as done", async () => {
    const home = mkdtempSync(join(testHome(), "홍 길동's-"));
    const sha = createHash("sha512").update("made up").digest("hex");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (
      url === AGY ? new Response(json({ version: "1.0.0", url: "https://made.up/agy", sha512: sha })) : new Response("made up")
    )));
    const job: WindowsJob = {
      id: "fail-agy", signal: new AbortController().signal, env: { SystemRoot: process.env.SystemRoot }, arm: false,
      home, local: join(home, "AppData", "Local"), temp: join(home, "Temp"), stall: 60_000, hold: 60_000, unseen: 15_000, halves: new Set(),
      say() {}, show() {}, async addPath() {},
      async run() { throw Object.assign(new Error("agy install exited 1"), { code: 1 }); },
    };
    const target = join(job.local, "agy", "bin", "agy.exe");
    const error = await windowsInstaller("antigravityAgent", { first: true, beside: false })!(job).then(() => null, (e: Error) => e);
    expect(error).toMatchObject({ message: "agy install exited 1", code: 1 });
    expect(job.halves.has(target)).toBe(true);
  });

  it("passes a relative target folder to PortableGit so spaces, Korean letters and apostrophes never reach -o", async () => {
    const home = mkdtempSync(join(testHome(), "홍 길동's-"));
    const sha = createHash("sha256").update("made up").digest("hex");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (
      url === GIT
        ? new Response(json({ assets: [{ name: "PortableGit-2.0.0-64-bit.7z.exe", browser_download_url: "https://made.up/git", digest: "sha256:" + sha }] }))
        : new Response("made up")
    )));
    const calls: { program: string; args: string[]; cwd?: string }[] = [];
    const job: WindowsJob = {
      id: "apostrophe", signal: new AbortController().signal, env: { SystemRoot: process.env.SystemRoot }, arm: false,
      home, local: join(home, "AppData", "Local"), temp: join(home, "Temp"), stall: 60_000, hold: 60_000, unseen: 15_000, halves: new Set(),
      say() {}, show() {}, async addPath() {},
      async run(program, args, how) {
        calls.push({ program, args, cwd: how?.cwd });
        if (args[0] === "-y") mkdirSync(join(job.local, "Programs", "Git-new-apostrophe"), { recursive: true });
        return "";
      },
    };
    await windowsInstaller("git", { first: true, beside: false })!(job);
    expect(calls[0]).toMatchObject({ args: ["-y", "-oGit-new-apostrophe"], cwd: join(home, "AppData", "Local", "Programs") });
    expect(readdirSync(join(home, "AppData", "Local", "Programs"))).toEqual(["Git"]);
  });

  it("two concurrent installs in the same folder never delete each other's half file between download and place", async () => {
    const home = mkdtempSync(join(testHome(), "홍 길동's-"));
    const sha = createHash("sha256").update("made up").digest("hex");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (
      url === GIT
        ? new Response(json({ assets: [{ name: "PortableGit-2.0.0-64-bit.7z.exe", browser_download_url: "https://made.up/git", digest: "sha256:" + sha }] }))
        : new Response("made up")
    )));
    const makeJob = (id: string): WindowsJob => ({
      id, signal: new AbortController().signal, env: { SystemRoot: process.env.SystemRoot }, arm: false,
      home, local: join(home, "AppData", "Local"), temp: join(home, "Temp"), stall: 60_000, hold: 60_000, unseen: 15_000, halves: new Set(),
      say() {}, show() {}, async addPath() {},
      async run(_program, args) {
        if (args[0] === "-y") mkdirSync(join(home, "AppData", "Local", "Programs", "Git-new-" + id), { recursive: true });
        return "";
      },
    });
    const first = makeJob("first"), second = makeJob("second");
    // Hold first's destination exe open so first's .part write stream finishes and closes, then waits in place()
    // while second downloads into the exact same temp folder and sweeps stale .part files.
    mkdirSync(first.temp, { recursive: true });
    const firstTarget = join(first.temp, "Git-new-first.exe");
    const holdTarget = await open(firstTarget, constants.O_CREAT | constants.O_RDWR | 0x10000000);
    const firstAtPlace = new Promise<void>((resolve) => {
      const origAdd = first.halves.add.bind(first.halves);
      first.halves.add = (p) => {
        const result = origAdd(p);
        if (p === firstTarget) resolve();
        return result;
      };
    });
    const runFirst = windowsInstaller("git", { first: true, beside: false })!(first);
    await firstAtPlace;
    // Now run second completely while first's finished .part sits closed in first.temp waiting on place().
    await windowsInstaller("git", { first: true, beside: true })!(second);
    await holdTarget.close();
    await expect(runFirst).resolves.toBeUndefined();
    expect(existsSync(join(home, "AppData", "Local", "Programs", "Git"))).toBe(true);
    expect(existsSync(join(home, "AppData", "Local", "Programs", "Git-wink-second"))).toBe(true);
  });

  it("two installs into an empty Programs folder both end with a Git of their own", async () => {
    const home = mkdtempSync(join(testHome(), "홍 길동's-"));
    const programs = join(home, "AppData", "Local", "Programs");
    const sha = createHash("sha256").update("made up").digest("hex");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (
      url === GIT
        ? new Response(json({ assets: [{ name: "PortableGit-2.0.0-64-bit.7z.exe", browser_download_url: "https://made.up/git", digest: "sha256:" + sha }] }))
        : new Response("made up")
    )));
    let unpacked = 0, bothUnpacked!: () => void;
    const both = new Promise<void>((resolve) => { bothUnpacked = resolve; });
    const install = (id: string) => windowsInstaller("git", { first: true, beside: false })!({
      id, signal: new AbortController().signal, env: { SystemRoot: process.env.SystemRoot }, arm: false,
      home, local: join(home, "AppData", "Local"), temp: join(home, "Temp"), stall: 4000, hold: 2000, unseen: 1000, halves: new Set(),
      say() {}, show() {}, async addPath() {},
      async run(_program, args) {
        if (args[0] !== "-y") return "";
        mkdirSync(join(programs, "Git-new-" + id, "cmd"), { recursive: true });
        if (++unpacked === 2) bothUnpacked();
        await both;
        return "";
      },
    });
    const ended = await Promise.allSettled([install("first"), install("second")]);
    expect(ended.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
    expect(readdirSync(programs)).toEqual(["Git", expect.stringMatching(/^Git-wink-(first|second)$/)]);
  });

  it("two concurrent agy installs use separate staged files and serialize placing agy.exe", async () => {
    const home = mkdtempSync(join(testHome(), "홍 길동's-"));
    const sha = createHash("sha512").update("made up").digest("hex");
    let bothFetched!: () => void;
    let fetchCount = 0;
    const fetched = new Promise<void>((resolve) => { bothFetched = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === AGY) {
        if (++fetchCount === 2) bothFetched();
        await fetched;
        return new Response(json({ version: "1.0.0", url: "https://made.up/agy", sha512: sha }));
      }
      return new Response("made up");
    }));
    const ran: string[] = [];
    let releaseFirstRun!: () => void;
    const firstRunning = new Promise<void>((resolve) => { releaseFirstRun = resolve; });
    let firstEnteredRun!: () => void;
    const entered = new Promise<void>((resolve) => { firstEnteredRun = resolve; });
    const makeJob = (id: string): WindowsJob => ({
      id, signal: new AbortController().signal, env: { SystemRoot: process.env.SystemRoot }, arm: false,
      home, local: join(home, "AppData", "Local"), temp: join(home, "Temp"), stall: 60_000, hold: 60_000, unseen: 15_000, halves: new Set(),
      say() {}, show() {}, async addPath() {},
      async run() {
        ran.push(id);
        firstEnteredRun();
        await firstRunning;
        return "";
      },
    });
    const first = makeJob("first"), second = makeJob("second");
    const runFirst = windowsInstaller("antigravityAgent", { first: true, beside: false })!(first);
    const runSecond = windowsInstaller("antigravityAgent", { first: true, beside: false })!(second);
    try {
      await entered;
      const other = ran[0] === "first" ? "second" : "first";
      await vi.waitFor(() => expect(existsSync(join(home, "AppData", "Local", "antigravity", "staging", `agy-${other}.exe`))).toBe(true));
      expect(ran).toHaveLength(1);
    } finally {
      releaseFirstRun();
      await Promise.allSettled([runFirst, runSecond]);
    }
    await Promise.all([runFirst, runSecond]);
    expect(ran).toHaveLength(1);
    expect(existsSync(join(home, "AppData", "Local", "agy", "bin", "agy.exe"))).toBe(true);
  });

  it("reports blocked if agy.exe vanishes during install instead of counting it as done", async () => {
    const home = mkdtempSync(join(testHome(), "홍 길동's-"));
    const sha = createHash("sha512").update("made up").digest("hex");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (
      url === AGY ? new Response(json({ version: "1.0.0", url: "https://made.up/agy", sha512: sha })) : new Response("made up")
    )));
    const job: WindowsJob = {
      id: "vanish-agy", signal: new AbortController().signal, env: { SystemRoot: process.env.SystemRoot }, arm: false,
      home, local: join(home, "AppData", "Local"), temp: join(home, "Temp"), stall: 60_000, hold: 60_000, unseen: 15_000, halves: new Set(),
      say() {}, show() {}, async addPath() {},
      async run(program) { rmSync(program, { force: true }); return ""; },
    };
    const error = await windowsInstaller("antigravityAgent", { first: true, beside: false })!(job).then(() => null, (e: Error) => e);
    expect(error).toMatchObject({ reason: "blocked" });
  });
});
