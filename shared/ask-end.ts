// How a room ask ended without an answer: its line carries this as `askEnd`, which every PC reads.
export type AskEnd = "failed" | "cancelled";

export const askEndLine = (end: AskEnd, bot: string) => (end === "cancelled" ? "Cancelled." : `${bot} couldn't finish this.`);

/** Failures the host can name. */
const ASK_FAIL_REASONS = ["stalled", "timeout", "start"] as const;
export type AskFailReason = (typeof ASK_FAIL_REASONS)[number];

export const isAskFailReason = (why: string): why is AskFailReason => ASK_FAIL_REASONS.some((reason) => reason === why);

/** All eligible sign-ins for this bot are used up, optionally with the earliest epoch ms one comes back. */
export type AskLimitWhy = "limit" | `limit:${number}`;

/** Beside `askEnd`, from a newer host: who pressed Stop ("host" or "person:<id>"), or why it failed. Each PC words the line from it; with none, the line's own text stands. */
export type AskWhy = AskFailReason | AskLimitWhy | "host" | `person:${string}`;

export function askLimitWhy(resetsAt?: number | null): AskLimitWhy {
  return resetsAt != null && Number.isFinite(resetsAt) && resetsAt > 0
    ? `limit:${Math.round(resetsAt)}`
    : "limit";
}

/** undefined: not a limit reason; null: used up with no known reset time; number: epoch ms reset time. */
export function askLimitReset(why: string): number | null | undefined {
  const match = /^limit(?::(\d{10,15}))?$/.exec(why);
  if (!match) return undefined;
  if (!match[1]) return null;
  const ms = Number(match[1]);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

export function formatAskReset(resetsAt: number, locale = "en"): string {
  const date = new Date(resetsAt);
  const options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", hour: "numeric" };
  if (date.getMinutes()) options.minute = "2-digit";
  return new Intl.DateTimeFormat(locale, options).format(date);
}

export function askLimitLine(bot: string, resetsAt?: number | null): string {
  return resetsAt != null && Number.isFinite(resetsAt) && resetsAt > 0
    ? `${bot} can't reply right now: its AI plan is used up until ${formatAskReset(resetsAt, "en")}.`
    : `${bot} can't reply right now: its AI plan is used up. Try again later.`;
}

export const askWhyFits = (end: AskEnd, why: string): why is AskWhy =>
  end === "cancelled"
    ? why === "host" || /^person:[\w-]{1,64}$/.test(why)
    : isAskFailReason(why) || askLimitReset(why) !== undefined;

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
