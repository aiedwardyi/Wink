// A phone's cold open downloads every chat's newest page; only the one on
// screen needs it. The rest page in when opened (ChatView's fill paging).
import { askStates } from "../shared/open-question.ts";
import { isWakeCard } from "../shared/routine-run.ts";
import type { Message } from "./store.ts";

export const OPEN_CHAT_HEADER = "x-open-chat";
/** "later" from a page that asks for the worker status of chats off screen after the list. Older pages do not, and get it all in the list. */
export const WORKER_STATUS_HEADER = "x-worker-status";
const OFFSCREEN_TAIL = 30;

const isPrompt = (message: Message) => message.role === "user" && message.kind === "text" && !message.from;
const isAsk = (message: Message) => message.kind === "options" && Boolean(message.card?.askUser) && !message.card?.requestId;
const isOpenRequest = (message: Message) =>
  message.kind === "options" && Boolean(message.card?.requestId) && !message.card?.answered && !message.card?.dismissed;
const isPreview = (message: Message) =>
  !(message.role === "bot" && message.summarized) && !isWakeCard(message) && message.kind !== "activity" && message.kind !== "screen"
  && Boolean(message.text || (message.kind === "options" && message.card));

/** Rows for a chat off screen: a short tail, reaching back to every row its sidebar row reads (glow, unread count, preview, worker status). */
export function offscreenLimit(
  messages: readonly Message[],
  limit: number,
  chat: { unread?: boolean; readAt?: number },
  activeLeafId?: string | null,
  /** Ask cards older than `messages`, when `messages` is only a thread's tail. */
  earlier: readonly Message[] = [],
): number {
  // A branched page's active path can sit anywhere in insertion order, so keep it whole.
  if (activeLeafId && activeLeafId !== messages.at(-1)?.id) return limit;
  const floor = Math.max(0, messages.length - limit);
  for (let i = Math.max(1, floor); i < messages.length; i++) {
    const parentId = messages[i]!.parentId;
    if (parentId !== undefined && parentId !== messages[i - 1]!.id) return limit;
  }
  let rows = Math.min(limit, OFFSCREEN_TAIL);
  let prompt = false, ask = false, user = false, preview = false, read = !chat.unread;
  const states = askStates(earlier.length ? [...earlier, ...messages] : messages);
  for (let i = messages.length - 1; i >= floor; i--) {
    const message = messages[i]!;
    const keep = (!prompt && isPrompt(message)) || (!prompt && !ask && isAsk(message)) || states.get(message)?.state === "waiting" || (!preview && isPreview(message))
      || (!read && (chat.readAt === undefined ? !user : message.at > chat.readAt))
      || isOpenRequest(message) || message.kind === "launch" || message.kind === "note";
    if (keep) rows = Math.max(rows, messages.length - i);
    prompt ||= isPrompt(message);
    ask ||= isAsk(message);
    user ||= message.role === "user";
    preview ||= isPreview(message);
    read ||= chat.readAt === undefined ? user : message.at <= chat.readAt;
  }
  return read ? rows : limit;
}
