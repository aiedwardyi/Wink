// Sidebar row preview for a 1:1 bot or a room. Busy/waiting win; otherwise
// the visible branch's tail. A first-run quiz an older build seeded never
// shows in chat, so the preview skips it too. Named tool chips stay out
// unless Settings → Show tool calls is on (default off).
import { isOnboardingCard, shouldHideOnboardingCard } from "@/components/OptionCard";
import { activityVisibleInChat, localizeServerLine } from "@/lib/activity-runs";
import { attachedFilePreview, linkWords } from "@/lib/composer-attachments";
import { activeLocale, t, type Translate } from "@/lib/i18n";
import { notePreview } from "@/lib/pane-note";
import { cardOutcome } from "@/lib/routine-card";
import { isLateNote, isShownMessage } from "@/lib/shown-message";
import { previewMessages, type Bot, type Group } from "@/state/store";
import { parsePaneNote } from "../../shared/pane-note";
import { visitorName } from "../../shared/visitors";

export type PreviewBot = Pick<Bot, "activity" | "busy" | "messages" | "activeLeafId"> & { name?: string };

/** A seeded quiz nobody answered: nothing to show. Choosing sets answered. */
function isIgnoredOnboardingCard(message: PreviewBot["messages"][number]): boolean {
  return isOnboardingCard(message) && !message.card?.answered;
}

/** True when the thread has nothing left to show after Ignore. A chosen
 * option is not idle — the user echo may still be in flight. */
export function transcriptIdleAfterOnboarding(messages: PreviewBot["messages"]): boolean {
  if (messages.length === 0) return true;
  return messages.every(isIgnoredOnboardingCard);
}

const withoutBoldMarks = (text: string) =>
  text.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1").replace(/(?<![\p{L}\p{N}_])__(?=[^\s_])(.+?)(?<=[^\s_])__(?![\p{L}\p{N}_])/gu, "$1");

function messagePreview(last: PreviewBot["messages"][number], translate: Translate, showToolCalls: boolean, name = last.from?.name): string {
  if (!isShownMessage(last)) return "";
  if (last.kind === "options" && last.card) {
    if (shouldHideOnboardingCard(last)) return last.card.answered || "";
    const outcome = last.card.requestId && last.card.tool ? cardOutcome(last.card) : null;
    if (outcome) return translate(outcome.said);
    return activeLocale() === "en" || !name || last.card.tool ? last.card.title : translate("ask.asks", { name });
  }
  if (last.kind === "activity" && last.tool) return activityVisibleInChat(last, showToolCalls) ? localizeServerLine(last.tool.name, translate) : "";
  if (last.kind === "screen") return showToolCalls ? translate("chrome.screenFrame") : "";
  if (last.kind === "note" && last.text) return notePreview(parsePaneNote(last.text), translate);
  if (last.kind === "launch" && last.text) return last.text.split("\n", 1)[0] ?? "";
  // a vote's choice stands alone on its first line; on one line it would run into its reason
  const text = last.vote ? (last.text ?? "").replace(/^(\*\*[^*\r\n]+\*\*)[ \t]*\r?\n\s*/, "$1 · ") : last.text ?? "";
  return withoutBoldMarks(linkWords(attachedFilePreview(text)));
}

export function conversationPreview(
  bot: PreviewBot,
  translate: Translate = t,
  showToolCalls = false,
): string {
  if (bot.activity === "waiting-on-you") return translate("chrome.waitingForYou");
  if (bot.busy) return translate("chrome.working");
  const visible = previewMessages(bot);
  for (let i = visible.length - 1; i >= 0; i--) {
    const text = messagePreview(visible[i], translate, showToolCalls, bot.name);
    if (text && !isLateNote(visible, i)) return text;
  }
  return "";
}

export type PreviewGroup = Pick<Group, "busyBotId" | "working" | "messages">;

/** Room roster line. Same Show tool calls gate as the 1:1 preview — a
 * finished `use_tool` chip must not become `Skye: use_tool` when the
 * toggle is off. */
export function roomConversationPreview(
  group: PreviewGroup,
  bots: Array<Pick<Bot, "id" | "name">> = [],
  showToolCalls = false,
  translate: Translate = t,
): string {
  if (group.busyBotId || group.working) {
    return translate("chrome.botWorking", {
      name: bots.find((b) => b.id === group.busyBotId)?.name ?? translate("chrome.aBot"),
    });
  }
  for (let i = group.messages.length - 1; i >= 0; i--) {
    const last = group.messages[i];
    const text = messagePreview(last, translate, showToolCalls);
    if (!text || isLateNote(group.messages, i)) continue;
    if (last.author?.kind === "person") return translate("chrome.speakerPrefix", { name: visitorName(last.author), text });
    if (last.role === "user") return translate("chrome.youPrefix", { text });
    return last.from ? translate("chrome.speakerPrefix", { name: last.from.name, text }) : text;
  }
  return translate("chrome.noMessages");
}
