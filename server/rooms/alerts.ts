// Someone else's room line alerts this PC after a beat, unless the room got read meanwhile (it was on screen).
import { fromMarkdown } from "mdast-util-from-markdown";

import { summarize } from "../../shared/summarize.ts";
import { GUEST_TAG } from "../../shared/visitor-words.ts";
import { isVisitor, visitorName } from "../../shared/visitors.ts";
import type { Notification } from "../notify.ts";
import type { PhonePing } from "../phone-ping.ts";
import { redactSecretsInText } from "../redact.ts";
import { hideFolders } from "./visitor-paths.ts";

const ROOM_ALERT_MS = 3_000;

/** `chat` is the group id of a hosted room or `joined:<roomId>`; it doubles as the alert's tag. */
export type RoomAlert = { chat: string; threadId: string; room: string; name: string; text: string; guest?: true; roomSeq?: number };

export const alertAuthor = (author: { kind: string; id: string; name: string }) =>
  isVisitor(author) ? { name: visitorName(author), guest: true as const } : { name: author.name };

/** With `waiting`, lines inside one wait share a single alert per chat that carries the latest. */
export function alertWhenUnread(alert: RoomAlert, unread: () => boolean, send: ((alert: RoomAlert) => void) | undefined, waitMs = ROOM_ALERT_MS, waiting?: Map<string, RoomAlert>): void {
  if (!send) return;
  const queued = waiting?.has(alert.chat);
  waiting?.set(alert.chat, alert);
  if (queued) return;
  setTimeout(() => {
    const latest = waiting?.get(alert.chat) ?? alert;
    waiting?.delete(alert.chat);
    if (unread()) send(latest);
  }, waitMs).unref?.();
}

export const roomLineText = (text: string, files: ReadonlyArray<{ name: string }> = []) => text.trim() || files.map((file) => file.name).join(", ");

type RoomLine = { text: string; files?: ReadonlyArray<{ name: string }> };
// marks that draw words in another order than a bot reads them
const TURNS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A question as its bot's owner reads it before a yes: every word the bot gets, the line it replies to included, in the order the bot reads them. */
export const questionText = (line: RoomLine, quote?: RoomLine | null) =>
  [roomLineText(line.text, line.files), quote && `“${roomLineText(quote.text, quote.files)}”`].filter(Boolean).join("\n").replace(TURNS, "");

export function roomPing(alert: RoomAlert): PhonePing {
  const title = hideFolders(alert.room);
  const code = /^(?:\s*(?:`|~~~|>|(?:[-+*]|\d+[.)])\s)| {4}|\t)/.test(alert.text) && !!alert.text.trim() && fromMarkdown(alert.text).children.every(function onlyCode(block): boolean {
    if (block.type === "blockquote" || block.type === "list" || block.type === "listItem") return block.children.length > 0 && block.children.every(onlyCode);
    return block.type === "code" || block.type === "paragraph" && block.children.every((part) => part.type === "inlineCode" || part.type === "text" && !part.value.trim()); });
  const preview = (locale: "en" | "ko") => {
    const text = code ? (locale === "ko" ? "코드" : "Code") : alert.text;
    const line = hideFolders(redactSecretsInText(`${alert.name}: ${text}`));
    return summarize(alert.guest ? `(${GUEST_TAG[locale]}) ${line}` : line);
  };
  return { title, message: preview("en"), ...((alert.guest || code) && { guest: true as const, messageKo: preview("ko") }), icon: "" };
}

export function roomNotification(alert: RoomAlert): Notification {
  const ping = roomPing(alert);
  return { kind: "room", botId: alert.chat, botName: ping.title, threadId: alert.threadId, title: ping.title, body: ping.message, ...(ping.messageKo && { bodyKo: ping.messageKo }), icon: "", roomSeq: alert.roomSeq };
}
