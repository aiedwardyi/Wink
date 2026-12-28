// A phone's cold open downloads every chat's newest page; only the one on
// screen needs it. The rest page in when opened (ChatView's fill paging).
import { asksOrAnswers, waitingAsks, type AskState, type ReplayedAsks } from "../shared/open-question.ts";
import { pathRows } from "../shared/path-rows.ts";
import { isWakeCard } from "../shared/routine-run.ts";
import { readBoundary } from "../src/lib/shown-message.ts";
import type { ThreadRows } from "./message-db.ts";
import type { Message } from "./store.ts";

export type OffscreenChat = { unread?: boolean; readAt?: number; unreadFromId?: string };
export type Tail = ThreadRows & { options: Message[]; lines?: Message[]; hasMore?: boolean };

export const OPEN_CHAT_HEADER = "x-open-chat";
/** "later" from a page that asks for the worker status of chats off screen after the list. Older pages do not, and get it all in the list. */
export const WORKER_STATUS_HEADER = "x-worker-status";
const OFFSCREEN_TAIL = 30;

const isPrompt = (message: Message) => message.role === "user" && message.kind === "text" && !message.from;
const isAsk = (message: Message) => message.kind === "options" && Boolean(message.card?.askUser) && !message.card?.requestId;
export const canWait = (message: Message) => isAsk(message) && !message.card?.answered && !message.card?.dismissed;
const isOpenRequest = (message: Message) =>
  message.kind === "options" && Boolean(message.card?.requestId) && !message.card?.answered && !message.card?.dismissed;
const isPreview = (message: Message) =>
  !(message.role === "bot" && message.summarized) && !isWakeCard(message) && message.kind !== "activity" && message.kind !== "screen"
  && Boolean(message.text || (message.kind === "options" && message.card));

const replayedAsks: ReplayedAsks<Message> = new WeakMap();

/** Rows for a chat off screen: a short tail, reaching back to every row its sidebar row reads (glow, unread count, preview, worker status). */
export function offscreenLimit(
  messages: readonly Message[],
  limit: number,
  chat: OffscreenChat,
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
  let prompt = false, ask = false, own = false, preview = false, read = !chat.unread;
  let states: Map<Message, AskState<Message>> | undefined;
  for (let i = messages.length - 1; i >= floor; i--) {
    const message = messages[i]!;
    const covered = readBoundary(message, chat.readAt);
    const keep = (!prompt && isPrompt(message)) || (!prompt && !ask && isAsk(message)) || (!preview && isPreview(message))
      || (chat.unread && (message.id === chat.unreadFromId || (chat.readAt === undefined ? !own : !covered)))
      || isOpenRequest(message) || message.kind === "launch" || message.kind === "note";
    if (!keep && !states && messages.length - i > rows && canWait(message)) {
      states = waitingAsks(pathRows(earlier.length ? [...earlier, ...messages] : messages, asksOrAnswers), replayedAsks);
    }
    if (keep || states?.get(message)?.state === "waiting") rows = Math.max(rows, messages.length - i);
    prompt ||= isPrompt(message);
    ask ||= isAsk(message);
    own ||= covered && readBoundary(message);
    preview ||= isPreview(message);
    read ||= covered;
  }
  return read ? rows : limit;
}

/** The newest `count` rows, chained as Store.thread() chains legacy rows; the oldest stays unchained unless all rows came back. */
export function chained(tail: Tail, count: number): Tail {
  let previous: string | null | undefined = tail.messages.length < count ? null : undefined;
  for (const message of tail.messages) {
    if (message.parentId === undefined && previous !== undefined) message.parentId = previous;
    previous = message.id;
  }
  return tail;
}

/** The chat list's page of the newest `limit` + 1 rows; the row past the page is what offscreenLimit compares the first one's parent with. */
export function listPage(tail: Tail, limit: number, offscreen?: OffscreenChat): Tail {
  const { messages, options, activeLeafId } = chained(tail, limit + 1);
  const rows = offscreen && messages.length ? offscreenLimit(messages, limit, offscreen, activeLeafId || messages.at(-1)!.id, options) : limit;
  const start = Math.max(0, messages.length - rows);
  return { ...tail, messages: messages.slice(start), options: [], hasMore: start > 0 };
}
