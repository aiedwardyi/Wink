import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";

// Its own file: profile-sync.json and the Google binding are parsed strictly by older builds.
const ANALYTICS_FILE = "analytics.json";
const savedChoice = z.object({ enabled: z.boolean().nullable(), period: z.number().int().nonnegative().optional() });
type AnalyticsChoice = z.infer<typeof savedChoice>;

/** enabled null: no choice saved, so the default applies. No period: a file from before periods, or no file. */
export function loadAnalyticsChoice(dataDir: string): AnalyticsChoice {
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(join(dataDir, ANALYTICS_FILE), "utf8"));
  } catch {
    return { enabled: null };
  }
  return savedChoice.safeParse(saved).data ?? { enabled: false };
}

export function loadAnalyticsConsent(dataDir: string, unset = false): boolean {
  return loadAnalyticsChoice(dataDir).enabled ?? unset;
}

export function saveAnalyticsConsent(dataDir: string, enabled: boolean | null, period: number): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileAtomic(join(dataDir, ANALYTICS_FILE), JSON.stringify({ enabled, period }, null, 2));
}
