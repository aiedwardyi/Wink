// Newest subscription-window report per engine instance, persisted so usage
// bars survive a restart. Shape on disk mirrors the live map.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import type { RateLimitWindow } from "./contracts.ts";

export type RateLimitsReport = { windows: RateLimitWindow[]; poolWindows?: RateLimitWindow[]; observedAt: string; singleWindow?: boolean; planType?: string; noteLimit?: { resetsAt: number | null } };
export type RateLimitsMap = Map<string, RateLimitsReport>;

// A refresh can be timestamped at completion, after a live hit replaced the report it started with.
export function supersededByHit(initial: RateLimitsReport | undefined, current: RateLimitsReport, report?: RateLimitsReport) {
  return (initial !== current || (report !== undefined && Date.parse(report.observedAt) === Date.parse(current.observedAt)))
    && current.windows.some(window => window.usedPercent >= 100);
}

// Claude live events can omit a window. Only a full reading can establish a one-window plan.
export function liveRateLimits(event: Pick<RateLimitsReport, "windows" | "singleWindow" | "planType"> & { provider: string },
  observedAt: string, current?: RateLimitsReport): RateLimitsReport {
  const singleWindow = event.singleWindow || (event.provider === "claudeAgent" && current?.singleWindow &&
    event.windows.every(w => (w.id !== "five_hour" && w.id !== "seven_day") || current.windows.some(old => old.id === w.id)));
  const planType = event.planType ?? current?.planType;
  return { windows: event.windows, observedAt, ...(planType && { planType }), ...(singleWindow && { singleWindow }) };
}

export function observedRateLimits(report: RateLimitsReport | undefined): RateLimitsReport | undefined {
  return report?.noteLimit && !report.windows.length ? undefined : report;
}

const windowSchema = z.object({
  id: z.string(),
  usedPercent: z.number().finite(),
  resetsAt: z.number().finite().nullable(),
  windowMinutes: z.number().finite().optional(),
  otherPoolLeft: z.boolean().optional(),
});
const reportSchema = z.object({
  windows: z.array(windowSchema),
  poolWindows: z.array(windowSchema).optional(),
  singleWindow: z.boolean().optional(),
  planType: z.string().optional(),
  observedAt: z.string().refine((value) => !Number.isNaN(Date.parse(value))),
  noteLimit: z.object({ resetsAt: z.number().finite().nullable() }).optional(),
});
const fileSchema = z.record(z.string(), reportSchema);

function rateLimitsFile(dataDir: string): string {
  return join(dataDir, "rate-limits.json");
}

export function loadRateLimits(dataDir: string): RateLimitsMap {
  try {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(rateLimitsFile(dataDir), "utf8")));
    if (!parsed.success) return new Map();
    return new Map(Object.entries(parsed.data));
  } catch {
    return new Map();
  }
}

export function saveRateLimits(map: RateLimitsMap, dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileAtomic(rateLimitsFile(dataDir), JSON.stringify(Object.fromEntries(map), null, 2), { mode: 0o600 });
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

export function scheduleSaveRateLimits(map: RateLimitsMap, dataDir: string, delayMs = 1_000): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      saveRateLimits(map, dataDir);
    } catch (error) {
      console.error("rate-limits: persist failed", error);
    }
  }, delayMs);
}
