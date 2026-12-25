import { z } from "zod";

// `recorded`: from the AI's own session record. A state without it is only what the terminal suggests.
export const paneActivity = z.object({ state: z.enum(["working", "helpers", "waiting", "ended"]), at: z.number().int().nonnegative(), recorded: z.boolean().optional(),
  // On a launch row: whether its pane is still open. Rows of older versions don't say.
  open: z.boolean().optional() });
export type HelperActivity = z.infer<typeof paneActivity> | (Pick<HelperStatus, "at"> & { state: "done" | "failed"; recorded?: undefined; open?: boolean });

/** The only helper fields shared with a room. */
export interface HelperStatus {
  id: string;
  botId: string;
  pc: string;
  nick?: string;
  /** Local group view only. Never sent to a room. */
  sessionId?: string;
  state: "queued" | "working" | "done" | "failed" | "cancelled" | "unreachable";
  at: number;
  after?: string | undefined;
}
