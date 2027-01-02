// Phone ping: which moments Orbit needs a human while its page is closed.
import { summarize, type Notification } from "./notify.ts";
import { noteLead, parsePaneNote } from "../shared/pane-note.ts";
import { redactSecretsInText } from "./redact.ts";
import { steadyNow } from "../shared/steady-time.ts";
import { en, ko } from "../src/lib/i18n-catalog.ts";

const PHONE_PING_DONE_MIN_MS = 60_000;
const PHONE_PING_REPEAT_MS = 10_000;

export type PhonePing = { title: string; titleKo?: string; message: string; messageKo?: string; guest?: true; icon: string; tags?: string[]; priority?: number; safetyRefusal?: Notification["safetyRefusal"] };

export type PingRoutine = { name: string; unattended: boolean };

/** Short done replies stay quiet; everything that blocks on a person pings.
 * An unattended routine run has nobody watching, so its done pings at any length. */
export function pingForNotification(notification: Notification, turnMs?: number, routine?: PingRoutine): PhonePing | null {
  const unattended = routine?.unattended === true;
  if (notification.kind === "done" && !unattended && !(turnMs !== undefined && turnMs >= PHONE_PING_DONE_MIN_MS)) return null;
  const ping: PhonePing = { title: notification.title, message: notification.body, icon: notification.icon };
  if (notification.safetyRefusal) ping.safetyRefusal = notification.safetyRefusal;
  if (unattended && notification.kind !== "routine-failed") {
    const key = notification.kind === "done" ? "notify.alarmDone" : "notify.alarmHelp";
    const title = (words: string) => words.replace(/{alarm}|{name}/g, slot => slot === "{name}" ? notification.botName : routine.name);
    ping.title = title(en[key]);
    if (notification.titleKo) ping.titleKo = title(ko[key]);
  }
  if (notification.kind === "approval" || notification.kind === "question" || notification.kind === "takeover") ping.priority = 4;
  return ping;
}

/** Worker FAIL / BLOCKED reports ping; DONE and plain notes do not. `icon` is the bot in the title. */
export function pingForMailbox(botName: string, text: string, icon: string): PhonePing | null {
  const note = parsePaneNote(redactSecretsInText(text).trimStart());
  if (note.status !== "failed" && note.status !== "blocked") return null;
  const key = note.status === "failed" ? "notify.workerFailed" : "notify.workerBlocked";
  const sentence = noteLead(note).split(/(?<=[.!?])\s|\n/, 1)[0]?.trim();
  const status = (words: typeof en | typeof ko, name: string) => words[key].replace("{name}", () => name);
  const title = (words: typeof en | typeof ko) => `${botName}: ${status(words, words["chat.teamSnagWorker"])}`;
  const message = (words: typeof en | typeof ko) => summarize(status(words, note.nick ?? words["chat.teamSnagWorker"]) + (sentence ? `: ${sentence}` : "."));
  return { title: title(en), titleKo: title(ko), message: message(en), messageKo: message(ko), icon, tags: ["warning"] };
}

/** A muted chat can reach this check first. Only repeats in the same chat count. */
export function createPingLimiter(windowMs = PHONE_PING_REPEAT_MS, now: () => number = steadyNow) {
  const last = new Map<string, number>();
  return ({ botId, threadId, cardId }: Pick<Notification, "botId" | "threadId" | "cardId">, title: string, message: string): boolean => {
    const at = now();
    const key = `${botId}\n${threadId}\n${cardId ?? `\n${title}\n${message}`}`;
    const previous = last.get(key);
    if (previous !== undefined && at - previous < windowMs) return false;
    for (const [key, sent] of last) if (at - sent >= windowMs) last.delete(key);
    last.set(key, at);
    return true;
  };
}
