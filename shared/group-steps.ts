import { z } from "zod";

const id = z.string().regex(/^[\w-]{1,160}$/);
const time = z.number().int().nonnegative().max(8_640_000_000_000_000);
const step = z.object({
  step: z.string().trim().min(1).max(200),
  status: z.enum(["pending", "active", "done", "skipped"]),
  doneAt: time.optional(),
});

export const groupPlanSchema = z.object({
  botId: id,
  goal: z.string().trim().min(1).max(500).optional(),
  goalAt: time.optional(),
  plan: z.array(step).max(20),
  updatedAt: time,
  /** The room line the steps were saved for. A PC on an older version leaves it out. */
  askId: id.optional(),
});

// Only this PC knows which local turn saved the step, and when a teammate's plan came in by its own clock.
export const localPlanSchema = groupPlanSchema.extend({ plan: z.array(step.extend({ lineId: id.optional() })).max(20), savedAt: time.optional() });
export type GroupPlan = z.infer<typeof localPlanSchema>;
