// Rate-limit window checks shared by the client and server code.
import type { RateLimitWindow } from "../server/contracts.ts";

/** True when a stored cost is a real number (not null, NaN, or Infinity). */
export function hasFiniteCost(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** True when the provider gave a reset time and it has passed: the fill
 * level was read before the reset, so it no longer describes the window. */
export function windowExpired(resetsAt: number | null | undefined, now = Date.now()): boolean {
  return hasFiniteCost(resetsAt) && resetsAt <= now;
}

export function modelLimitReached(
  windows: readonly Pick<RateLimitWindow, "id" | "usedPercent" | "resetsAt" | "otherPoolLeft">[] | undefined,
  model: string,
  now: number,
): boolean {
  return windows?.some(({ id, usedPercent, resetsAt, otherPoolLeft }) => {
    if (!Number.isFinite(usedPercent) || usedPercent < 100 || windowExpired(resetsAt, now)) return false;
    // Antigravity reports the fullest pool and flags room in Gemini Models.
    if (otherPoolLeft && model.startsWith("gemini-")) return false;
    // Codex prefixes separate buckets (spark:five_hour) with their limit id.
    const [pool, window] = id.split(":", 2);
    if (window !== undefined) return model === pool || model.endsWith(`-${pool}`);
    return !id.startsWith("seven_day_") || model.includes(id.slice(10));
  }) === true;
}
