// The one place that says what became of an approval card: its header, details, last line and the chat list all ask here.
import { localeTag, type LocaleId, type Translate } from "@/lib/i18n";
import { dayNames, intervalText } from "@/lib/routines";
import { triggers } from "@/lib/webhook-message";
import { formatTime, type OptionCardData } from "@/state/store";

type Key = Parameters<Translate>[0];

const SETTLED: Record<string, Key> = {
  create: "approval.routineScheduled",
  update: "approval.routineUpdated",
  pause: "approval.routinePaused",
  resume: "approval.routineResumed",
  run_now: "approval.routineRunQueued",
  delete: "approval.routineDeleted",
};

/** null while the card waits. `nextRun`: the alarm is still there to ring. */
export function cardOutcome({ answered, routineRequest }: OptionCardData): { said: Key; allowed: boolean; nextRun: boolean } | null {
  if (!answered) return null;
  const allowed = answered === "allow";
  if (!routineRequest) return { said: allowed ? "approval.allowed" : "approval.denied", allowed, nextRun: false };
  if (!allowed) return { said: "approval.cancelled", allowed, nextRun: false };
  const { appliedAt, resultId, operation: { action } } = routineRequest;
  // the server takes the id off a card when its alarm is deleted
  const gone = appliedAt !== undefined && !resultId;
  return { said: SETTLED[gone && action === "create" ? "delete" : action] ?? "approval.routineConfirmed", allowed, nextRun: !gone && action !== "pause" && action !== "delete" };
}

const ACTION: Record<string, Key> = {
  create: "approval.doCreate",
  update: "approval.doUpdate",
  pause: "approval.doPause",
  resume: "approval.doResume",
  run_now: "approval.doRunNow",
  delete: "approval.doDelete",
};
const FIELD: Record<string, Key> = {
  Action: "approval.fieldAction",
  Name: "approval.fieldName",
  Schedule: "approval.fieldSchedule",
  "Next run": "approval.fieldNextRun",
  "Runs on": "approval.fieldRunsOn",
  "Maximum duration": "approval.fieldDuration",
};
const VALUE: Record<string, Key> = {
  Now: "groupJobs.now",
  None: "approval.nextNone",
  "None — this alarm remains paused": "approval.nextStaysPaused",
  "None — this alarm will be paused": "approval.nextPaused",
  "None — this alarm will be deleted": "approval.nextDeleted",
  "On the next matching event": "approval.nextEvent",
  "Wink on this PC": "approval.runsHere",
  "Cloud VM": "approval.runsCloud",
};
const EVENT: Record<string, Key> = { "Pull request opened": triggers.opened, "Checks finished": triggers.checks, "Comment or review": triggers.comment };
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const days = (names = WEEKDAYS.join(", ")) => names.split(", ").map((day) => WEEKDAYS.indexOf(day));

function fieldText(field: string, value: string, tag: string, t: Translate): string {
  const every = field === "Schedule" && /^Every (?:(\d+) )?(minute|hour)s?(?: on (.*))?$/.exec(value);
  if (every) return intervalText(Number(every[1] ?? 1) * (every[2] === "hour" ? 60 : 1), days(every[3]), tag, t);
  if (field === "Name" || tag === "en") return value;
  if (VALUE[value]) return t(VALUE[value]);
  const minutes = /^(\d+) minutes$/.exec(value);
  if (minutes) return t("approval.minutes", { count: minutes[1]! });
  const github = /^(.*) in (\S+)$/.exec(value);
  if (github && EVENT[github[1]!]) return `${t(EVENT[github[1]!]!)} · ${github[2]}`;
  const daily = /^(.*day) at (\d\d):(\d\d)( \(.*\))$/.exec(value);
  if (daily) {
    const on = days(daily[1]);
    return `${on.length === 7 ? t("bot.alarmsEveryDay") : dayNames(on, tag)} ${formatTime(new Date(2026, 0, 4, Number(daily[2]), Number(daily[3])).getTime(), tag)}${daily[4]}`;
  }
  // the clock of the PC that made the card, so it is read and written without a time zone
  return value.replace(/^[A-Z][a-z]{2} \d+, \d{4}, \d+:\d\d\s[AP]M/, (at) => {
    const date = new Date(at.replace(/\s/g, " "));
    return Number.isNaN(date.getTime()) ? at : `${date.toLocaleDateString(tag, { dateStyle: "medium" })} ${formatTime(date.getTime(), tag)}`;
  });
}

/** An alarm card's text as shown. Two PCs compare the stored one word for word, so that stays as written. */
export function routineCardText(card: OptionCardData, locale: LocaleId, t: Translate): string {
  if (!card.routineRequest || !card.subtitle.startsWith("Action: ")) return card.subtitle;
  const { action } = card.routineRequest.operation;
  const nextRun = cardOutcome(card)?.nextRun ?? true;
  // the instructions may hold the same words
  const mark = "\n\nInstructions:\n";
  const end = card.subtitle.indexOf(mark);
  const head = end < 0 ? card.subtitle : card.subtitle.slice(0, end);
  const lines = head.split("\n").flatMap((line) => {
    const [, field, value] = /^([A-Z][a-z ]+): (.*)$/.exec(line) ?? [];
    if (!field || !FIELD[field]) return line;
    if (field === "Next run" && !nextRun) return [];
    return `${t(FIELD[field])}: ${field === "Action" ? t(ACTION[action]!) : fieldText(field, value!, localeTag(locale), t)}`;
  });
  return lines.join("\n") + (end < 0 ? "" : `\n\n${t("approval.fieldInstructions")}:\n${card.subtitle.slice(end + mark.length)}`);
}
