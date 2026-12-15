/** The only helper fields shared with a room. */
export interface HelperStatus {
  id: string;
  botId: string;
  pc: string;
  state: "queued" | "working" | "done" | "failed" | "cancelled" | "unreachable";
  at: number;
  after?: string | undefined;
}
