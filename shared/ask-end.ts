// The line a room ask's bot posts when the ask ends without an answer; every PC reads the ending back from it.
export type AskEnd = "failed" | "cancelled";

export const askEndLine = (end: AskEnd, bot: string) => (end === "cancelled" ? "Cancelled." : `${bot} couldn't finish this.`);

export const askEndOf = (text: string, bot: string): AskEnd | undefined =>
  text === askEndLine("cancelled", bot) ? "cancelled" : text === askEndLine("failed", bot) ? "failed" : undefined;
