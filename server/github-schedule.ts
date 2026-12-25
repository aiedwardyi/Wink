import { z } from "zod";

export const githubSchedule = z.object({
  type: z.literal("github"),
  repo: z.string().trim().regex(/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/, "Use owner/repository").max(140).toLowerCase(),
  event: z.enum(["opened", "checks", "comment"]),
}).strict();

export function githubText(schedule: z.infer<typeof githubSchedule>): string {
  const event = { opened: "Pull request opened", checks: "Checks finished", comment: "Comment or review" };
  return `${event[schedule.event]} in ${schedule.repo}`;
}
