// Sidebar row preview for a 1:1 bot or a room. Busy/waiting win; otherwise
// the visible branch's tail. A first-run quiz an older build seeded never
// shows in chat, so the preview skips it too. Named tool chips stay out
// unless Settings → Show tool calls is on (default off).
import { isOnboardingCard, shouldHideOnboardingCard } from "@/components/OptionCard";
import { activityVisibleInChat, localizeServerLine } from "@/lib/activity-runs";
import { attachedFilePreview, linkWords } from "@/lib/composer-attachments";
import { t, type Translate } from "@/lib/i18n";
import { notePreview } from "@/lib/pane-note";
import { isShownMessage } from "@/lib/shown-message";
import { previewMessages, type Bot, type Group, type OptionCardData } from "@/state/store";
import { parsePaneNote } from "../../shared/pane-note";

export type PreviewBot = Pick<Bot, "activity" | "busy" | "messages" | "activeLeafId">;

const ROUTINE_SETTLED_KEY = {
  create: "approval.routineScheduled",
  update: "approval.routineUpdated",
  pause: "approval.routinePaused",
  resume: "approval.routineResumed",
  run_now: "approval.routineRunQueued",
  delete: "approval.routineDeleted",
} as const;

/** Same settled line ApprovalCard shows, so an answered ask stops reading as open. */
function settledApproval(card: OptionCardData, translate: Translate): string {
  const routineAction = card.routineRequest?.operation.action;
  if (card.answered === "allow") {
    if (routineAction) return translate(ROUTINE_SETTLED_KEY[routineAction]);
    return translate(card.routineRequest ? "approval.routineConfirmed" : "approval.allowed");
  }
  return translate(card.routineRequest ? "approval.cancelled" : "approval.denied");
}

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

function messagePreview(last: PreviewBot["messages"][number], translate: Translate, showToolCalls: boolean): string {
  if (!isShownMessage(last)) return "";
  if (last.kind === "options" && last.card) {
    if (shouldHideOnboardingCard(last)) return last.card.answered || "";
    if (last.card.requestId && last.card.tool && last.card.answered) return settledApproval(last.card, translate);
    return last.card.title;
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
    const text = messagePreview(visible[i], translate, showToolCalls);
    if (text) return text;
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
    if (!text) continue;
    if (last.author?.kind === "person") return translate("chrome.speakerPrefix", { name: last.author.name, text });
    if (last.role === "user") return translate("chrome.youPrefix", { text });
    return last.from ? translate("chrome.speakerPrefix", { name: last.from.name, text }) : text;
  }
  return translate("chrome.noMessages");
}
