import type { SpawnOptions } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

import { isPlainAccountFile } from "./account-file.ts";
import { canonicalAccountHome, type AccountContext } from "./account-policy.ts";
import { DATA_DIR, scrubbedEnv } from "./config.ts";
import type { RateLimitWindow } from "./contracts.ts";
import { spawnCli } from "./procs.ts";
import { baseAccount } from "./worker-resume.ts";

const window = z.object({
  utilization: z.number().finite().min(0).max(100),
  resets_at: z.string().refine((value) => Number.isFinite(Date.parse(value))).nullable(),
});
const rateLimits = z.looseObject({ five_hour: window.nullable(), seven_day: window.nullable() });
const usage = z.object({ rate_limits_available: z.literal(true), rate_limits: rateLimits });
const response = z.object({
  type: z.literal("control_response"),
  response: z.object({ subtype: z.literal("success"), request_id: z.string(), response: z.unknown() }),
});
const saved = z.object({
  oauthAccount: z.object({ accountUuid: z.string().optional() }).nullish(),
  cachedUsageUtilization: z.object({
    fetchedAtMs: z.number().finite(), utilization: z.record(z.string(), z.unknown()), accountUuid: z.string().optional(),
  }).nullish(),
});
type Saved = z.infer<typeof saved>;
type Report = { windows: RateLimitWindow[]; observedAt: string; singleWindow?: boolean };
type ProbeRead = { generation: number; retryAt: number; settled: boolean; observedAt?: number; pending: Promise<Report | undefined> };
// Stays empty, as for the driver's lean helpers: the CLI lists its start folder.
const LEAN_DIR = join(DATA_DIR, "helper");
// One per config dir and never killed, as claude.ts's auth check: the CLI can be renewing the OAuth token, and a renewal cut short signs the account out.
const running = new Map<string, ReturnType<typeof spawnCli>>();

// Model weeks gate limit waits on that model. Skip malformed ones.
function usageWindows(limits: z.infer<typeof rateLimits>) {
  return Object.entries(limits).flatMap(([id, value]) => {
    const parsed = id === "five_hour" || id.startsWith("seven_day") ? window.safeParse(value) : undefined;
    return parsed?.success ? [{
      id, usedPercent: parsed.data.utilization, resetsAt: parsed.data.resets_at === null ? null : Date.parse(parsed.data.resets_at),
      windowMinutes: id === "five_hour" ? 300 : 10080,
    }] : [];
  });
}

