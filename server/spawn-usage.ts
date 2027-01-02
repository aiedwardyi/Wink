// Usage left for the engine a terminal_spawn launches.
import { modelBucket, modelLimitReached, percentLeft } from "../shared/usage-limits.ts";
import { modelReport } from "./limit-rotation.ts";
import { modelWeek } from "./limit-wait.ts";
import type { RateLimitsMap, RateLimitsReport } from "./rate-limits-store.ts";

type Engine = { name: string; instanceId: string };
type SpawnUsage = { line?: string; spent?: "five_hour" | "seven_day" | "other" };
export type SpawnAccount = { readonly id: string; readonly generation: number; readonly name: string };

// First words of the terminal_spawn templates, each with its engine's default instance.
const ENGINES = new Map<string, Engine>([
  ["claude", { name: "Claude", instanceId: "claude" }],
  ["codex", { name: "Codex", instanceId: "codex" }],
  ["grok", { name: "Grok", instanceId: "grok" }],
  ["agy", { name: "Gemini", instanceId: "antigravity" }],
  ["muse", { name: "Muse", instanceId: "muse" }],
]);
// The Gemini template on Windows leads with `$env:NAME='value'; `.
const ENV_STATEMENT = /^\s*\$env:(\w+)\s*=\s*(?:'[^']*'|"[^"]*"|[^\s;]+)\s*;/i;
// Each one points the CLI at another account than the default instance reads.
const OTHER_HOME = new Set(["CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]);
const STALE_MS = 5 * 60_000;
const REFRESH_CAP_MS = 3_000;
const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function spawnEngine(command: string): Engine | null {
  let rest = command;
  for (let statement = ENV_STATEMENT.exec(rest); statement; statement = ENV_STATEMENT.exec(rest)) {
    if (OTHER_HOME.has(statement[1].toUpperCase())) return null;
    rest = rest.slice(statement[0].length);
  }
  return ENGINES.get(rest.trimStart().split(/\s/, 1)[0]) ?? null;
}

function settleWithin(pending: Promise<unknown>, ms: number): Promise<void> {
  return Promise.race([
    pending.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
}

type Deps = {
  rateLimits: RateLimitsMap;
  save: (id: string, report: RateLimitsReport) => void;
  refresh: (instanceId: string, previous: RateLimitsReport | undefined) => Promise<{ report?: RateLimitsReport }>;
  environment: (instanceId: string) => Record<string, string> | undefined;
  nameOf?: (id: string, engine: string) => string;
  now?: () => number;
};

export const refresher = (deps: Pick<Deps, "rateLimits" | "save" | "refresh">) => async (instanceId: string) => {
  const result = await deps.refresh(instanceId, deps.rateLimits.get(instanceId));
  const current = deps.rateLimits.get(instanceId);
  if (result.report && (!current || Date.parse(result.report.observedAt) >= Date.parse(current.observedAt))) {
    deps.rateLimits.set(instanceId, result.report);
    deps.save(instanceId, result.report);
  }
};

/** Refreshes each reading older than STALE_MS, all at once and each within the cap; one still out keeps its old reading. */
export function createStaleRefresh(deps: Pick<Deps, "rateLimits" | "save" | "refresh" | "now">) {
  const now = deps.now ?? Date.now;
  const refreshed = refresher(deps);
  return async (ids: string[]) => {
    await Promise.all(ids.map((id) => {
      const report = deps.rateLimits.get(id);
      return report && now() - Date.parse(report.observedAt) > STALE_MS ? settleWithin(refreshed(id), REFRESH_CAP_MS) : undefined;
    }));
  };
}

export function createSpawnUsage(deps: Deps) {
  const now = deps.now ?? Date.now;
  const refreshed = refresher(deps);
  return async (command: string, account?: SpawnAccount, model = ""): Promise<SpawnUsage> => {
    const engine = account ? { name: account.name, instanceId: account.id } : spawnEngine(command);
    // Legacy panes do not inherit the instance's account environment.
    if (!engine || (!account && Object.keys(deps.environment(engine.instanceId) ?? {}).some((name) => OTHER_HOME.has(name.toUpperCase())))) return {};
    const report = deps.rateLimits.get(engine.instanceId);
    if (!report || !(now() - Date.parse(report.observedAt) <= STALE_MS)) await settleWithin(refreshed(engine.instanceId), REFRESH_CAP_MS);
    const at = now();
    const current = modelReport(deps.rateLimits.get(engine.instanceId), model);
    // A passed reset makes the last fill history, so that window drops out.
    const live = (current?.windows ?? []).filter((window) => window.resetsAt === null || window.resetsAt > at);
    const matches = (id: string, span: string) => id === span || (id.endsWith(`:${span}`) && modelBucket(id, model));
    const session = live.filter(window => matches(window.id, "five_hour")).sort((a, b) => b.usedPercent - a.usedPercent)[0];
    const week = modelWeek(model);
    const weekly = live.filter(window => matches(window.id, "seven_day") || window.id === week)
      .sort((a, b) => b.usedPercent - a.usedPercent)[0];
    const fresh = current !== undefined && at - Date.parse(current.observedAt) <= STALE_MS;
    const spent: SpawnUsage["spent"] = !fresh ? undefined : weekly && weekly.usedPercent >= 100 ? "seven_day" : session && session.usedPercent >= 100 ? "five_hour"
      : modelLimitReached(current.windows, model, at) ? "other" : undefined;
    if (!session && !weekly) return { spent };
    const text = [
      session && `5h ${percentLeft(session)}%${session.resetsAt === null ? "" : ` (resets ${CLOCK.format(session.resetsAt)})`}`,
      weekly && `weekly ${percentLeft(weekly)}%`,
    ].filter(Boolean).join(", ");
    const name = deps.nameOf?.(engine.instanceId, engine.name) ?? engine.name;
    return { line: `${name} usage left: ${text}.`, spent };
  };
}
