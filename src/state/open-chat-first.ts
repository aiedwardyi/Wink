import type { LiveFrame } from "@/lib/live-events";
import { streamResetFor } from "@/lib/turn-stage";
import { chatFrameAfterSnapshot } from "./first-chat-snapshot";
import type { AppState, Bot, BotAnnouncement, Group, Message } from "./store-types";

type Chats = { bots: Bot[]; groups: Group[] };
type OpenChat = { threadId: string; messages: Message[]; pageHead?: string };
type OpenPage = { messages?: Message[]; hasMore?: boolean; cursor?: string; chat?: Partial<BotAnnouncement> | Partial<Group> };
type Frame = LiveFrame & { seq?: number; threadId?: string; bot?: { id: string }; group?: { id: string }; message?: Message; workerPermissions?: Message[] };

const LIVE_KINDS = new Set(["message", "message.patch", "thread", "runtime", "turn.dispatch", "peer.preview"]);

const threadOf = (frame: Frame) => LIVE_KINDS.has(frame.kind) ? frame.threadId ?? (frame.event as { threadId?: string } | undefined)?.threadId : undefined;
const recordOf = (frame: Frame) => frame.kind === "bot" ? frame.bot?.id : frame.kind === "group" ? frame.group?.id : undefined;
const seqOf = (cursor?: string) => cursor ? Number(cursor.slice(cursor.lastIndexOf(":") + 1)) : -1;

/** The end of a page from a server that does not name it: only a page without branches has just one. */
function lineEnd(rows: Message[]): string | undefined {
  return rows.every((row, i) => !i || row.parentId === undefined || row.parentId === rows[i - 1]!.id) ? rows.at(-1)?.id : undefined;
}

