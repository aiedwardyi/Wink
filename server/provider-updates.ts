// Provider maintenance and update flow. See NOTICE.
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { userPathLines } from "../electron/user-path.mjs";
import { providerVersion, type FirstInstall, type ProviderUpdate, type UpdateFailure, type UpdateProgress } from "../shared/provider-update.ts";
import { ownGitDirs } from "../shared/windows-path.mjs";
import { scrubbedEnv } from "./config.ts";
import { cliNotFound, type EngineInstall, type ProviderInstance } from "./contracts.ts";
import type { KeptLauncher } from "./engine-restore.ts";
import { augmentedPath, cliLauncher, findCliCandidates, resetCliPath, useUpdatedCli } from "./env-path.ts";
import { grokChannel } from "./grok-channel.ts";
import { endInstaller, failureReason, memoryMoves, shownLines, watchInstall, windowsProcesses, type InstallWatch } from "./install-watch.ts";
import { clearVersionCache, cliVersion, killCliTree, resolveCli } from "./procs.ts";
import { scrubSnagText } from "./team-snags.ts";
import { copyNote, copyStands, updateNotes, type UpdateNotes } from "./update-notes.ts";
import { GIT_RELEASE, UnknownList, editPath, onceFree, putOnUserPath, windowsInstaller, type WindowsJob } from "./windows-installs.ts";

const feeds = new Map([
  ["codex", "https://releases.openai.com/codex/channels/latest"],
  ["claudeAgent", "https://downloads.claude.ai/claude-code-releases/latest"],
  ["grokAgent", "https://x.ai/cli/"],
  ["museAgent", "https://api.meta.ai/muse-code/channels/muse-stable"],
]);
const os = process.platform === "win32" ? "windows" : process.platform;
const arch = process.arch === "x64" ? "amd64" : process.arch;
if (arch === "arm64" || arch === "amd64") {
  feeds.set("antigravityAgent", "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/" + os + "_" + arch + ".json");
}

