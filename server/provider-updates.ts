// Provider maintenance and update flow. See NOTICE.
import { spawn, type ChildProcess } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { providerVersion, type ProviderUpdate, type UpdateFailure, type UpdateProgress } from "../shared/provider-update.ts";
import { scrubbedEnv } from "./config.ts";
import type { EngineInstall, ProviderInstance } from "./contracts.ts";
import type { KeptLauncher } from "./engine-restore.ts";
import { augmentedPath, cliLauncher, findCliCandidates, resetCliPath, useUpdatedCli } from "./env-path.ts";
import { grokChannel } from "./grok-channel.ts";
import { failureReason, watchInstall, type InstallWatch } from "./install-watch.ts";
import { clearVersionCache, cliVersion, killCliTree, resolveCli } from "./procs.ts";
import { scrubSnagText } from "./team-snags.ts";
import { copyNote, copyStands, updateNotes, type UpdateNotes } from "./update-notes.ts";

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
}

interface Dependencies {
  nativeMuse(cli: string): boolean;
  latest(kind: string): Promise<string | null>;
  probe(cli: string, timeout?: number): Promise<ProbeResult>;
  /** Keeps new warm children of the engine from starting during the install; running work is never waited on. */
  hold(kind: string): (() => void) | Promise<() => void>;
  install(kind: string, command: string): Promise<InstallOutcome | void>;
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
  private running = new Map<string, Promise<ProviderUpdate>>();
  private offers = new Map<string, ProviderUpdate>();
  private recovering = new Map<string, Promise<void>>();
  private installs = new Map<string, number>();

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
    if (snapshot) instance.snapshot = opts =>
      this.startHelper(instance.driverKind, undefined, () => snapshot.call(instance, opts));
    if (refresh) Object.assign(instance, {
      refreshModels: () => this.startHelper(instance.driverKind, undefined, () => refresh.call(instance)),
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
  async check(row: Row, apply = false): Promise<ProviderUpdate | null> {
    const { driverKind: kind, cliDefault: cli } = row;
    const command = row.install?.command?.[process.platform as "darwin" | "linux" | "win32"];
    if (!feeds.has(kind) || !cli || (row.cli && row.cli !== cli) || row.accountOf || !command) return null;
    const joined = this.underway(kind, apply);
    if (joined) return joined;
    const answering = providerVersion(row.snapshot.version);
    if (row.snapshot.state !== "available" || !answering) return null;
    if (kind === "museAgent" && !this.deps.nativeMuse(cli)) return null;
    const latest = await this.release(kind);
    // One may have started, or ended, while the release was read.
    const started = this.underway(kind, apply);
    if (started) return started;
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

  private underway(kind: string, apply: boolean): Promise<ProviderUpdate> | ProviderUpdate | undefined {
    const run = this.running.get(kind);
    const offer = this.offers.get(kind);
    return run && offer && (apply ? run : { ...offer, status: "updating", ...this.deps.progress?.(kind) });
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

const watches = new Map<string, InstallWatch>();
export const installProgress = (kind: string) => watches.get(kind)?.progress();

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

export async function installProvider(kind: string, command: string): Promise<InstallOutcome> {
  if (process.env.VITEST) throw new Error("Tests must supply a fake installer");
  const env = scrubbedEnv(process.env);
  env.PATH = augmentedPath();
  if (kind === "claudeAgent" && process.platform === "win32") env.PATH = join(homedir(), ".local", "bin") + delimiter + env.PATH;
  env.CODEX_NON_INTERACTIVE = "1";
  env.MUSE_LOGIN = "0";
  delete env.GROK_DEPLOYMENT_KEY;
  if (kind === "grokAgent") env.GROK_CHANNEL = grokChannel() ?? undefined;
  // The bootstrap script exits when agy exists. Use the same in-place
  // updater as antigravity-auth-cli, without starting its sign-in flow.
  const launch = kind === "antigravityAgent" ? resolveCli("agy", ["update"])
    : process.platform === "win32"
      ? { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", windowsInstall(command)] }
      : { command: "/bin/bash", args: ["-o", "pipefail", "-c", command] };
  const watch = watchInstall(kind);
  watches.set(kind, watch);
  // No interactive prompt or terminal. Keep the engine held until the
  // installer exits, including when a stall requires stopping its children.
  const child = spawn(launch.command, launch.args, {
    env, cwd: homedir(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
  });
  // Windows ends it with Wink. Elsewhere it would go on unseen while the next start says it stopped.
  const stop = () => {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
  };
  if (process.platform !== "win32") process.once("exit", stop);
  try {
    return await waitForInstaller(child, watch);
  } catch (error) {
    // SAFETY: waitForInstaller rejects only through fail(), which adds these fields to the error.
    const outcome = error as InstallOutcome;
    // PowerShell quotes the script around the failing line; only what the installer said is worth keeping.
    const script = launch.args.at(-1) ?? "";
    outcome.output = (outcome.output ?? String(error)).split("\n").filter((line) => !line.trim() || !script.includes(line.trim())).join("\n");
    if (outcome.exited) void outcome.exited.then(() => watch.clean());
    else watch.clean();
    outcome.reason = await failureReason({
      output: outcome.output, stalled: Boolean(outcome.stalled), stage: watch.progress().stage, missing: watch.missing(),
      online: () => fetch(feeds.get(kind)!, { signal: AbortSignal.timeout(8000) }).then((response) => { void response.body?.cancel(); return true; }),
    });
    throw error;
  } finally {
    process.off("exit", stop);
    watches.delete(kind);
  }
}

/** Nothing moved for this long: the install is stuck. One that still moves may take as long as it needs. */
const STALL_MS = 300_000;
const OUTPUT_CHARS = 8192;

export function waitForInstaller(child: ChildProcess, watch?: Pick<InstallWatch, "start">) {
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return new Promise<InstallOutcome>((resolve, reject) => {
    let output = "";
    let stalled = false;
    let timer: NodeJS.Timeout | undefined;
    let escalation: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    const keep = (chunk: string) => { output = (output + chunk).slice(-OUTPUT_CHARS); };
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
      fail(error.message, { output: output + String(error) });
    });
    // Something the installer started can hold its output open after it ends.
    child.once("exit", (code) => { drain = setTimeout(() => finish(code), 2000); });
    child.once("close", finish);
  });
}
