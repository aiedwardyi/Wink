import { existsSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { spawn, type execFile } from "node:child_process";
import { once } from "node:events";
import { endInstaller, failureReason, shownLines, watchInstall } from "./install-watch.ts";
import { testHome } from "./testing/test-home.ts";

const windows = vi.hoisted(() => ({ processes: "" }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- what each process wrote cannot be set on a real PC; everything else is real.
vi.mock("node:child_process", async (original) => {
  const real = await original<{ execFile: typeof execFile }>();
  const listed = (...args: Parameters<typeof execFile>) => windows.processes ? void (args.at(-1) as unknown as (error: null, stdout: string) => void)(null, windows.processes) : real.execFile(...args);
  return { ...real, execFile: listed };
});

let home = "";
let n = 0;
const file = (name = "claude-2.1.355-win32-x64.exe") => join(home, ".claude", "downloads", name);
const put = (bytes: number, name?: string) => writeFileSync(file(name), Buffer.alloc(bytes));

/** The installer itself writes its file, as far as its processes tell. */
const writes = async () => true;

beforeEach(() => {
  home = join(testHome(), `install-watch-${Date.now()}-${n++}`);
  mkdirSync(join(home, ".claude", "downloads"), { recursive: true });
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); });

it("reads Claude's percent from the file it writes against the published size, and never goes back", async () => {
  const size = vi.fn(async () => 1000);
  const watch = watchInstall("claudeAgent", { home, size });
  const moved = vi.fn();
  const stop = watch.start(1, moved);
  const at = async (bytes: number) => {
    put(bytes);
    await vi.advanceTimersByTimeAsync(2000);
    return watch.progress();
  };
  expect(watch.progress()).toEqual({ stage: "download" });
  expect(await at(120)).toEqual({ stage: "download", percent: 12 });
  expect(size).toHaveBeenCalledExactlyOnceWith("2.1.355", "win32-x64", false);
  expect(await at(429)).toEqual({ stage: "download", percent: 42 });
  expect(await at(100)).toEqual({ stage: "download", percent: 42 });
  expect(watch.missing()).toBe(900);
  expect(await at(1000)).toEqual({ stage: "install" });
  rmSync(file());
  await vi.advanceTimersByTimeAsync(2000);
  expect(watch.progress()).toEqual({ stage: "install" });
  stop();
  const calls = moved.mock.calls.length;
  put(5);
  await vi.advanceTimersByTimeAsync(5000);
  expect(moved).toHaveBeenCalledTimes(calls);
});

it("ignores a download an earlier install left behind and removes only its own", async () => {
  put(700, "claude-2.1.300-win32-x64.exe");
  const watch = watchInstall("claudeAgent", { home, size: async () => 1000, writes });
  const stop = watch.start(1, () => {});
  await vi.advanceTimersByTimeAsync(2000);
  expect(watch.progress()).toEqual({ stage: "download" });
  put(300);
  await vi.advanceTimersByTimeAsync(2000);
  stop();
  watch.clean();
  expect(() => writeFileSync(file("claude-2.1.300-win32-x64.exe"), "", { flag: "wx" })).toThrow();
  expect(() => writeFileSync(file(), "", { flag: "wx" })).not.toThrow();
});

it("never removes or counts a download another program was already writing, also while it grows", async () => {
  put(100, "claude-2.1.300-win32-x64.exe");
  const watch = watchInstall("claudeAgent", { home, size: async () => 1000, work: async () => new Map(), writes });
  const moved = vi.fn();
  const stop = watch.start(1, moved);
  for (let bytes = 200; bytes <= 900; bytes += 100) {
    put(bytes, "claude-2.1.300-win32-x64.exe");
    await vi.advanceTimersByTimeAsync(2000);
  }
  expect(watch.progress()).toEqual({ stage: "download" });
  expect(watch.missing()).toBeNull();
  expect(moved).not.toHaveBeenCalled();
  put(300);
  await vi.advanceTimersByTimeAsync(2000);
  expect(watch.progress()).toEqual({ stage: "download", percent: 30 });
  expect(moved).toHaveBeenCalledOnce();
  stop();
  watch.clean();
  expect(existsSync(file("claude-2.1.300-win32-x64.exe"))).toBe(true);
  expect(existsSync(file())).toBe(false);
});

it("counts a download that starts over on a leftover of the same version, and leaves that file", async () => {
  put(700);
  const watch = watchInstall("claudeAgent", { home, size: async () => 1000, work: async () => new Map(), writes });
  const moved = vi.fn();
  const stop = watch.start(1, moved);
  put(50);
  await vi.advanceTimersByTimeAsync(2000);
  put(800);
  await vi.advanceTimersByTimeAsync(2000);
  expect(watch.progress()).toEqual({ stage: "download", percent: 80 });
  expect(moved).toHaveBeenCalledTimes(2);
  stop();
  watch.clean();
  expect(existsSync(file())).toBe(true);
});

const other = "claude-2.1.300-win32-x64.exe";
/** A started watch; `look` lets it look at the files again. */
function watching() {
  const watch = watchInstall("claudeAgent", { home, size: async () => 1000, work: async () => new Map(), writes });
  const moved = vi.fn();
  const stop = watch.start(1, moved);
  return { watch, moved, stop, look: () => vi.advanceTimersByTimeAsync(2000) };
}

it("never removes or counts a download another program starts later, until its own is gone", async () => {
  const { watch, moved, stop, look } = watching();
  put(110);
  await look();
  moved.mockClear();
  for (const bytes of [450, 520]) {
    put(bytes, other);
    await look();
  }
  expect(moved).not.toHaveBeenCalled();
  expect(watch.progress()).toEqual({ stage: "download", percent: 11 });
  rmSync(file());
  await look();
  put(530, other);
  await look();
  expect(watch.progress()).toEqual({ stage: "download", percent: 11 });
  put(200, "claude-2.1.356-win32-x64.exe");
  await look();
  expect(watch.progress()).toEqual({ stage: "download", percent: 20 });
  stop();
  watch.clean();
  expect(existsSync(file(other))).toBe(true);
  expect(existsSync(file("claude-2.1.356-win32-x64.exe"))).toBe(false);
});

it("takes neither of two downloads that appear at once for its own", async () => {
  const { watch, moved, stop, look } = watching();
  for (const bytes of [100, 200]) {
    put(bytes);
    put(bytes, other);
    await look();
  }
  expect(moved).not.toHaveBeenCalled();
  expect(watch.progress()).toEqual({ stage: "download" });
  stop();
  watch.clean();
  expect([existsSync(file()), existsSync(file(other))]).toEqual([true, true]);
});

it.each([
  ["another program writes", async () => false],
  ["nobody can tell the writer of", async () => undefined],
  ["cannot be asked about", async () => { throw new Error("no process list"); }],
])("leaves a download that %s", async (_name, answer: () => Promise<boolean | undefined>) => {
  const watch = watchInstall("claudeAgent", { home, size: async () => 1000, work: async () => new Map(), writes: answer });
  const stop = watch.start(1, () => {});
  for (const bytes of [110, 220]) {
    put(bytes);
    await vi.advanceTimersByTimeAsync(2000);
  }
  expect(watch.progress()).toEqual({ stage: "download", percent: 22 });
  stop();
  watch.clean();
  expect(existsSync(file())).toBe(true);
});

it("leaves another program's download on Windows, however much the installer wrote elsewhere", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  onTestFinished(() => { windows.processes = ""; Object.defineProperty(process, "platform", platform); });
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  const mb = 1024 * 1024;
  windows.processes = `1 0 1 ${3 * mb} ${3 * mb}\r\n`;
  const watch = watchInstall("claudeAgent", { home, size: async () => 4 * mb });
  const stop = watch.start(1, () => {});
  put(mb);
  await vi.advanceTimersByTimeAsync(2000);
  expect(watch.progress()).toEqual({ stage: "download", percent: 25 });
  stop();
  watch.clean();
  expect(existsSync(file())).toBe(true);
});

it("leaves a file that took the place of its own", async () => {
  const { watch, stop, look } = watching();
  put(110);
  await look();
  stop();
  renameSync(file(), `${file()}.old`);
  put(220);
  watch.clean();
  expect(existsSync(file())).toBe(true);
});

it("counts a retry that is already larger than the leftover it writes over, and leaves that file", async () => {
  put(10);
  utimesSync(file(), new Date(Date.now() - 5000), new Date(Date.now() - 5000));
  const { watch, moved, stop, look } = watching();
  await look();
  expect(moved).not.toHaveBeenCalled();
  for (const bytes of [200, 400]) {
    put(bytes);
    await look();
  }
  expect(watch.progress()).toEqual({ stage: "download", percent: 40 });
  expect(moved).toHaveBeenCalledTimes(2);
  put(300, other);
  await look();
  expect(moved).toHaveBeenCalledTimes(2);
  stop();
  watch.clean();
  expect([existsSync(file()), existsSync(file(other))]).toEqual([true, true]);
});

it("counts only the installer's own file in the folder programs share", async () => {
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const watch = watchInstall("claudeAgent", { home, size: async () => 1000, work: async () => new Map(), writes });
  const moved = vi.fn();
  const stop = watch.start(1, moved);
  for (const [n, name] of ["uv.exe", "other.log", "claude-helper.exe"].entries()) {
    writeFileSync(join(bin, name), "x".repeat(n + 1));
    await vi.advanceTimersByTimeAsync(2000);
  }
  expect(moved).not.toHaveBeenCalled();
  for (const name of ["claude", "claude.exe"]) {
    writeFileSync(join(bin, name), "x");
    await vi.advanceTimersByTimeAsync(2000);
  }
  expect(moved).toHaveBeenCalledTimes(2);
  stop();
});

it("shows no percent when the size cannot be read, and asks again later", async () => {
  const size = vi.fn(async (): Promise<number | null> => null);
  const watch = watchInstall("claudeAgent", { home, size });
  const stop = watch.start(1, () => {});
  put(500);
  await vi.advanceTimersByTimeAsync(2000);
  expect(watch.progress()).toEqual({ stage: "download" });
  size.mockResolvedValue(1000);
  put(600);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(watch.progress()).toEqual({ stage: "download", percent: 60 });
  stop();
});

it("sees an installer without a known file move by the work its processes do, and a still one not", async () => {
  let bytes = 0;
  let speed = 1_000_000;
  const work = vi.fn(async () => new Map([[1, bytes += speed]]));
  const watch = watchInstall("codex", { home, work });
  const moved = vi.fn();
  const stop = watch.start(1, moved);
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(moved.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(watch.progress()).toEqual({});
  speed = 0;
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  moved.mockClear();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(moved).not.toHaveBeenCalled();
  stop();
});

const online = async () => true;
it.each([
  ["a full drive", "wink-error IOException 80070070", "space"],
  ["a full drive on a Mac", "curl: (23) Failure writing output to destination", "space"],
  ["a virus scanner", "wink-error Win32Exception 800700E1", "blocked"],
  ["a script blocked by a security app", "FullyQualifiedErrorId : ScriptContainedMaliciousContent", "blocked"],
  ["no internet", "wink-error WebException 80131509 NameResolutionFailure", "offline"],
  ["a cut download", "wink-error WebException 80131509 ConnectionClosed", "stopped"],
])("names %s", async (_name, output, reason) => {
  expect(await failureReason({ output, stalled: false, stage: "download", missing: null, online, home })).toBe(reason);
});

it("names a stall, a lost connection and too little room, and nothing it does not know", async () => {
  const base = { output: "", stalled: false, missing: null, online, home };
  expect(await failureReason({ ...base, stalled: true })).toBe("stopped");
  expect(await failureReason({ ...base, stalled: true, stage: "install" })).toBeUndefined();
  expect(await failureReason({ ...base, stage: "download", online: () => Promise.reject(new Error("offline")) })).toBe("offline");
  expect(await failureReason({ ...base, stage: "download", missing: Number.MAX_SAFE_INTEGER })).toBe("space");
  expect(await failureReason({ ...base, output: "checksum mismatch", stage: "install" })).toBeUndefined();
});

it("hands out how much of Claude is here in MB", async () => {
  const watch = watchInstall("claudeAgent", { home, size: async () => 3 * 1024 * 1024 });
  const stop = watch.start(1, () => {});
  put(1024 * 1024);
  await vi.advanceTimersByTimeAsync(2000);
  expect(watch.shown()).toEqual({ stage: "download", percent: 33, download: { version: "2.1.355", done: 1, total: 3 }, lines: [] });
  put(3 * 1024 * 1024);
  await vi.advanceTimersByTimeAsync(2000);
  expect(watch.shown()).toEqual({ stage: "install", lines: [] });
  stop();
});

it("takes Grok's own percent, only from its first download, and never back", () => {
  const watch = watchInstall("grokAgent", { home });
  const at = (output: string) => { watch.printed(output); return watch.progress(); };
  expect(at("Installing Grok 1.0.112...")).toEqual({});
  expect(at("\r  Downloading... 4.5 MB / 45 MB (10%)\r  Downloading... 9 MB / 45 MB (20%)")).toEqual({ stage: "download", percent: 20 });
  expect(at("\r  Downloading... 4.5 MB / 45 MB (10%)")).toEqual({ stage: "download", percent: 20 });
  expect(at("\r  Downloading... 45 MB / 45 MB (100%)\n")).toEqual({ stage: "install" });
  expect(at("\r  Downloading... 1 MB / 40 MB (2%)")).toEqual({ stage: "install" });
});

it("shows an installer's lines as a terminal would", () => {
  expect(shownLines("\u001b[36mInstalling\u001b[0m\r\n\r  1%\r  2%\n\nwink-error WebException 80131509\nDone")).toEqual(["Installing", "  2%", "Done"]);
});

it.each([
  ["runs", ""],
  ["has ended before what it started", "process.exit(1)"],
])("ends everything an installer started when it %s, and nothing else", async (_name, then) => {
  vi.useRealTimers();
  const wait = "setInterval(() => {}, 1000)";
  const other = spawn(process.execPath, ["-e", wait], { stdio: "ignore", windowsHide: true });
  const began = Date.now();
  const child = spawn(process.execPath, ["-e", `
    const { pid } = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(wait)}], { stdio: "ignore", windowsHide: true });
    process.stdout.write(String(pid), () => { ${then || wait} });`], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, detached: process.platform !== "win32" });
  const closed = once(child, "close");
  try {
    const [pid] = await once(child.stdout!, "data");
    const runs = (id: number) => { try { return process.kill(id, 0); } catch { return false; } };
    expect(runs(Number(pid))).toBe(true);
    if (then) await closed;
    await endInstaller(child, began, closed);
    await closed;
    expect(runs(Number(pid))).toBe(false);
    expect(runs(other.pid!)).toBe(true);
  } finally {
    other.kill();
  }
}, 60_000);
