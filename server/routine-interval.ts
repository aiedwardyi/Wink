import { z } from "zod";

export const intervalSchedule = z.object({
  type: z.literal("interval"),
  minutes: z.number().int().positive(),
}).strict();

export function intervalText(minutes: number): string {
  if (minutes === 1) return "Every minute";
  if (minutes === 60) return "Every hour";
  return minutes % 60 === 0 ? `Every ${minutes / 60} hours` : `Every ${minutes} minutes`;
}

export function nextInterval(after: number, minutes: number): number {
  const next = after + minutes * 60_000;
  if (!(next > after) || !Number.isFinite(new Date(next).getTime())) throw new Error("Choose a valid routine interval");
  return next;
}
