// Provider maintenance and update flow. See NOTICE.
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { providerVersion, type ProviderUpdate } from "../shared/provider-update.ts";
import { scrubbedEnv } from "./config.ts";
import type { EngineInstall, ProviderInstance } from "./contracts.ts";
import type { KeptLauncher } from "./engine-restore.ts";
import { augmentedPath, findCliCandidates, resetCliPath, useUpdatedCli } from "./env-path.ts";
import { grokChannel } from "./grok-channel.ts";
import { clearVersionCache, cliVersion, killCliTree, resolveCli } from "./procs.ts";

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

const PROBE_TIMEOUT = Symbol("probe-timeout");
type ProbeResult = string | null | typeof PROBE_TIMEOUT;

interface Dependencies {
  nativeMuse(cli: string): boolean;
  latest(kind: string): Promise<string | null>;
  probe(cli: string): Promise<ProbeResult>;
  /** Keeps new warm children of the engine from starting during the install; running work is never waited on. */
  hold(kind: string): (() => void) | Promise<() => void>;
  install(kind: string, command: string): Promise<void>;
  /** Notes the launcher in use, on disk too, to put it back when the install left it unusable. */
  keep?(cli: string, kind: string): KeptLauncher;
}

export class ProviderUpdates {
  private releases = new Map<string, { until: number; value: Promise<string | null> }>();
  private running = new Map<string, Promise<ProviderUpdate>>();
  private recovering = new Map<string, Promise<void>>();
  private installs = new Map<string, number>();

  private readonly deps: Dependencies;
  constructor(deps: Dependencies) { this.deps = deps; }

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
    const installed = providerVersion(row.snapshot.version);
    if (!feeds.has(kind) || !cli || (row.cli && row.cli !== cli) || row.accountOf ||
        row.snapshot.state !== "available" || !installed || !command) return null;
    if (kind === "museAgent" && !this.deps.nativeMuse(cli)) return null;
    const latest = await this.release(kind);
    if (!latest || !newer(latest, installed)) return null;
    const offer: ProviderUpdate = { installed, latest, status: "available" };
    if (!apply) return offer;
    const existing = this.running.get(kind);
    if (existing) return existing;
    const run = this.update(kind, cli, command, offer).finally(() => this.running.delete(kind));
    this.running.set(kind, run);
    return run;
  }

  // An installer that leaves an older copy (npm, Homebrew) first on PATH: run the copy it installed, and keep the other.
  private async updatedCopy(cli: string, latest: string) {
    for (const file of findCliCandidates(cli).slice(1)) {
      const version = this.probeVersion(await this.deps.probe(file));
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
      const before = this.probeVersion(await this.deps.probe(cli));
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
        const ok = await this.deps.install(kind, command).then(() => true, (error: { exited?: Promise<void> }) => {
          exited = error?.exited;
          return false;
        });
        const probed = await this.deps.probe(cli);
        let installed = this.probeVersion(probed);
        // A timed-out installer may still be writing: put the launcher back only after it exits.
        const noted = kept;
        if (exited && noted) void exited.then(() => this.putBack(cli, noted, () => this.installs.get(kind) === attempt));
        else if (probed !== PROBE_TIMEOUT && !installed && kept?.restore()) installed = this.probeVersion(await this.deps.probe(cli));
        if (ok && installed && newer(offer.latest, installed)) installed = await this.updatedCopy(cli, offer.latest) ?? installed;
        const updated = ok && installed && !newer(offer.latest, installed);
        return { ...offer, installed, status: updated ? "updated" : "failed" };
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

export async function installProvider(kind: string, command: string) {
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
      ? { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "$ErrorActionPreference='Stop'; " + command] }
      : { command: "/bin/bash", args: ["-o", "pipefail", "-c", command] };
  // No interactive prompt or terminal. Keep the engine held until the
  // installer exits, including when a timeout requires stopping its children.
  await waitForInstaller(spawn(launch.command, launch.args, {
    env, cwd: homedir(), stdio: "ignore", windowsHide: true, detached: process.platform !== "win32",
  }));
}

export function waitForInstaller(child: ChildProcess) {
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return new Promise<void>((resolve, reject) => {
    let escalation: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      killCliTree(child);
      // Stopping the tree can stall too (taskkill has no deadline): fail the update so the engine is released.
      escalation = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            if (process.platform === "win32") child.kill();
            else if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch { /* already gone */ }
        }
        reject(Object.assign(new Error("Provider installation timed out"), { exited }));
      }, 10_000);
    }, 300_000);
    const clearTimers = () => {
      clearTimeout(timer);
      clearTimeout(escalation);
    };
    child.once("error", error => {
      clearTimers();
      reject(error);
    });
    child.once("close", (code) => {
      clearTimers();
      if (code === 0) resolve();
      else reject(new Error("Provider installation failed"));
    });
  });
}
