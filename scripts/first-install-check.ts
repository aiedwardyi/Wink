// Really installs every AI, and Git on Windows, the way the first setup does. Only for a machine that is
// thrown away afterwards: .github/workflows/first-install.yml runs it on a clean Windows PC and a clean Mac.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILT_IN_DRIVERS } from "../server/drivers/builtin.ts";
import { findCliCandidates } from "../server/env-path.ts";
import { checkCliVersion } from "../server/drivers/cli-version.ts";
import { addToUserPath, GIT_INSTALL, installProgress, installProvider, installShown, probeProvider, ProviderUpdates, removeHalf, stopInstallers } from "../server/provider-updates.ts";
import { updateNotes } from "../server/update-notes.ts";

if (process.env.WINK_THROWAWAY_MACHINE !== "1") throw new Error("This installs every AI for real. Set WINK_THROWAWAY_MACHINE=1 on a machine that is thrown away.");
const windows = process.platform === "win32";
const CLIS: Record<string, string> = { claudeAgent: "claude", codex: "codex", antigravityAgent: "agy", grokAgent: "grok", museAgent: "muse" };
const jobs = BUILT_IN_DRIVERS.flatMap((driver) => {
  const command = driver.install?.command?.[process.platform as "darwin" | "linux" | "win32"], cli = CLIS[driver.driverKind];
  return command && cli ? [{ kind: driver.driverKind as string, cli, command }] : [];
});
if (jobs.length !== Object.keys(CLIS).length) throw new Error(`Only ${jobs.map((job) => job.cli).join(", ")} can be installed here`);
if (windows) jobs.push({ kind: "git", cli: "git", command: GIT_INSTALL });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const closing = process.env.WINK_CLOSE_DURING;
const data = process.env.WINK_CHECK_DATA ?? mkdtempSync(join(tmpdir(), "first-install-"));
/** What Wink knows at a start: only its notes on disk. */
function start() {
  const notes = updateNotes(data);
  const updates = new ProviderUpdates({
    nativeMuse: () => true, hold: () => () => {}, latest: async () => null, probe: probeProvider, install: installProvider, progress: installProgress, shown: installShown, userPath: addToUserPath, notes,
  });
  const row = (kind: string, cli: string) => {
    const instance = {
      driverKind: kind,
      snapshot: async () => (await checkCliVersion(cli, { env: process.env, timeout: 120_000 })).failure ?? { state: "available" as const },
    };
    updates.guardHelpers(instance);
    return instance.snapshot();
  };
  return { notes, updates, row };
}

