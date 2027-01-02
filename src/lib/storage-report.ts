import { z } from "zod";

/** What Clean up would free now, by bot, and the last Clean up, as the desktop reports them. */
export const storageReportSchema = z.object({
  measuring: z.boolean(),
  cleaning: z.boolean(),
  // The last measure threw; a desktop from before this field never says so.
  failed: z.boolean().default(false),
  at: z.number().nullable(),
  total: z.number().nonnegative(),
  bots: z.array(z.object({ botId: z.string().nullable(), bytes: z.number().nonnegative(), folders: z.number().int().nonnegative() })),
  // Free and total bytes on the drive holding leftover bot work; older desktops omit it.
  drive: z.object({ free: z.number().nonnegative(), total: z.number().positive() }).nullable().optional(),
  cleaned: z.object({
    at: z.number(),
    freed: z.number().nonnegative(),
    removed: z.number().int().nonnegative(),
    kept: z.array(z.object({ reason: z.enum(["inUse", "dirty", "unpushed", "pinned", "unsure"]), count: z.number().int().positive(), names: z.array(z.string()) })),
  }).nullable(),
});

export type StorageReport = z.infer<typeof storageReportSchema>;
