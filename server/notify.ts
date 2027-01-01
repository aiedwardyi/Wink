// Notifications — what is worth interrupting someone for.
//
// `BotRecord.notifications` has been a switch in the settings panel that
// nothing read. This is the thing that reads it. The rule it encodes is
// small and deliberate: a bot that is *blocked on you* is worth a buzz, and
// a bot that *finished* is worth one if you asked for it; everything else a
// bot does while it works is not.
//
// Delivery is a separate concern. The harness emits a frame; whoever is
// listening decides what to do with it — desktop and paired-phone local
// notifications today, and closed-app APNs delivery once a relay exists.

import { botNotifyIconPath, type BotAvatarProfileInput } from "../shared/bot-avatar.ts";
import { SAFETY_LINE, type SafetyEngine } from "../shared/chat-error.ts";
import { summarize } from "../shared/summarize.ts";
import { en, ko } from "../src/lib/i18n-catalog.ts";
import { redactSecretsInText } from "./redact.ts";

export { summarize };

export type NotifyKind = "approval" | "question" | "done" | "routine-failed" | "takeover" | "room";

export interface Notification {
  kind: NotifyKind;
  safetyRefusal?: SafetyEngine;
  cardId?: string;
  replyAt?: number;
  roomSeq?: number;
  botId: string;
  botName: string;
  threadId: string;
  title: string;
  titleKo?: string;
  body: string;
  bodyKo?: string;
  /** Same-origin path to the bot's face; never image bytes, they would not fit a push. */
  icon: string;
}

export interface NotifyBot extends BotAvatarProfileInput {
  id: string;
  name: string;
  threadId: string;
  notifications?: boolean;
}

/** Build the frame for one event, or null when it should stay quiet.
 *
 * Kept pure and separate from the event fold so the policy — which is the
 * part people will argue about — can be read and tested on its own. */
export function buildNotification(
  kind: NotifyKind,
  bot: NotifyBot,
  threadId: string,
  detail: string,
  opts?: { paneNoteTurn?: boolean; safetyRefusal?: SafetyEngine; cardId?: string; replyAt?: number; asker?: string; defaultReason?: boolean },
): Notification | null {
  // The toggle means what it says: off is off, including for approvals.
  // A bot whose notifications you turned off can still block waiting for
  // you — that is the choice you made, and the chat still shows the card.
  if (bot.notifications === false) return null;

  // A pane-note turn only relays worker news already in the chat.
  if (kind === "done" && opts?.paneNoteTurn === true) return null;

  // Redact before the cut: truncation can strip the quote a matcher needs.
  const body = opts?.safetyRefusal ? SAFETY_LINE.replace("{engine}", opts.safetyRefusal)
    : kind === "routine-failed" ? `${bot.name} couldn't finish that.` : summarize(redactSecretsInText(detail));
  const title = (words: typeof en | typeof ko) => {
    if (opts?.asker !== undefined) return words["notify.asks"].replace(/{person}|{name}/g, key => key === "{name}" ? bot.name : opts.asker!);
    if (kind === "question") return words === en ? `${bot.name} has a question` : ko["ask.rowHasQuestion"].replace("{name}", () => bot.name);
    return words[`notify.${kind === "room" ? "done" : kind}`].replace("{name}", () => bot.name);
  };

  // A "finished" with nothing to say is not worth a notification — the
  // badge in the sidebar already carries that much.
  if (kind === "done" && !body) return null;

  return {
    kind, botId: bot.id, botName: bot.name, threadId, title: title(en), titleKo: title(ko), body, icon: botNotifyIconPath(bot),
    ...(kind === "routine-failed" && !opts?.safetyRefusal && { bodyKo: ko["errors.unfinished"].replace("{bot}", () => bot.name) }),
    ...(opts?.defaultReason && { bodyKo: ko["notify.help"] }),
    ...(opts?.safetyRefusal && { safetyRefusal: opts.safetyRefusal }),
    ...(opts?.cardId && { cardId: opts.cardId }),
    ...(opts?.replyAt !== undefined && { replyAt: opts.replyAt }),
  };
}
