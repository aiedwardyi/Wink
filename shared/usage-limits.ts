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

export function percentLeft({ usedPercent }: Pick<RateLimitWindow, "usedPercent">): number {
  const left = Math.max(0, Math.min(100, 100 - usedPercent));
  return left > 0 ? Math.max(1, Math.round(left)) : 0;
}

function modelPool(model: string) {
  return /^gemini-/i.test(model) ? "gemini:" : /^(claude|gpt)-/i.test(model) ? "3p:" : undefined;
}

export function modelWindows<T extends { id: string }>(report: { windows: T[]; poolWindows?: T[] } | undefined, model: string) {
  if (!report?.poolWindows?.length) return report?.windows;
  const pool = modelPool(model);
  const windows = pool && report.poolWindows.filter(window => window.id.startsWith(pool));
  return windows?.length ? windows : report.windows;
}

export function windowModel(id: string, windows: readonly { id: string }[]) {
  const scope = /^([^:]+):/.exec(id)?.[1];
  if (scope === "gemini" || scope === "3p") return;
  if (scope) return scope === "spark" ? "Spark" : scope;
  if (windows.some(window => window.id.endsWith(`:${id}`))) return "Codex";
}

export function modelBucket(id: string, model: string): boolean {
  const colon = id.indexOf(":");
  if (colon < 0) return true;
  const pool = id.slice(0, colon);
  if (pool === "gemini" || pool === "3p") return modelPool(model) === `${pool}:`;
  const name = model.startsWith("openai::") ? model.slice(8) : model;
  return name === pool || name.endsWith(`-${pool}`);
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
    if (!modelBucket(id, model)) return false;
    return !id.startsWith("seven_day_") || model.includes(id.slice(10));
  }) === true;
}

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

export function retryAtFromText(text: string, now: number): number | null {
  const at = /\btry again at (?:([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,?\s*(?:(\d{4}),?\s*)?)?(\d{1,2}):(\d{2})\s*([ap])\.?m\b/i.exec(text);
  if (!at) return null;
  const [, month, day, year, hour, minute, period] = at;
  const hours = Number(hour) % 12 + (period.toLowerCase() === "p" ? 12 : 0);
  const today = new Date(now);
  if (!month) {
    // A reset from the previous minute can arrive across midnight.
    const minutes = hours * 60 + Number(minute);
    const since = (today.getHours() * 60 + today.getMinutes() - minutes + 1440) % 1440;
    if (since <= 1) return null;
    const time = new Date(today.getFullYear(), today.getMonth(), today.getDate(), hours, Number(minute)).getTime();
    return time < now ? time + 86_400_000 : time;
  }
  const index = MONTHS.indexOf(month.toLowerCase());
  if (index < 0) return null;
  const on = (y: number) => new Date(y, index, Number(day), hours, Number(minute)).getTime();
  if (year) return on(Number(year));
  return on(today.getFullYear()) < now - 86_400_000 ? on(today.getFullYear() + 1) : on(today.getFullYear());
}