const aborted = (signal: AbortSignal) => new Promise<never>((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

function newer(latest: string, installed: string) {
  const current = installed.split(/\.|-R/i).map(Number);
  const next = latest.split(/\.|-R/i).map(Number);
  for (let i = 0; i < Math.max(current.length, next.length); i++) {
    const delta = (next[i] ?? 0) - (current[i] ?? 0);
    if (delta) return delta > 0;
  }
  return false;
}

export async function latestRelease(kind: string): Promise<string | null> {
  const channel = kind === "grokAgent" ? grokChannel() : "";
  const url = feeds.get(kind);
  if (!url || channel === null) return null;
  const response = await fetch(url + channel, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) return null;
  const body = await response.text();
  const value = kind === "codex" ? JSON.parse(body).tag_name?.replace(/^rust-v/, "")
    : kind === "museAgent" || kind === "antigravityAgent" ? JSON.parse(body).version : body.trim();
  return typeof value === "string" && providerVersion(value) === value ? value : null;
}

interface Row {
  driverKind: string;
  accountOf?: string;
  cli?: string;
  cliDefault?: string;
  snapshot: { state: string; version?: string | null };
  install?: EngineInstall;
}

export const PROBE_TIMEOUT = Symbol("probe-timeout");
type ProbeResult = string | null | typeof PROBE_TIMEOUT;
/** A virus scan of a new 300 MB program can hold its first start this long. */
const SLOW_PROBE_MS = 120_000;

export interface InstallOutcome {
  code: number | null;
  /** The last lines it printed. */
  output: string;
  stalled?: boolean;
  reason?: UpdateFailure;
  /** Set when it was told to stop and may still be writing. */
  exited?: Promise<void>;
  /** The system refused to start it at all. */
  unstarted?: boolean;
}

/** A first install: `signal` ends it, and `id` names the files it makes. */
interface FirstRun { signal: AbortSignal; id: string; at: number }

interface Dependencies {
  nativeMuse(cli: string): boolean;
  latest(kind: string): Promise<string | null>;
  probe(cli: string, timeout?: number): Promise<ProbeResult>;
  /** Keeps new warm children of the engine from starting during the install; running work is never waited on. */
  hold(kind: string): (() => void) | Promise<() => void>;
  install(kind: string, command: string, first?: FirstRun): Promise<InstallOutcome | void>;
  /** What the running first install of this AI shows. */
  shown?(kind: string): Omit<FirstInstall, "status"> | undefined;
  /** Lets programs outside Wink find the AI that was just installed. */
  userPath?(kind: string): Promise<void>;
  /** How far the running install of this AI is. */
  progress?(kind: string): UpdateProgress | undefined;
  notes?: UpdateNotes;
  /** Told how each install ended. */
  ended?(kind: string, status: ProviderUpdate["status"], outcome: InstallOutcome): void;
  /** Notes the launcher in use, on disk too, to put it back when the install left it unusable. */
  keep?(cli: string, kind: string): KeptLauncher;
}

export class ProviderUpdates {
  private releases = new Map<string, { until: number; value: Promise<string | null> }>();
  private running = new Map<string, Promise<ProviderUpdate | void>>();
  private offers = new Map<string, ProviderUpdate>();
  private recovering = new Map<string, Promise<void>>();
  private installs = new Map<string, number>();
  private firsts = new Map<string, { cli: string; state: FirstInstall; stop: AbortController }>();

  private readonly deps: Dependencies;
  private readonly notes: UpdateNotes;
  constructor(deps: Dependencies) {
    this.deps = deps;
    this.notes = deps.notes ?? updateNotes();
  }

  pending(kind: string): Promise<ProviderUpdate | void> | undefined {
    return this.running.get(kind) ?? this.recovering.get(kind);
  }

  private probeVersion(result: ProbeResult) {
    return result === PROBE_TIMEOUT ? null : providerVersion(result);
  }

  // Helpers can be selected before installation and run without a warm child.
  // Not permission review: it answers a reply already running, and waiting out its deadline hands the ask to the person.
  guardHelpers(instance: Pick<ProviderInstance, "driverKind"> &
    Partial<Pick<ProviderInstance, "generateText" | "snapshot" | "refreshModels">>) {
    const generate = instance.generateText;
    const snapshot = instance.snapshot;
    const refresh = instance.refreshModels;
    if (generate) instance.generateText = (prompt, opts) =>
      this.startHelper(instance.driverKind, opts?.signal, () => generate.call(instance, prompt, opts));
    if (snapshot) instance.snapshot = async opts => {
      const first = this.firsts.get(instance.driverKind);
      // A list of AIs never waits for a first install, and a half one never counts.
      if (first?.state.status === "installing") return cliNotFound(first.cli);
      const answer = await this.startHelper(instance.driverKind, undefined, () => snapshot.call(instance, opts));
      const half = this.notes.get(instance.driverKind)?.first;
      // One that ended half way can leave a launcher that never answers: only "not found" offers Install.
      if (half && answer.state === "unavailable") return cliNotFound(half.cli);
      if (half && answer.state === "available") this.notes.set(instance.driverKind, null);
      return answer;
    };
    if (refresh) Object.assign(instance, {
      refreshModels: async () => {
        if (this.firsts.get(instance.driverKind)?.state.status === "installing") return;
        await this.startHelper(instance.driverKind, undefined, () => refresh.call(instance));
      },
    });
  }

  private async startHelper<T>(kind: string, signal: AbortSignal | undefined, launch: () => Promise<T>) {
    for (let update = this.pending(kind); update; update = this.pending(kind)) {
      await (signal ? Promise.race([update, aborted(signal)]) : update);
    }
    signal?.throwIfAborted();
    return launch();
  }

  private release(kind: string) {
    const cached = this.releases.get(kind);
    if (cached && cached.until > Date.now()) return cached.value;
    const value = this.deps.latest(kind).catch(() => null);
    this.releases.set(kind, { until: Date.now() + 60 * 60_000, value });
    void value.then((version) => {
      if (!version && this.releases.get(kind)?.value === value) this.releases.delete(kind);
    });
    return value;
  }

  // GET is a dry run. Only a PC-local POST can reach the installer, with a
  // command from a built-in driver. Never run an account's custom CLI or login.
  // `fresh`: the person pressed Update, so a release read before must not say that there is none.
  async check(row: Row, apply = false, fresh = apply): Promise<ProviderUpdate | null> {
    const { driverKind: kind, cliDefault: cli } = row;
    const command = row.install?.command?.[process.platform as "darwin" | "linux" | "win32"];
    if (!feeds.has(kind) || !cli || (row.cli && row.cli !== cli) || row.accountOf || !command) return null;
    const joined = this.underway(kind, apply);
    if (joined) return joined;
    const answering = providerVersion(row.snapshot.version);
    if (row.snapshot.state !== "available" || !answering) return null;
    if (kind === "museAgent" && !this.deps.nativeMuse(cli)) return null;
    let latest = await this.release(kind);
    if (fresh && !(latest && newer(latest, answering))) {
      this.releases.delete(kind);
      latest = await this.release(kind);
    }
    // One may have started, or ended, while the release was read.
    const started = this.underway(kind, apply);
    if (started) return started;
    if (this.running.has(kind)) return null;
    const { installed, failed } = this.settled(kind, answering);
    if (failed && (!apply || !latest)) {
      return { status: "failed", installed, latest: latest && newer(latest, failed.to) ? latest : failed.to, reason: apply ? "offline" : failed.reason };
    }
    if (!latest || !newer(latest, installed)) {
      return newer(installed, answering) ? { status: "updated", installed, latest: installed } : null;
    }
    const offer: ProviderUpdate = { installed, latest, status: "available" };
    if (!apply) return offer;
    this.offers.set(kind, offer);
    this.notes.set(kind, { state: "updating", from: installed, to: latest });
    const run = this.update(kind, cli, command, offer).then((result) => {
      this.notes.set(kind, result.status === "current" ? null : {
        state: result.status === "updated" ? "updated" : "failed",
        from: installed, to: result.status === "updated" ? result.installed ?? latest : latest, reason: result.reason,
        ...(result.status === "updated" && { copy: copyNote(cliLauncher(cli)) }),
      });
      return result;
    }).finally(() => {
      this.running.delete(kind);
      this.offers.delete(kind);
    });
    this.running.set(kind, run);
    return run;
  }

  /** The person put a failed update off: it may be offered afresh later. */
  dismiss(kind: string) {
    if (!this.running.has(kind) && this.notes.get(kind)?.state === "failed") this.notes.set(kind, null);
  }

  /** Starts an AI's first install. One that runs already goes on alone, as does an update.
   * `signIn` is the account whose sign-in a window of Wink starts at the end. */
  install(kind: string, cli: string, command: string, signIn?: string) {
    if (this.running.has(kind)) return;
    const stop = new AbortController();
    const first = { cli, stop, state: { status: "installing", lines: [], ...(signIn && { signIn }) } as FirstInstall };
    const own = { id: randomUUID(), at: Date.now() };
    this.firsts.set(kind, first);
    const note = (ended?: true) => this.notes.set(kind, { state: "installing", from: null, to: "", first: { cli, ...own, ended } });
    note();
    this.running.set(kind, this.first(kind, cli, command, { signal: stop.signal, ...own }).then((state) => {
      first.state = { ...state, ...(signIn && { signIn }) };
      if (state.status === "installed" || kind === "git") this.notes.set(kind, null);
      else note(true);
    }).finally(() => { this.running.delete(kind); }));
  }

  /** Ends an AI's first install with everything it started, or forgets how it ended. */
  async cancel(kind: string) {
    const first = this.firsts.get(kind);
    if (!first) return;
    first.stop.abort();
    await this.running.get(kind);
    if (this.firsts.get(kind) === first) this.firsts.delete(kind);
  }

  /** Whether this AI's first install still counts: Cancel ends that at once, also while its installer still stops. */
  wanted(kind: string) {
    return this.firsts.get(kind)?.stop.signal.aborted === false;
  }

  /** Every first install since Wink started, by AI. */
  firstInstalls(): Record<string, FirstInstall> {
    return Object.fromEntries([...this.firsts].map(([kind, { state }]) =>
      [kind, state.status === "installing" ? { ...state, ...this.deps.shown?.(kind) } : state]));
  }

  private async first(kind: string, cli: string, command: string, run: FirstRun): Promise<FirstInstall> {
    let lines: string[] = [];
    const stopped = aborted(run.signal);
    stopped.catch(() => {});
    try {
      await Promise.race([this.recovering.get(kind), stopped]);
      if (this.probeVersion(await Promise.race([this.patient(cli), stopped]))) return { status: "installed", lines };
      run.signal.throwIfAborted();
      const outcome: InstallOutcome = await this.deps.install(kind, command, run)
        .then((done) => done ?? { code: 0, output: "" }, (error) => ({ output: String(error), ...error }));
      lines = shownLines(outcome.output);
      if (outcome.unstarted && !outcome.reason) return { status: "window", lines };
      // One that was stopped may still be writing.
      await outcome.exited;
      // What answers counts, not the exit code.
      if (this.probeVersion(await Promise.race([this.patient(cli), stopped]))) {
        void this.deps.userPath?.(kind).catch(() => {});
        return { status: "installed", lines };
      }
      return { status: "failed", lines, ...(outcome.reason && { reason: outcome.reason }) };
    } catch {
      return { status: "failed", lines };
    }
  }

  private underway(kind: string, apply: boolean): Promise<ProviderUpdate | null> | ProviderUpdate | undefined {
    const run = this.running.get(kind);
    const offer = this.offers.get(kind);
    return run && offer && (apply ? run.then((update) => update ?? null) : { ...offer, status: "updating", ...this.deps.progress?.(kind) });
  }

  /** What the last update leaves to say, given the version that answers now. */
  private settled(kind: string, answering: string) {
    const note = this.notes.get(kind);
    if (note?.state === "updated") {
      // One slow start can make an older copy answer; the new one is still there.
      if (copyStands(note)) return { installed: newer(note.to, answering) ? note.to : answering };
      this.notes.set(kind, null);
    } else if (note?.state === "failed") {
      if (newer(note.to, answering)) return { installed: answering, failed: note };
      this.notes.set(kind, null);
    }
    return { installed: answering };
  }

  /** A new program's first start can be slow; only a slow one is asked again, with more time. */
  private async patient(cli: string): Promise<ProbeResult> {
    const first = await this.deps.probe(cli);
    return first === PROBE_TIMEOUT ? this.deps.probe(cli, SLOW_PROBE_MS) : first;
  }

  // An installer that leaves an older copy (npm, Homebrew) first on PATH: run the copy it installed, and keep the other.
  private async updatedCopy(cli: string, latest: string) {
    for (const file of findCliCandidates(cli).slice(1)) {
      const version = this.probeVersion(await this.patient(file));
      if (!version || newer(latest, version)) continue;
      useUpdatedCli(cli, file);
      return version;
    }
    return null;
  }

  private async update(kind: string, cli: string, command: string, offer: ProviderUpdate): Promise<ProviderUpdate> {
    const failed = { ...offer, status: "failed" as const };
    try {
      await this.recovering.get(kind);
      // Work already running on this AI is not a reason to wait: each AI's installer puts the new
      // version next to the one in use, and running replies and worker panes keep their files.
      const before = this.probeVersion(await this.patient(cli));
      if (!before) return { ...failed, installed: null };
      if (!newer(offer.latest, before)) return { ...offer, installed: before, status: "current" };
      const release = await this.deps.hold(kind);
      let kept: KeptLauncher | undefined;
      let exited: Promise<void> | undefined;
      try {
        // Leave the existing installation in place. Even on a nonzero exit,
        // report the version that actually answers on PATH.
        kept = this.deps.keep?.(cli, kind);
        const attempt = (this.installs.get(kind) ?? 0) + 1;
        this.installs.set(kind, attempt);
        let ok = true;
        const outcome: InstallOutcome = await this.deps.install(kind, command).then((done) => done ?? { code: 0, output: "" }, (error) => {
          ok = false;
          exited = error?.exited;
          return { code: error?.code ?? null, output: error?.output ?? String(error), stalled: error?.stalled, reason: error?.reason };
        });
        const probed = await (exited ? this.deps.probe(cli) : this.patient(cli));
        let installed = this.probeVersion(probed);
        // A timed-out installer may still be writing: put the launcher back only after it exits.
        const noted = kept;
        if (exited && noted) void exited.then(() => this.putBack(cli, noted, () => this.installs.get(kind) === attempt));
        else if (probed !== PROBE_TIMEOUT && !installed && kept?.restore()) installed = this.probeVersion(await this.deps.probe(cli));
        if (ok && installed && newer(offer.latest, installed)) installed = await this.updatedCopy(cli, offer.latest) ?? installed;
        // What answers counts, not the exit code: a last step can fail after the new version is in place.
        const updated = !exited && installed && !newer(offer.latest, installed);
        const status = updated ? "updated" : "failed";
        this.deps.ended?.(kind, status, outcome);
        return { ...offer, installed, status, ...(!updated && outcome.reason && { reason: outcome.reason }) };
      } finally {
        if (!exited) kept?.settle();
        release();
      }
    } catch {
      return failed;
    }
  }

  /** Settles the launchers updates noted before Wink stopped during them, holding only those AIs until each settles. */
  recover(noted: { kind: string; cli: string; kept: KeptLauncher }[]): Promise<void> {
    const runs = noted.map(({ kind, cli, kept }) => {
      const run = (async () => {
        let release: (() => void) | undefined;
        try {
          release = await this.deps.hold(kind);
          await this.putBack(cli, kept);
        } catch {
          // Startup recovery runs unawaited; never leak a rejection or leave the AI held.
        } finally {
          release?.();
        }
      })().finally(() => {
        if (this.recovering.get(kind) === run) this.recovering.delete(kind);
      });
      this.recovering.set(kind, run);
      return run;
    });
    return Promise.all(runs).then(() => {});
  }

  private async putBack(cli: string, kept: KeptLauncher, owns = () => true) {
    const probed = await this.deps.probe(cli).catch(() => null);
    // A later Update owns the launcher, and its note, now.
    if (!owns()) return;
    // A slow first run (such as a virus scan) is not proof the new launcher is broken.
    if (probed !== PROBE_TIMEOUT && !this.probeVersion(probed)) kept.restore();
    kept.settle();
  }
}

export function probeProvider(cli: string, timeout = 10_000): Promise<ProbeResult> {
  resetCliPath(cli);
  clearVersionCache();
  const env = { ...scrubbedEnv(process.env), PATH: augmentedPath(), MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0", AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  return new Promise((resolve) => {
    cliVersion(cli, { env, timeout, stopOnTimeout: true }, (version, slow) => resolve(slow ? PROBE_TIMEOUT : version));
  });
}

// Windows words an error in the PC's language: its type and number are printed too, for failureReason. The exit code stays the installer's.
const windowsInstall = (command: string) => "try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; $ErrorActionPreference='Stop'; $done = $false; try { " +
  command + "; $done = $? } finally { foreach ($e in $Error) { for ($x = $e.Exception; $x; $x = $x.InnerException) { " +
  "[Console]::Error.WriteLine('wink-error ' + $x.GetType().Name + ' ' + $x.HResult.ToString('X8') + $(if ($x -is [Net.WebException]) { ' ' + $x.Status })) } } }; if (!$done) { exit 1 }";

/** With its output piped, Muse's launcher holds the whole download in memory, over 4 GB for 405 MB. In a hidden console of its own
 * it writes straight to the disk, as in the updates Muse starts by itself. What it says of an error comes back through a file. */
const inConsole = (command: string) => "$said = [IO.Path]::GetTempFileName(); try { " +
  `$run = Start-Process cmd.exe ('/d /c chcp 65001 >nul & ${command.replaceAll("'", "''")} 2>"' + $said + '"') -WindowStyle Hidden -Wait -PassThru` +
  " } finally { [Console]::Error.Write([IO.File]::ReadAllText($said)); Remove-Item $said }; if ($run.ExitCode) { exit $run.ExitCode }";

/** Git's usual installer asks for an administrator, the portable one of the same release does not.
 * It counts only once the unpacked folder has its final name. A folder "Git" without Git is somebody else's and stays. */
export const GIT_INSTALL = [
  "$ProgressPreference = 'SilentlyContinue'",
  "$programs = Join-Path $env:LOCALAPPDATA 'Programs'; $new = Join-Path $programs \"Git-new-$env:WINK_INSTALL\"",
  "$dir = Join-Path $programs $(if ($beside -or (Test-Path (Join-Path $programs 'Git'))) { \"Git-wink-$env:WINK_INSTALL\" } else { 'Git' })",
  "$arch = $(if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { '64-bit' })",
  `$latest = '${GIT_RELEASE}'`,
  "Write-Host \"> Invoke-RestMethod $latest\"",
  "$file = (Invoke-RestMethod $latest).assets | Where-Object name -like \"PortableGit-*-$arch.7z.exe\"",
  "$exe = Join-Path $env:TEMP \"Git-new-$env:WINK_INSTALL.exe\"",
  "Write-Host \"> Invoke-WebRequest $($file.browser_download_url)\"",
  "Invoke-WebRequest $file.browser_download_url -OutFile $exe -UseBasicParsing",
  "if ('sha256:' + (Get-FileHash $exe).Hash -ne $file.digest) { throw 'The download is damaged' }",
  "Write-Host \"> $($file.name) -y -o$new\"",
  // Its progress window stays hidden only when it is started hidden.
  "$unpack = Start-Process $exe \"-y -o`\"$new`\"\" -WindowStyle Hidden -Wait -PassThru",
  "Remove-Item $exe",
  "if ($unpack.ExitCode) { throw \"Unpacking stopped with $($unpack.ExitCode)\" }",
  // As the usual installer sets it: the portable one opens a window to choose at the first push.
  "& \"$new\\cmd\\git.exe\" config --system credential.helper manager",
  "[IO.Directory]::Move($new, $dir)",
].join("; ");
/** For a PC whose own Git does not answer: that one stays as it is. */
export const GIT_BESIDE = `$beside = $true; ${GIT_INSTALL}`;

/** Muse's launcher locks its folder while it downloads. Stopped, it leaves that lock, and the next install gives up on it without a word.
 * `left`: what a holder that no longer runs left behind, when it locked since `at`. */
async function museLock(programs: string, at = 0): Promise<{ holder: number; left: string[] } | null> {
  const dir = join(programs, "muse"), lock = join(dir, ".muse-update-lock");
  const made = await stat(lock).catch(() => null);
  if (!made || made.mtimeMs < at) return null;
  const read = () => readFile(join(lock, "pid"), "utf8").then(Number, () => 0);
  const holder = await read();
  const running = holder ? (await windowsProcesses()).get(holder) : undefined;
  // Another launcher took the lock while the processes were read.
  if (await read() !== holder) return museLock(programs, at);
  // Windows gives an ended process's number to a stranger.
  if (running && running.born <= made.mtimeMs) return { holder, left: [] };
  return { holder, left: [...(holder ? [join(dir, `.muse-update.${holder}.exe`)] : []), lock] };
}

const removeAll = async (paths: string[]) => {
  for (const path of paths) await rm(path, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
};

/** Frees Muse's lock for an install: a leftover one goes, an update that Muse runs by itself is waited for. */
async function museTurn(signal?: AbortSignal) {
  const programs = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs");
  if (!programs) return;
  // A lock without a number may be one just being made; the launcher settles that itself.
  for (let lock; (lock = await museLock(programs).catch(() => null))?.holder;) {
    const { holder, left } = lock;
    if (left.length) return removeAll(left);
    const ended = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$ErrorActionPreference='Stop'; $p = Get-Process -Id ${holder} -ErrorAction SilentlyContinue; if ($p) { $p.WaitForExit() }`],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, signal });
    // Only the waiting stops when nothing moves, never Muse's own update.
    await waitForInstaller(ended, { start: (_pid, moved) => watchInstall("museAgent").start(holder, moved) })
      .catch((error: InstallOutcome) => { throw Object.assign(error, error.stalled && { reason: "stopped" }); });
  }
}

/** Its installer copies the program straight into place, and does nothing while any file is there, also half a one. */
async function halfAgy(at: number) {
  const program = join(homedir(), ".local", "bin", "agy");
  const made = await stat(program).catch(() => null);
  if (!made || made.mtimeMs < at) return [];
  return await probeProvider(program) === null ? [program] : [];
}

/** Removes what an unfinished first install left and only that install wrote. After one that `ended` that is done: what is there now is somebody else's. */
export async function removeHalf(kind: string, { id, at, ended }: { id: string; at: number; ended?: boolean }, platform = process.platform) {
  if (ended) return;
  const programs = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs");
  let own: string[] = [];
  if (kind === "git") own = [join(tmpdir(), `Git-new-${id}.exe`), ...(programs ? [join(programs, `Git-new-${id}`)] : [])];
  else if (kind === "museAgent" && process.platform === "win32" && programs) own = (await museLock(programs, at).catch(() => null))?.left ?? [];
  else if (kind === "antigravityAgent" && platform !== "win32") own = await halfAgy(at).catch(() => []);
  await removeAll(own);
}

const watches = new Map<string, Pick<InstallWatch, "progress" | "shown">>();
export const installProgress = (kind: string) => watches.get(kind)?.progress();
export const installShown = (kind: string) => watches.get(kind)?.shown();

const localAppData = () => process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
const online = (kind: string) => fetch(feeds.get(kind) ?? GIT_RELEASE, { signal: AbortSignal.timeout(8000) })
  .then((response) => { void response.body?.cancel(); return true; });

/** Where the AIs that install without a script put their program. */
function windowsBin(kind: string) {
  const programs = join(localAppData(), "Programs");
  const dirs = { claudeAgent: [join(homedir(), ".local", "bin")], codex: [join(programs, "OpenAI", "Codex", "bin")], antigravityAgent: [join(localAppData(), "agy", "bin")],
    git: [...ownGitDirs(), join(programs, "Git", "cmd")] }[kind];
  return dirs?.find((dir) => existsSync(kind === "git" ? join(dir, "git.exe") : dir));
}

/** The installers only tell the person to add their folder. Hidden, so nothing says when it cannot be added. */
export function addToUserPath(kind: string): Promise<void> {
  if (process.env.VITEST) throw new Error("Tests must never write the user PATH");
  const bin = process.platform === "win32" && windowsBin(kind);
  if (bin) return putOnUserPath(bin).catch(() => {});
  const lines = process.platform === "win32" && ["grokAgent", "museAgent"].includes(kind) ? userPathLines(kind, "en") : [];
  if (!lines.length) return Promise.resolve();
  return editPath(() => new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", lines.join("\n")], { windowsHide: true }, () => resolve());
  }));
}

/** The end of an installer's output, safe to log and report. */
export function installLines(output: string) {
  let user = "";
  try { user = userInfo().username; } catch { /* no account entry */ }
  // PowerShell breaks long lines anywhere, also inside the folder name.
  const home = [...homedir()].map((char) => char.replace(/[\\^$.*+?()[\]{}|]/, "\\$&")).join("(?:\\r?\\n\\s*)?");
  return scrubSnagText(output.replace(new RegExp(home, "gi"), "~"), { home: homedir(), user }).split("\n").map((line) => line.trim()).filter(Boolean).slice(-12)
    // PowerShell's own words come after them and can be in any language.
    .sort((a, b) => Number(a.startsWith("wink-error")) - Number(b.startsWith("wink-error"))).join(" | ");
}

const stops = new Set<() => void>();
let stopping = false;
/** Ends every hidden first install before Wink does, and starts no other. */
export function stopInstallers() {
  stopping = true;
  for (const stop of stops) stop();
}

/** Installs with the maker's own program and no script; null when only his script knows the way. */
export async function installOnWindows(kind: string, install: (job: WindowsJob) => Promise<void>, env: NodeJS.ProcessEnv, first?: FirstRun): Promise<InstallOutcome | null> {
  const closing = new AbortController();
  const signal = first ? AbortSignal.any([first.signal, closing.signal]) : closing.signal;
  const halves = new Set<string>();
  let output = "", progress: UpdateProgress = {}, download: FirstInstall["download"], missing: number | null = null;
  let child: ChildProcess | undefined;
  const job: WindowsJob = {
    id: first?.id ?? randomUUID(), signal, halves, env, home: homedir(), local: localAppData(), temp: tmpdir(), stall: STALL_MS, hold: HOLD_MS, unseen: 15_000,
    // An x64 Wink on an ARM PC is told x64 by everything but the name of its processor.
    arm: process.arch === "arm64" || /^ARM/i.test(env.PROCESSOR_IDENTIFIER ?? ""),
    say(line) { output += line + "\n"; },
    show(now, part, left) {
      progress = { ...now, ...(now.percent !== undefined && { percent: Math.max(now.percent, progress.percent ?? 0) }) };
      download = part;
      missing = left ?? null;
    },
    addPath: (dir) => putOnUserPath(dir, /\\(?:\.bun|node_modules|npm)\\/.test(findCliCandidates(kind)[0] ?? "") ? "always" : "new").catch(() => {}),
    async run(program, args, how) {
      signal.throwIfAborted();
      const before = output;
      const own = await onceFree(job, program, () => new Promise<ChildProcess>((resolve, reject) => {
        const started = child = spawn(program, args, { env, cwd: homedir(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...how });
        started.once("spawn", () => resolve(started)).once("error", (error) => reject(Object.assign(error, { unstarted: true })));
      }));
      const end = () => killCliTree(own);
      signal.addEventListener("abort", end, { once: true });
      if (signal.aborted) end();
      try {
        return (await waitForInstaller(own, { start: watchInstall("", { work: memoryMoves() }).start, printed: (text) => { output = before + text; } })).output;
      } finally {
        signal.removeEventListener("abort", end);
      }
    },
  };
  const stop = () => {
    if (child?.pid && child.exitCode === null) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    closing.abort(new Error("Wink is closing"));
    for (const half of halves) try { rmSync(half, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the next install clears it */ }
  };
  stops.add(stop);
  process.once("exit", stop);
  watches.set(kind, { progress: () => ({ ...progress }), shown: () => ({ ...progress, ...(download && { download }), lines: shownLines(output) }) });
  try {
    await install(job);
    return { code: 0, output };
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof UnknownList) {
      console.warn(`[install] ${kind}: ${error.message}. The maker's own script goes on.`);
      return null;
    }
    // SAFETY: only read, and waitForInstaller, Node and the installers here give these fields when they give them at all.
    const { stalled = false, reason, cause, code, exited, unstarted } = error as Partial<InstallOutcome> & { cause?: unknown; code?: number | string | null };
    if (exited) void exited.then(() => removeAll([...halves]));
    const said = [output + String(error), ...[error, cause].flatMap((one) => one instanceof Error && "code" in one ? ["wink-error " + one.code + " " + one.message] : [])].join("\n");
    const why = reason ?? await failureReason({ output: said, stalled, stage: progress.stage, missing, online: () => online(kind) });
    // His script goes through each proxy that Windows knows, Node through none.
    if (why === "offline") return null;
    throw Object.assign(new Error("Provider installation failed", { cause: error }), { code: Number.isInteger(code) ? code : null, output: said, stalled, exited, unstarted, reason: why });
  } finally {
    await removeAll([...halves]);
    stops.delete(stop);
    process.off("exit", stop);
    watches.delete(kind);
  }
}

export async function installProvider(kind: string, command: string, first?: FirstRun): Promise<InstallOutcome> {
  if (process.env.VITEST) throw new Error("Tests must supply a fake installer");
  if (kind === "museAgent" && process.platform === "win32") await museTurn(first?.signal);
  first?.signal.throwIfAborted();
  if (stopping) throw new Error("Wink is closing");
  const env = scrubbedEnv(process.env);
  env.PATH = augmentedPath();
  if (kind === "claudeAgent" && process.platform === "win32") env.PATH = join(homedir(), ".local", "bin") + delimiter + env.PATH;
  env.CODEX_NON_INTERACTIVE = "1";
  env.MUSE_LOGIN = "0";
  if (first) env.WINK_INSTALL = first.id;
  delete env.GROK_DEPLOYMENT_KEY;
  if (kind === "grokAgent") env.GROK_CHANNEL = grokChannel() ?? undefined;
  // A command nobody here wrote is run as it stands.
  const install = process.platform === "win32" && (kind !== "git" || command === GIT_INSTALL || command === GIT_BESIDE)
    ? windowsInstaller(kind, { first: Boolean(first), beside: command === GIT_BESIDE }) : undefined;
  const done = install && await installOnWindows(kind, install, env, first);
  if (done) return done;
  first?.signal.throwIfAborted();
  // The bootstrap script exits when agy exists. Use the same in-place
  // updater as antigravity-auth-cli, without starting its sign-in flow.
  const launch = kind === "antigravityAgent" && !first ? resolveCli("agy", ["update"])
    : process.platform === "win32"
      ? { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", windowsInstall(kind === "museAgent" && !first ? inConsole(command) : command)] }
      : { command: "/bin/bash", args: ["-o", "pipefail", "-c", command] };
  const watch = watchInstall(kind, kind === "antigravityAgent" && process.platform === "win32" ? { work: memoryMoves() } : {});
  watches.set(kind, watch);
  const began = Date.now();
  // No interactive prompt or terminal. Keep the engine held until the
  // installer exits, including when a stall requires stopping its children.
  const child = spawn(launch.command, launch.args, {
    env, cwd: homedir(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
  });
  // Windows ends it with Wink, but not what it started. Elsewhere it would go on unseen while the next start says it stopped.
  const stop = () => {
    if (process.platform !== "win32") try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
    // Windows gives an ended process's number to a stranger.
    else if (child.exitCode === null) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  };
  if (first || process.platform !== "win32") {
    stops.add(stop);
    process.once("exit", stop);
  }
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let ending: Promise<void> | undefined;
  const end = () => ending ??= endInstaller(child, began, closed);
  first?.signal.addEventListener("abort", () => void end(), { once: true });
  try {
    const done = await waitForInstaller(child, watch);
    if (first?.signal.aborted) await end();
    return done;
  } catch (error) {
    if (first) await end();
    // SAFETY: waitForInstaller rejects only through fail(), which adds these fields to the error.
    const outcome = error as InstallOutcome;
    // PowerShell quotes the script around the failing line; only what the installer said is worth keeping.
    const script = launch.args.at(-1) ?? "";
    outcome.output = (outcome.output ?? String(error)).split("\n").filter((line) => !line.trim() || !script.includes(line.trim())).join("\n");
    if (outcome.exited) void outcome.exited.then(() => watch.clean());
    else watch.clean();
    if (first) await removeHalf(kind, first);
    if (first?.signal.aborted) throw error;
    outcome.reason = await failureReason({
      output: outcome.output, stalled: Boolean(outcome.stalled), stage: watch.progress().stage, missing: watch.missing(),
      online: () => online(kind),
    });
    throw error;
  } finally {
    stops.delete(stop);
    process.off("exit", stop);
    watches.delete(kind);
  }
}

/** Nothing moved for this long: the install is stuck. One that still moves may take as long as it needs. */
const STALL_MS = 300_000;
/** How long a virus scanner may look at a new program before the install gives up. */
const HOLD_MS = 60_000;
const OUTPUT_CHARS = 8192;

export function waitForInstaller(child: ChildProcess, watch?: Pick<InstallWatch, "start"> & Partial<Pick<InstallWatch, "printed">>) {
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return new Promise<InstallOutcome>((resolve, reject) => {
    let output = "";
    let stalled = false;
    let timer: NodeJS.Timeout | undefined;
    let escalation: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    const keep = (chunk: string) => {
      output = (output + chunk).slice(-OUTPUT_CHARS);
      watch?.printed?.(output);
    };
    for (const stream of [child.stdout, child.stderr]) stream?.setEncoding("utf8").on("data", keep);
    const fail = (message: string, more: Partial<InstallOutcome> = {}) =>
      reject(Object.assign(new Error(message), { code: child.exitCode, output, stalled, ...more }));
    const stop = () => {
      stalled = true;
      killCliTree(child);
      // Stopping the tree can stall too (taskkill has no deadline): fail the update so the engine is released.
      escalation = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            if (process.platform === "win32") child.kill();
            else if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch { /* already gone */ }
        }
        clearTimers();
        fail("Provider installation timed out", { exited });
      }, 10_000);
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(stop, STALL_MS);
    };
    arm();
    const unwatch = watch?.start(child.pid, () => { if (!stalled) arm(); });
    const clearTimers = () => {
      clearTimeout(timer);
      clearTimeout(escalation);
      clearTimeout(drain);
      unwatch?.();
    };
    const finish = (code: number | null) => {
      clearTimers();
      if (code === 0) resolve({ code, output });
      else fail("Provider installation failed", { code });
    };
    child.once("error", (error) => {
      clearTimers();
      fail(error.message, { output: output + String(error), unstarted: child.pid === undefined });
    });
    // Something the installer started can hold its output open after it ends.
    child.once("exit", (code) => { drain = setTimeout(() => finish(code), 2000); });
    child.once("close", finish);
  });
}
