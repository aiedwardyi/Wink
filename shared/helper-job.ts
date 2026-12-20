import { z } from "zod";

export const paneActivity = z.object({ state: z.enum(["working", "helpers", "waiting", "ended"]), at: z.number().int().nonnegative() });
export type HelperActivity = z.infer<typeof paneActivity> | (Pick<HelperStatus, "at"> & { state: "done" | "failed" });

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