/** Every process with its parent and when it started: its number alone soon belongs to another one. */
function processes() {
  const out = windows
    ? spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }) $($_.Name)\" }"], { encoding: "utf8" })
    : spawnSync("ps", ["-axo", "pid=,ppid=,lstart=,comm="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return out.stdout.trim().split(/\r?\n/).map((line) => line.trim().split(/\s+/)).map(([pid, parent, ...rest]) => ({
    pid: Number(pid), parent: Number(parent), born: windows ? Number(rest.shift()) : Date.parse(rest.splice(0, 5).join(" ")), name: rest.join(" "),
  }));
}

// The second copy of this script: a Wink that is closed while one install runs.
if (closing) {
  const { kind, cli, command } = jobs.find((job) => job.kind === closing)!;
  const { updates } = start();
  updates.install(kind, cli, command);
  while (!installProgress(kind) && updates.pending(kind)) await pause(100);
  await pause(3000);
  const all = processes(), tree = all.filter(({ pid }) => pid === process.pid);
  // One older than the parent it names belongs to an ended process that had the same number.
  for (const { pid, born } of tree) tree.push(...all.filter((each) => each.parent === pid && each.born >= born));
  writeFileSync(join(data, "closed.json"), JSON.stringify(updates.pending(kind) ? tree.slice(1) : []));
  stopInstallers();
  process.exit(0);
}

let failed = 0;
function check(ok: boolean, what: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok" : "NOT OK"}: ${what}`);
}
const programs = windows ? join(process.env.LOCALAPPDATA!, "Programs") : "";
const theirs = windows ? ["Git", "Git.new"].map((name) => join(programs, name, "notes.txt")) : [];
for (const file of theirs) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "somebody else's");
}
for (const { kind, cli, command } of jobs) {
  if (findCliCandidates(cli).length) { console.log(`${cli}: here before the install, so nothing is proven`); failed++; continue; }
  // Closed twice, so an install that starts right after a half one is proven as well.
  for (const time of ["", " again"]) {
    spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], { stdio: "inherit", env: { ...process.env, WINK_CLOSE_DURING: kind, WINK_CHECK_DATA: data } });
    const open: ReturnType<typeof processes> = JSON.parse(readFileSync(join(data, "closed.json"), "utf8"));
    if (!open.length) { console.log(`${cli}: ended before it could be closed${time}`); continue; }
    const { notes, row } = start(), closed = Date.now();
    const same = (now: typeof open, born: boolean) => now.filter((each) => open.some((old) => old.pid === each.pid && old.name === each.name && (old.born === each.born) === born)).map((each) => each.name);
    let now = processes();
    const strangers = same(now, false);
    while (same(now, true).length && Date.now() - closed < 5000) { await pause(200); now = processes(); }
    const left = same(now, true);
    check(!left.length, `${cli}: closed in the middle${time}, ${open.length} processes before, still there after ${Date.now() - closed} ms: ${left.join(", ") || "none"}${strangers.length ? `; their numbers went to a new ${strangers.join(", ")}` : ""}`);
    const first = notes.get(kind)?.first;
    if (first) await removeHalf(kind, first);
    if (windows) {
      const half = [programs, join(programs, "muse"), tmpdir()].flatMap((dir) => existsSync(dir) ? readdirSync(dir) : []).filter((name) => /^(Git-new-|\.muse-update(\.|-lock$))/.test(name));
      check(!half.length, `${cli}: half files after the next start${time}: ${half.join(", ") || "none"}`);
    }
    if (kind !== "git") {
      const { cliMissing, state } = await row(kind, cli);
      check(cliMissing === true || state === "available", `${cli}: ${state === "available" ? "was complete and answers" : "offers Install again"} after the next start${time}`);
    }
  }
  const { updates, row } = start();
  const started = Date.now(), percents = new Set<number>();
  updates.install(kind, cli, command);
  let run = updates.firstInstalls()[kind]!;
  while (run.status === "installing") {
    if (run.percent !== undefined) percents.add(run.percent);
    await pause(1000);
    run = updates.firstInstalls()[kind]!;
  }
  if (run.status !== "installed") failed++;
  console.log(`${cli}: ${run.status} ${run.reason ?? ""} after ${Math.round((Date.now() - started) / 1000)} s, percent ${percents.size ? [...percents].join(" ") : "never known"}`);
  console.log(`  at ${findCliCandidates(cli).join(", ") || "nowhere"}`);
  for (const line of run.lines) console.log(`  | ${line}`);
  if (kind !== "git") for (const [when, now] of [["now", row], ["after a restart", start().row]] as const) check((await now(kind, cli)).state === "available", `${cli}: answers ${when}`);
}
if (windows) {
  const git = findCliCandidates("git")[0] ?? "", bash = join(dirname(git), "..", "bin", "bash.exe");
  check(git.startsWith(programs) && existsSync(bash), `Git Bash beside the Git found, ${bash}`);
  for (const file of theirs) check(existsSync(file) && readFileSync(file, "utf8") === "somebody else's" && readdirSync(dirname(file)).length === 1, `${dirname(file)} is as it was`);
}
console.log(failed ? `${failed} not as they should be` : "all installed");
process.exit(failed ? 1 : 0);
