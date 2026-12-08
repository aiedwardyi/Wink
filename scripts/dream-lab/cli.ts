// Claude CLI calls for the dream lab: one headless `claude -p` per call on this PC's default login, a shared pool sized to free RAM and CPU,
// and a ledger of tokens and list cost per call kind. Prompts and replies stay in memory; the ledger keeps counts only.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { cpus, freemem } from "node:os";
import { dirname, join } from "node:path";

export const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" } as const;
export type ModelName = keyof typeof MODELS;
export type Usage = { input: number; cacheRead: number; cacheWrite: number; output: number; usd: number; calls: number; ms: number };
export type Reply = { text: string; usage: Usage; error: string | null };

export const zero = (): Usage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, usd: 0, calls: 0, ms: 0 });
export const addUsage = (to: Usage, from: Usage) => {
  for (const key of Object.keys(to) as (keyof Usage)[]) to[key] += from[key];
  return to;
};
/** fresh = what a prompt cache cannot discount: new input, cache writes and output. */
export const fresh = (usage: Usage) => usage.input + usage.cacheWrite + usage.output;
export const processed = (usage: Usage) => usage.input + usage.cacheWrite + usage.cacheRead + usage.output;

// a CLI child must not inherit this session's identity, the app's auth or a lab HOME: it runs as a plain CLI on the default login
const DROP = /^(?:CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CONFIG_DIR|ANTHROPIC_.*|ORBIT_.*|OMB_.*|EVAL_.*)$/i;
export function childEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !DROP.test(key)));
  // lab.ts points HOME at a throwaway folder for the server modules; the CLI needs the real one for its login
  if (process.env.LAB_REAL_HOME) env.HOME = process.env.LAB_REAL_HOME;
  if (process.env.LAB_REAL_USERPROFILE) env.USERPROFILE = process.env.LAB_REAL_USERPROFILE;
  // the default login can be a spent account; LAB_CLAUDE_CONFIG_DIR names the one to bill
  if (process.env.LAB_CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = process.env.LAB_CLAUDE_CONFIG_DIR;
  return env;
}

/** Concurrent CLI calls: about 220 MB each, leaving 4 GB free; at most 1.2 per logical CPU; 4..24. */
export function poolSize(free = freemem(), cores = cpus().length): number {
  const byRam = Math.floor((free - 4 * 1024 ** 3) / (220 * 1024 ** 2));
  return Math.max(4, Math.min(24, byRam, Math.floor(cores * 1.2)));
}

class Pool {
  size: number;
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(size: number) {
    this.size = size;
  }
  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.active >= this.size) await new Promise<void>((done) => this.waiting.push(done));
    this.active++;
    try {
      return await job();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

export const pool = new Pool(Number(process.env.LAB_POOL) || poolSize());

let ledgerFile: string | null = null;
const totals = new Map<string, Usage>();
export function useLedger(file: string) {
  mkdirSync(dirname(file), { recursive: true });
  ledgerFile = file;
}
export const spent = (kind?: string): Usage => {
  if (kind) return { ...(totals.get(kind) ?? zero()) };
  return [...totals.values()].reduce((sum, each) => addUsage(sum, each), zero());
};

let scratch = "";
export function useScratch(dir: string) {
  scratch = dir;
  mkdirSync(dir, { recursive: true });
}

const TRANSIENT = /\b(?:429|5\d\d)\b|overloaded|rate.?limit|timed? ?out|ECONNRESET|socket hang up|exited null/i;
const ACCOUNT_LIMIT = /\b(?:weekly|session) (?:usage )?limit\b/i;

export class EngineQuotaError extends Error {
  override name = "EngineQuotaError";
}
let quotaError: EngineQuotaError | undefined;

/** One fresh headless session: no tools, no settings, no MCP, no session file. kind tags the ledger row. */
export async function ask(o: { model: ModelName; system: string; prompt: string; kind: string; tag?: string; timeoutMs?: number; effort?: string; onError?: () => void }): Promise<Reply> {
  if (!scratch) throw new Error("useScratch first");
  if (quotaError) throw quotaError;
  let last: Reply = { text: "", usage: zero(), error: "not run" };
  for (let attempt = 0; attempt < 4; attempt++) {
    last = await pool.run(async () => {
      if (quotaError) throw quotaError;
      const reply = await once(o);
      if (reply.error !== null) o.onError?.();
      if (reply.error && ACCOUNT_LIMIT.test(reply.error)) quotaError ??= new EngineQuotaError(reply.error);
      return reply;
    });
    if (quotaError || o.onError || !last.error || !TRANSIENT.test(last.error)) break;
    await new Promise((done) => setTimeout(done, 3_000 * 2 ** attempt));
  }
  const row = totals.get(o.kind) ?? zero();
  totals.set(o.kind, addUsage(row, last.usage));
  if (ledgerFile) appendFileSync(ledgerFile, `${JSON.stringify({ at: Date.now(), kind: o.kind, tag: o.tag ?? null, model: o.model, ...last.usage, error: last.error ? last.error.slice(0, 80) : null })}\n`);
  if (quotaError) throw quotaError;
  return last;
}

let serial = 0;
function once(o: { model: ModelName; system: string; prompt: string; timeoutMs?: number; effort?: string }): Promise<Reply> {
  return new Promise((resolve) => {
    const id = `${process.pid}-${++serial}`;
    const sysFile = join(scratch, `sys-${id}.txt`);
    writeFileSync(sysFile, o.system);
    const started = Date.now();
    const args = ["-p", "--model", MODELS[o.model], "--output-format", "json", "--safe-mode", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", "--system-prompt-file", sysFile];
    if (o.effort) args.push("--effort", o.effort);
    const child = spawn(process.env.CLAUDE_CLI ?? "claude", args, { cwd: scratch, env: childEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: o.timeoutMs ?? 300_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
    const finish = (reply: Reply) => {
      try {
        // the system prompt holds note text: it never outlives the call
        writeFileSync(sysFile, "");
      } catch {}
      resolve(reply);
    };
    child.on("error", (error) => finish({ text: "", usage: { ...zero(), calls: 1, ms: Date.now() - started }, error: String(error) }));
    child.on("close", (code) => {
      const usage = { ...zero(), calls: 1, ms: Date.now() - started };
      try {
        const parsed = JSON.parse(stdout.slice(stdout.indexOf("{")));
        const used = parsed.usage ?? {};
        usage.input = used.input_tokens ?? 0;
        usage.cacheRead = used.cache_read_input_tokens ?? 0;
        usage.cacheWrite = used.cache_creation_input_tokens ?? 0;
        usage.output = used.output_tokens ?? 0;
        usage.usd = parsed.total_cost_usd ?? 0;
        if (parsed.is_error || code !== 0) return finish({ text: "", usage, error: String(parsed.result || parsed.api_error_status || `exited ${code}`) });
        return finish({ text: String(parsed.result ?? ""), usage, error: null });
      } catch {
        return finish({ text: "", usage, error: stderr.trim().slice(0, 300) || `exited ${code}` });
      }
    });
    child.stdin.end(o.prompt);
  });
}

/** The first JSON object in a reply; models wrap it in words or fences. */
export function jsonOf<T = unknown>(text: string): T | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}
