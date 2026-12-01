// Phone ping: which moments Orbit needs a human while its page is closed.
import { summarize, type Notification } from "./notify.ts";
import { noteLead, parsePaneNote } from "../shared/pane-note.ts";
import { redactSecretsInText } from "./redact.ts";

export const PHONE_PING_DONE_MIN_MS = 60_000;
export const PHONE_PING_REPEAT_MS = 10_000;

export type PhonePing = { title: string; message: string; icon: string; tags?: string[]; priority?: number };

export type PingRoutine = { name: string; unattended: boolean };

/** Short done replies stay quiet; everything that blocks on a person pings.
 * An unattended routine run has nobody watching, so its done pings at any length. */
export function pingForNotification(notification: Notification, turnMs?: number, routine?: PingRoutine): PhonePing | null {
  const unattended = routine?.unattended === true;
  if (notification.kind === "done" && !unattended && !(turnMs !== undefined && turnMs >= PHONE_PING_DONE_MIN_MS)) return null;
  const ping: PhonePing = { title: notification.title, message: notification.body, icon: notification.icon };
  if (unattended && notification.kind !== "routine-failed") {
    ping.title = `${notification.botName}'s routine “${routine.name}” ${notification.kind === "done" ? "finished" : "needs you"}`;
  }
  if (notification.kind === "approval" || notification.kind === "question" || notification.kind === "takeover") ping.priority = 4;
  return ping;
}

const PING_STATUS = { failed: "failed", blocked: "needs an answer" } as const;

/** Worker FAIL / BLOCKED reports ping; DONE and plain notes do not. `icon` is the bot in the title. */
export function pingForMailbox(botName: string, text: string, icon: string): PhonePing | null {
  const note = parsePaneNote(redactSecretsInText(text).trimStart());
  if (note.status !== "failed" && note.status !== "blocked") return null;
  const status = PING_STATUS[note.status];
  const sentence = noteLead(note).split(/(?<=[.!?])\s|\n/, 1)[0]?.trim();
  const who = note.nick ?? "A worker";
  return { title: `${botName}: worker ${status}`, message: summarize(sentence ? `${who} ${status}: ${sentence}` : `${who} ${status}.`), icon, tags: ["warning"] };
}

/** True when this bot/title/message triple has not pinged within the window,
 * so distinct events (two different FAIL reports) both get through while an
 * exact repeat still collapses. */
export function createPingLimiter(windowMs = PHONE_PING_REPEAT_MS, now: () => number = Date.now) {
  const last = new Map<string, number>();
  return (botId: string, title: string, message: string): boolean => {
    const at = now();
    for (const [key, sent] of last) if (at - sent >= windowMs) last.delete(key);
    const key = `${botId}\n${title}\n${message}`;
    if (last.has(key)) return false;
    last.set(key, at);
    return true;
  };
}