export function readClaudeUsage(cli: string, env: NodeJS.ProcessEnv, account?: AccountContext, valid?: () => boolean): Promise<RateLimitWindow[]> {
  const folder = canonicalAccountHome((account ?? baseAccount("claude", "claudeAgent", env)).home);
  if (running.has(folder)) return Promise.reject(new Error("Claude usage unavailable"));
  return new Promise((resolve, reject) => {
    if (!account) mkdirSync(LEAN_DIR, { recursive: true });
    const childEnv = scrubbedEnv(env);
    delete childEnv.CLAUDECODE;
    delete childEnv.CLAUDE_CODE_ENTRYPOINT;
    const options: SpawnOptions = { cwd: account?.home ?? LEAN_DIR, env: childEnv, stdio: ["pipe", "pipe", "pipe"] };
    const child = spawnCli(cli, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"],
      account ? { ...options, account, accountDriver: "claudeAgent" } : options);
    running.set(folder, child);
    const lines = createInterface({ input: child.stdout });
    let windows: RateLimitWindow[] | undefined;
    let ended = false;
    let settled = false;
    let requestId = "initialize";
    // Closing stdin lets the CLI save whatever it started, such as a renewed token, and exit on its own.
    const finish = (found?: RateLimitWindow[]) => {
      if (ended) return;
      ended = true;
      windows = found;
      lines.close();
      child.stdout.resume();
      child.stdin.end();
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (windows?.length) resolve(windows);
      else reject(new Error("Claude usage unavailable"));
    };
    const exited = () => {
      if (running.get(folder) === child) running.delete(folder);
      finish();
      settle();
    };
    const send = (request: object) => {
      try {
        child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: requestId, request })}\n`, (error) => { if (error) finish(); });
      } catch { finish(); }
    };
    // A CLI still running at the deadline is abandoned, not killed, and keeps its folder until it exits.
    const timer = setTimeout(() => { finish(); settle(); }, 15_000);
    child.stderr.resume();
    child.once("error", () => { if (child.pid === undefined) exited(); else finish(); });
    child.once("exit", exited);
    child.stdin.on("error", () => finish());
    child.stdout.on("error", () => finish());
    lines.on("error", () => finish());
    lines.on("line", (line) => {
      if (ended) return;
      try {
        const frame = z.object({ type: z.string() }).parse(JSON.parse(line));
        if (frame.type === "system") return;
        const message = response.parse(JSON.parse(line)).response;
        if (message.request_id !== requestId) throw new Error("Unexpected usage response");
        if (requestId === "initialize") {
          z.object({}).parse(message.response);
          if (valid && !valid()) return finish();
          requestId = "usage";
          send({ subtype: "get_usage", skip_behaviors: true });
        } else {
          finish(usageWindows(usage.parse(message.response).rate_limits));
        }
      } catch { finish(); }
    });
    send({ subtype: "initialize", hooks: {} });
  });
}

// The account boundary test allows only this read in a Claude account home.
function readClaudeUsageSave(home: string): Saved | undefined | null {
  const file = join(home, ".claude.json");
  try {
    if (lstatSync(home).isSymbolicLink() || !isPlainAccountFile(file)) return null;
    return saved.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? {} : undefined;
  }
}

// The CLI can answer from a save up to an hour old when the usage endpoint refuses.
function savedAt(before: Saved | undefined, after: Saved | undefined, windows: RateLimitWindow[], startedAt: number, receivedAt: number) {
  if (!after) return undefined;
  const reading = after.cachedUsageUtilization;
  if (!reading) return receivedAt;
  const { fetchedAtMs, utilization, accountUuid } = reading;
  const login = after.oauthAccount?.accountUuid ?? accountUuid;
  const previous = before?.oauthAccount?.accountUuid ?? before?.cachedUsageUtilization?.accountUuid;
  if ((previous && previous !== login) || (login && accountUuid && login !== accountUuid)) return undefined;
  const matches = windows.every(each => {
    const kept = window.safeParse(utilization[each.id]);
    return kept.success && kept.data.utilization === each.usedPercent
      && (kept.data.resets_at === null ? null : Date.parse(kept.data.resets_at)) === each.resetsAt;
  });
  const prior = before?.cachedUsageUtilization?.fetchedAtMs;
  if (prior === fetchedAtMs && prior > startedAt) return undefined;
  if (fetchedAtMs <= receivedAt) return matches ? fetchedAtMs : receivedAt;
  if (!before || !matches || (prior !== undefined && prior >= fetchedAtMs)) return undefined;
  const limits = rateLimits.safeParse(utilization);
  if (!limits.success || usageWindows(limits.data).length !== windows.length) return undefined;
  // Bound clock disagreement by this read and let a live limit during it win.
  return fetchedAtMs - receivedAt <= receivedAt - startedAt ? startedAt : undefined;
}

export function createClaudeUsageProbe(deps: {
  read?: typeof readClaudeUsage; now?: () => number; random?: () => number;
} = {}) {
  const now = deps.now ?? Date.now;
  const reads = new Map<string, ProbeRead>();
  let queue: Promise<unknown> = Promise.resolve();
  const probe = (cli: string, env: NodeJS.ProcessEnv, account: AccountContext | undefined, id = account?.id ?? "",
    { fresh, tap, maxAgeMs, binding }: { fresh?: boolean; tap?: boolean; maxAgeMs?: number; binding?: { valid(): boolean } } = {}) => {
    const generation = account?.generation ?? 0;
    const cached = reads.get(id);
    if (cached) {
      const sameGeneration = cached.generation === generation;
      // A tap reads again after any finished read; every other read, fresh included, waits out a failed one, which gives no retry hint.
      const stale = tap || (cached.observedAt !== undefined && (fresh || (sameGeneration && maxAgeMs !== undefined && now() - cached.observedAt >= maxAgeMs)));
      if (!cached.settled || (!stale && now() < cached.retryAt)) {
        return sameGeneration ? cached.pending : Promise.resolve(undefined);
      }
    }
    const entry: ProbeRead = { generation, retryAt: Infinity, settled: false, pending: Promise.resolve(undefined) };
    entry.pending = queue.then(async () => {
      entry.retryAt = now() + 300_000 + Math.floor((deps.random ?? Math.random)() * 30_000);
      try {
        if (binding && !binding.valid()) return undefined;
        const read = deps.read ?? readClaudeUsage;
        const home = account?.home ?? (env.CLAUDE_CONFIG_DIR || homedir());
        const before = readClaudeUsageSave(home);
        if (before === null) {
          if (reads.get(id) === entry) reads.delete(id);
          return undefined;
        }
        const startedAt = now();
        const windows = await (binding ? read(cli, env, account, binding.valid) : read(cli, env, account));
        const receivedAt = now();
        const after = readClaudeUsageSave(home) ?? undefined;
        const observedAt = savedAt(before, after, windows, startedAt, receivedAt);
        if (observedAt === undefined) {
          if (reads.get(id) === entry) reads.delete(id);
          return undefined;
        }
        entry.observedAt = receivedAt;
        // get_usage requires both keys. Only an explicit null can leave just one standard window.
        const singleWindow = windows.filter(w => w.id === "five_hour" || w.id === "seven_day").length === 1;
        return { windows, ...(singleWindow && { singleWindow }), observedAt: new Date(observedAt).toISOString() };
      } catch { return undefined; }
    });
    const settle = () => { entry.settled = true; };
    entry.pending.then(settle, settle);
    reads.set(id, entry);
    queue = entry.pending;
    return entry.pending;
  };
  return Object.assign(probe, { invalidate: (id: string) => { reads.delete(id); } });
}
