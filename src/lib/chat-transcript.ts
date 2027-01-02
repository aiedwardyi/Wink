// Which 1:1 ChatView rows render, and where a day divider belongs. ChatView
// hides tool activity and screen frames unless Show tool calls is on, so
// dating against the previous ITEM can drop the divider off the next visible
// line. Failed tools and turn-level errors stay visible so a broken step
// is not a blank chat.
import { shouldHideOnboardingCard } from "@/components/OptionCard";
import { readContextCompaction } from "../../shared/context-compaction";
import { activityRunVisible, activityVisibleInChat, type TranscriptItem } from "./activity-runs";
import { isShownMessage } from "./shown-message";
import type { Message } from "@/state/store";

export interface ChatTranscriptOptions {
  showToolCalls: boolean;
  showActivities?: boolean;
  /** the newest reply, animating in above the transcript instead of inside it */
  emergingId?: string | null;
  /** Full active-branch transcript, used to hide a talked-past onboarding card. */
  transcript: Message[];
}

type LimitHandoff = "folded" | { earlierIds: string[] };

export interface ChatTranscriptRow {
  visible: boolean;
  newDay: boolean;
  limitHandoff?: LimitHandoff;
}

function planLimit(row: Message) {
  const tool = row.tool;
  if (row.kind !== "activity" || row.role !== "bot" || row.from || !tool?.name.startsWith("error:") || tool.ok ||
      tool.otherPc || tool.signIn || tool.accountId || tool.accountRefused || tool.setup || tool.folder) return;
  const limit = tool.usageLimit;
  if (!tool.engineId || !limit?.ownerDeviceId) return;
  const wait = tool.usageWait;
  if (wait && (wait.ownerDeviceId !== limit.ownerDeviceId || wait.state !== "finished" || wait.scanning || wait.cancelable)) return;
  return limit;
}

const handoffCache = new WeakMap<Message[], Map<Message, LimitHandoff>>();

function limitHandoffs(transcript: Message[]) {
  const cached = handoffCache.get(transcript);
  if (cached) return cached;
  const handoffs = new Map<Message, LimitHandoff>();
  for (let i = 0; i < transcript.length; i++) {
    const handoff = transcript[i];
    const switched = handoff.tool?.usageWait;
    if (!switched?.account?.trim() || switched.resumesAt !== null || !isShownMessage(handoff)) continue;
    if (switched.signedOut && switched.state === "finished") {
      handoffs.set(handoff, { earlierIds: [] });
      continue;
    }
    const limit = planLimit(handoff);
    if (!limit) continue;
    const earlierIds: string[] = [];
    handoffs.set(handoff, { earlierIds });
    if (!Number.isFinite(limit.resetsAt)) continue;
    // A retry can get a new wait id. Follow only linked errors and pane notes back to the spent wait.
    for (let j = i - 1; j >= 0 && transcript[j].id === transcript[j + 1].parentId; j--) {
      const row = transcript[j];
      if (row.role === "bot" && row.kind === "note" && !row.takenHome && !row.noteType && !row.verify) continue;
      const prior = planLimit(row);
      if (!prior || prior.ownerDeviceId !== limit.ownerDeviceId || prior.resetsAt !== limit.resetsAt ||
          prior.model !== limit.model || row.tool?.engineId !== handoff.tool?.engineId || row.replyTurnId !== handoff.replyTurnId) break;
      if (prior.model && !row.turnModel) break;
      if (row.turnModel && (row.turnModel.model !== handoff.turnModel?.model || row.turnModel.instanceId !== handoff.turnModel?.instanceId)) break;
      const wait = row.tool?.usageWait;
      if (wait && (wait.account || !Number.isFinite(wait.resumesAt))) break;
      handoffs.set(row, "folded");
      earlierIds.push(row.id);
      if (wait) break;
    }
  }
  handoffCache.set(transcript, handoffs);
  return handoffs;
}

/** Mirrors the row ChatView's Transcript renders for one message. */
export function messageVisible(message: Message, options: ChatTranscriptOptions): boolean {
  if (message.id === options.emergingId || !isShownMessage(message)) return false;
  switch (message.kind) {
    case "compaction": {
      const parsed = readContextCompaction({ value: message.compaction });
      if (parsed.status !== "valid") return parsed.status !== "invalid";
      // The first row on a boundary stays so the line marks where the summary happened; a repair row lands later in the path.
      const index = options.transcript.findIndex((item) => item.id === message.id);
      return !options.transcript.slice(0, Math.max(0, index)).some((earlier) => {
        if (earlier.kind !== "compaction") return false;
        const read = readContextCompaction({ value: earlier.compaction });
        return read.status === "valid" && read.value.coveredThroughId === parsed.value.coveredThroughId;
      });
    }
    case "secret":
      return Boolean(message.secret);
    case "connector":
      return Boolean(message.connector);
    case "options":
      if (message.card?.requestId && message.card.tool) return true;
      if (shouldHideOnboardingCard(message)) return false;
      return Boolean(message.card);
    case "activity":
      if (message.tool?.usageLimit && limitHandoffs(options.transcript).get(message) === "folded") return false;
      return Boolean(
        message.tool?.name.startsWith("error:") || activityVisibleInChat(message, options.showActivities ?? options.showToolCalls),
      );
    case "screen":
      return Boolean(message.png || message.image || message.hasImage) && (message.shown || options.showToolCalls);
    default:
      return true;
  }
}

export function chatTranscriptRows(
  items: TranscriptItem[],
  options: ChatTranscriptOptions,
): ChatTranscriptRow[] {
  let prev: Message | undefined;
  return items.map((item) => {
    const first = item.kind === "message" ? item.message : item.messages[0];
    const visible =
      item.kind === "run"
        ? activityRunVisible(item.messages, options.showActivities ?? options.showToolCalls)
        : messageVisible(first, options);
    const limitHandoff = first.tool?.usageLimit || first.tool?.usageWait?.signedOut ? limitHandoffs(options.transcript).get(first) : undefined;
    if (!visible) return { visible, newDay: false, limitHandoff };
    const newDay = !prev || new Date(prev.at).toDateString() !== new Date(first.at).toDateString();
    prev = item.kind === "message" ? item.message : item.messages.at(-1);
    return { visible, newDay, limitHandoff };
  });
}
