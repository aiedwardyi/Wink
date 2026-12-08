// How a room ask ended without an answer: its line carries this as `askEnd`, which every PC reads.
export type AskEnd = "failed" | "cancelled";

export const askEndLine = (end: AskEnd, bot: string) => (end === "cancelled" ? "Cancelled." : `${bot} couldn't finish this.`);

/** Failures the host can name. */
export const ASK_FAIL_REASONS = ["stalled", "timeout", "start"] as const;
export type AskFailReason = (typeof ASK_FAIL_REASONS)[number];

/** Beside `askEnd`, from a newer host: who pressed Stop ("host" or "person:<id>"), or why it failed. Each PC words the line from it; with none, the line's own text stands. */
export type AskWhy = AskFailReason | "host" | `person:${string}`;

export const askWhyFits = (end: AskEnd, why: string): why is AskWhy =>
  end === "cancelled" ? why === "host" || /^person:[\w-]{1,64}$/.test(why) : (ASK_FAIL_REASONS as readonly string[]).includes(why);

export const restartLine = (host: string) => `Stopped: ${host}'s PC restarted. Ask again.`;

export const cantWorkLine = (bot: string, host: string) => `${bot} can't take requests from you yet. ${host} has to turn on "Can make bots work" for you.`;

const RESTARTED = /^Stopped: .+'s PC restarted\. Ask again\.$/;
const CANT_WORK = / has to turn on "Can make bots work" for you\.$/;

/** Only for a line with no `askEnd`: an older host wrote its ends as these words alone. */
export function legacyAskEnd(text: string, bot: string): AskEnd | undefined {
  if (text === askEndLine("cancelled", bot)) return "cancelled";
  if (text === askEndLine("failed", bot) || RESTARTED.test(text) || (text.startsWith(`${bot} can't take requests from you yet. `) && CANT_WORK.test(text))) return "failed";
  return undefined;
}