/** The chat on screen, drawn from its own page and live from there, while the list of all chats is on its way. */
export function createOpenChatFirst(deps: {
  chats: () => Chats & Partial<Pick<AppState, "olderPatches">>;
  waiting: () => boolean;
  fetchPage: (chat: OpenChat) => Promise<OpenPage>;
  draw: (chat: Bot | Group) => void;
  sent?: Map<string, Message>;
  held: Frame[];
  handle: (frame: Frame) => void;
  cover: (frame: Frame) => boolean;
  covered: (frames: Frame[]) => void;
}) {
  let line = 0;
  let hello: string | undefined;
  let listed = false;
  const asked = new Set<string>();
  /** The last frame a chat's rows and its record hold. */
  const rows = new Map<string, number>();
  const records = new Map<string, number>();
  /** The last saved line of a reply beside the main one: the words before it are in it. */
  const saved = new Map<string, number>();
  const pages = new Map<string, OpenPage>();
  /** The helpers a frame named for the branch it opened. */
  const helpers = new Map<string, { seq: number; rows: Message[] }>();
  const all = () => [...deps.chats().bots, ...deps.chats().groups];
  const drawnRecord = (id: string) => all().some((chat) => chat.id === id && rows.has(chat.threadId));
  const live = (frame: Frame) => {
    const thread = threadOf(frame);
    if (thread !== undefined) return rows.has(thread) || (thread.startsWith("room-reply-") && deps.chats().groups.some((group) => rows.has(group.threadId)));
    const id = recordOf(frame);
    return id !== undefined && (records.has(id) || drawnRecord(id));
  };
  const note = (frame: Frame) => {
    const thread = threadOf(frame), id = recordOf(frame), seq = frame.seq ?? -1;
    if (frame.kind === "message" && frame.message) deps.sent?.delete(frame.message.id);
    if (thread !== undefined) rows.set(thread, Math.max(seq, rows.get(thread) ?? -1));
    if (thread !== undefined && frame.workerPermissions) helpers.set(thread, { seq, rows: frame.workerPermissions });
    if (id !== undefined) records.set(id, Math.max(seq, records.get(id) ?? -1));
    const side = frame.kind === "message" && frame.message?.roomReplyId;
    if (side && streamResetFor(frame.message!) === "stream") saved.set(`room-reply-${side}`, seq);
  };
  const holds = ({ cursor, messages }: OpenPage, frame: Frame) => !chatFrameAfterSnapshot(frame, cursor)
    // the older list still brings the old state of a row above this page
    && (frame.kind !== "message.patch" || messages!.some((row) => row.id === frame.message?.id));
  return {
    /** A new hello: what was live on the line before it may have a gap. */
    reset(cursor?: string) {
      line++;
      hello = cursor;
      listed = false;
      asked.clear();
      rows.clear();
      records.clear();
      saved.clear();
      pages.clear();
      helpers.clear();
    },
    async ask(chat?: OpenChat) {
      if (!chat || !hello || listed || !deps.waiting() || asked.has(chat.threadId)) return;
      const { threadId } = chat, from = line, places = new Map<string, number>();
      for (const row of chat.messages) places.set(row.id, -1);
      asked.add(threadId);
      const page = await deps.fetchPage(chat).catch(() => null);
      const open = all().find((row) => row.threadId === threadId);
      if (from !== line || listed || !deps.waiting() || !page?.messages || !open) return;
      const { hasMore = false, cursor } = page;
      let messages = page.messages;
      const record = page.chat ? { workerPermissions: open.workerPermissions, ...page.chat } : "memberIds" in open ? open : { ...open, activeLeafId: lineEnd(messages) };
      if (record.threadId !== threadId || ("activeLeafId" in record && !record.activeLeafId)) return;
      const leaf = "activeLeafId" in open ? open.activeLeafId : undefined;
      const sent = leaf && !places.has(leaf) && !messages.some((row) => row.id === leaf);
      if (open.messages !== chat.messages) {
        messages = messages.slice();
        messages.forEach((row, i) => places.set(row.id, i));
        // Keep new lines before their next neighbor on the page, even off the active branch.
        let next = messages.length;
        for (let i = open.messages.length - 1; i >= 0; i--) {
          const row = open.messages[i]!, at = places.get(row.id);
          if (at === undefined) messages.splice(next, 0, row);
          else if (at >= 0) next = at;
        }
      }
      deps.draw({ ...record, ...(sent && { activeLeafId: leaf }), messages, hasMore } as Bot | Group);
      rows.set(threadId, seqOf(hello));
      pages.set(threadId, page);
      if (page.chat) records.set(open.id, seqOf(cursor));
      const covered: Frame[] = [];
      for (const frame of deps.held.splice(0)) {
        if (!live(frame)) deps.held.push(frame);
        else {
          note(frame);
          if (holds(page, frame)) {
            if (deps.cover(frame)) covered.push(frame);
          } else deps.handle(frame);
        }
      }
      deps.covered(covered);
    },
    /** Whether this frame moves a chat that is already live. */
    takes(frame: Frame) {
      if (!live(frame)) return false;
      note(frame);
      return true;
    },
    /** The stream sends a frame again when it opens from a list older than this chat's page. */
    repeats(frame: Frame) {
      const thread = threadOf(frame) ?? "", id = recordOf(frame), at = rows.get(thread) ?? saved.get(thread) ?? records.get(id ?? "");
      if (at === undefined || frame.seq === undefined) return false;
      const page = pages.get(thread), side = frame.message?.roomReplyId;
      if (!page || !holds(page, frame)) {
        // the page had this badge first
        if (id !== undefined && frame.seq <= at && deps.cover(frame)) deps.covered([frame]);
        return frame.seq <= at;
      }
      // the words typed before this line are not on the page: they end with it, once
      if (frame.seq > (side ? rows.get(`room-reply-${side}`) ?? -1 : at) && deps.cover(frame)) deps.covered([frame]);
      return true;
    },
    /** The list with what is live by now: it was read before those lines came. */
    keep<T extends Chats & { cursor?: string }>(list: T): T {
      listed = true;
      const at = seqOf(list.cursor);
      const now = new Map(all().map((chat) => [chat.id, chat]));
      const kept = <C extends Bot | Group>(chat: C): C => {
        const mine = now.get(chat.id) as C | undefined;
        if (!mine) return chat;
        const newer = (records.get(chat.id) ?? -1) > at;
        if (mine.threadId !== chat.threadId) return newer ? mine : chat;
        if (!newer && !rows.has(mine.threadId)) return chat;
        const named = helpers.get(mine.threadId), patches = deps.chats().olderPatches?.[mine.threadId];
        const workerPermissions = (named && named.seq > at ? named.rows : chat.workerPermissions)?.map((row) => patches?.[row.id] ?? row);
        const { workerStatusLater, earlierReplies } = chat;
        const page = pages.get(chat.threadId);
        if (page && Math.max(seqOf(page.cursor), rows.get(chat.threadId) ?? -1) < at) {
          // Late events still deliver replies, but cannot move the branch back.
          pages.set(chat.threadId, { cursor: list.cursor, messages: chat.messages });
          if (!newer) records.set(chat.id, at);
          const ids = new Set(chat.messages.map(row => row.id));
          const start = mine.pageHead && chat.hasMore ? mine.messages.findIndex(row => row.id === chat.messages[0]?.id) : -1;
          const earlier = start > 0 ? mine.messages.slice(0, start).filter(row => !ids.has(row.id)) : [];
          const sent = mine.messages.filter(row => deps.sent?.get(row.id) === row && !ids.has(row.id));
          const leaf = "activeLeafId" in mine && sent.some(row => row.id === mine.activeLeafId) ? mine : chat;
          return { ...(newer ? mine : chat), workerPermissions, workerStatusLater, earlierReplies,
            messages: [...earlier, ...chat.messages, ...sent], hasMore: earlier.length ? mine.hasMore : chat.hasMore,
            pageHead: earlier.length ? chat.messages[0]?.id : undefined, ..."activeLeafId" in leaf && { activeLeafId: leaf.activeLeafId } };
        }
        if (newer) return { ...mine, workerPermissions, workerStatusLater, earlierReplies };
        const unread = records.get(chat.id) === at ? mine.unread : chat.unread;
        const { messages, hasMore, pageHead } = mine;
        return { ...chat, unread, workerPermissions, messages, hasMore, pageHead, ..."pageLines" in mine && { pageLines: mine.pageLines }, ..."activeLeafId" in mine && { activeLeafId: mine.activeLeafId } };
      };
      const merge = <C extends Bot | Group>(current: C[], listed: C[]) => [
        ...current.filter(chat => (records.get(chat.id) ?? -1) > at && !listed.some(row => row.id === chat.id)),
        ...listed.map(kept),
      ];
      return { ...list, bots: merge(deps.chats().bots, list.bots), groups: merge(deps.chats().groups, list.groups) };
    },
    restored: (id: string, seq: number) => (records.get(id) ?? -1) > seq,
    isLive: (threadId: string) => rows.has(threadId),
  };
}
