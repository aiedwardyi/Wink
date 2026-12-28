import { createHash } from "node:crypto";
import type { Routine, RoutineManager, RoutineRun } from "./routines.ts";

const WAKE_NOTE_MAX = 20_000;
export const WAKE_LATE_MS = 2 * 60_000;
const MIN_AHEAD_MS = 60_000;
const RFC3339_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i;

function localTime(at: number): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const stamp = new Date(at).toLocaleString("en-US", {
    weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  return `${stamp} (${zone})`;
}

function pendingWakes(routines: RoutineManager, botId: string): Routine[] {
  return routines.listRoutines().filter((routine) => routine.wake && routine.botId === botId && routine.nextRunAt !== null);
}

function parseAt(raw: string): number {
  const match = RFC3339_WITH_OFFSET.exec(raw);
  const at = match ? Date.parse(raw) : NaN;
  if (!match || !Number.isFinite(at)) return NaN;
  const zone = match[3]!.toUpperCase();
  const offset = zone === "Z" ? 0 : (zone[0] === "-" ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)));
  // Date.parse rolls 2026-11-31 over into December
  return new Date(at + offset * 60_000).toISOString().slice(0, 16) === raw.slice(0, 16) ? at : NaN;
}

export function setWake(
  routines: RoutineManager,
  input: { botId: string; threadId: string; at: unknown; note: unknown; requestId?: unknown; webhook?: boolean; guest?: boolean; forGuests?: boolean; answersGuest?: boolean; asOwner?: boolean },
  now = Date.now(),
): { ok: true; id: string; at: number; local: string } | { ok: false; error: string } {
  const raw = typeof input.at === "string" ? input.at.trim() : "";
  const at = parseAt(raw);
  if (!Number.isFinite(at)) return { ok: false, error: "at must be an RFC3339 time with an offset, like 2026-11-14T03:45:00+09:00." };
  const note = typeof input.note === "string" ? input.note.trim() : "";
  const key = typeof input.requestId === "string" ? createHash("sha256").update(input.requestId).digest("hex") : undefined;
  const saved = pendingWakes(routines, input.botId).find(wake =>
    wake.sourceThreadId === input.threadId && wake.nextRunAt === at && wake.prompt === note && wake.wakeKey === key &&
    !!wake.webhook === !!input.webhook && !!wake.guest === !!input.guest && !!wake.forGuests === !!input.forGuests && !!wake.asOwner === !!input.asOwner);
  if (saved) return { ok: true, id: saved.id, at, local: localTime(at) };
  if (at - now < MIN_AHEAD_MS) {
    return { ok: false, error: `at must be at least 1 minute from now (now is ${new Date(now).toISOString()}).` };
  }
  if (!note) return { ok: false, error: "Give the wake a note: what to pick up when it rings." };
  if (note.length > WAKE_NOTE_MAX) return { ok: false, error: `Keep the note to ${WAKE_NOTE_MAX} characters.` };
  const routine = routines.create(
    { name: "Wake", prompt: note, botId: input.botId, schedule: { type: "once", at } },
    undefined,
    { key, threadId: input.threadId, webhook: input.webhook, guest: input.guest, forGuests: input.forGuests, answersGuest: input.answersGuest, asOwner: input.asOwner },
  );
  return { ok: true, id: routine.id, at, local: localTime(at) };
}

export function cancelWake(routines: RoutineManager, botId: string, id: string): boolean {
  return pendingWakes(routines, botId).some((routine) => routine.id === id) && routines.remove(id);
}

export function wakeFireLine(run: Pick<RoutineRun, "scheduledFor" | "late">, note: string, now: number): string {
  const late = run.late ? `, late: Wink was off then, it is now ${localTime(now)}` : "";
  return `[Wake] The wake you set for ${localTime(run.scheduledFor)} rang${late}. Your note: ${note}`;
}
