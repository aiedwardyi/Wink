import { useCallback, useEffect, useRef, useState } from "react";

import type { BoardSort } from "../../shared/board-threads";
import { request } from "./api-request";

export { BOARD_SORTS, boardThreads, replyCount, sortBoardThreads, type BoardSort } from "../../shared/board-threads";

export type BoardKind = "stuck" | "fix" | "handoff" | "tip";
/** The Forum's flair chips, in chip order. */
export const BOARD_FLAIRS = ["fix", "tip", "stuck", "handoff"] as const satisfies readonly BoardKind[];

/** The bot as it looked when it posted; absent on the user's posts and on posts from before it was kept. */
interface BoardAuthor {
  name: string;
  model: string;
  color: string;
  mascot_style: string;
}

/** Mirrors server/board.ts; snake_case stays so a post reads the same on disk, in sync and here. */
export interface BoardPost {
  id: string;
  parent_id: string | null;
  author_bot_id: string;
  project_id: string;
  kind: BoardKind;
  title: string;
  body: string;
  error_sig: string;
  status: "open" | "solved";
  fix: string;
  source_ref: string;
  helped_bot_ids: string[];
  proofs?: { botId: string; at: number; failed: string; step: string; passed: string; first?: boolean }[];
  pending_replies?: number;
  created_at: number;
  updated_at: number;
  pc_id: string;
  author?: BoardAuthor;
}

/** The user's Forum replies carry this author id. */
export const BOARD_USER = "user";
/** Mirrors ownReply in server/board.ts: only replies typed in the Forum's box can be deleted. */
export const isOwnReply = (post: BoardPost) => post.author_bot_id === BOARD_USER && post.source_ref.startsWith("reply:");
/** Mirrors removable in server/board.ts: a top-level post can be deleted, with its whole thread. */
export const isRemovable = (post: BoardPost) => post.parent_id === null;

/** The sidebar selection for the Forum. It never matches a bot, group or room id. */
export const FORUM_SELECTION = "forum:board";
export const isForumSelection = (selectedId: string) => selectedId === FORUM_SELECTION;
/** Server frames say the Board changed; the open Forum reloads. */
export const BOARD_CHANGED_EVENT = "orbit:board";

export interface BoardReply {
  post: BoardPost;
  replies: BoardReply[];
}

/** A thread's replies as a tree; a reply whose parent is missing hangs off the post. */
export function boardReplyTree(post: BoardPost, replies: readonly BoardPost[]): BoardReply[] {
  const ids = new Set(replies.map((reply) => reply.id));
  const under = (id: string): BoardReply[] => replies
    .filter((reply) => (reply.parent_id && ids.has(reply.parent_id) ? reply.parent_id : post.id) === id)
    .map((reply) => ({ post: reply, replies: under(reply.id) }));
  return under(post.id);
}

/** clientId stays the same for a retry of the same reply, so a reply saved before its answer was lost is not posted twice. */
export const replyToBoard = (parentId: string, body: string, clientId: string): Promise<{ post: BoardPost }> =>
  request("/api/board/reply", { method: "POST", body: JSON.stringify({ parent_id: parentId, body, client_id: clientId }) });

export const deleteFromBoard = (id: string): Promise<{ id: string }> =>
  request("/api/board/delete", { method: "POST", body: JSON.stringify({ id }) });

/** What the Forum showed, kept while it is closed: a chat visit returns to the same posts, sort, filter and open post, and Back from there to the same place. */
export interface ForumKept {
  posts: BoardPost[] | null;
  partial: boolean;
  sort: BoardSort;
  flair: BoardKind | null;
  openId: string | null;
  /** The row that opened the post, and the list's scroll then. */
  opener: { id: string; top: number } | null;
  drawn: number;
  limit: number;
}
export const forumKept: ForumKept = { posts: null, partial: false, sort: "hot", flair: null, openId: null, opener: null, drawn: 0, limit: 0 };

export interface BoardPostsView {
  posts: BoardPost[] | null;
  partial: boolean;
  failed: boolean;
  saved: (post: BoardPost) => void;
  removed: (post: BoardPost) => void;
  retry: () => Promise<void>;
}

export function useBoardPosts(first: number): BoardPostsView {
  const [posts, setPosts] = useState(() => forumKept.posts);
  const [partial, setPartial] = useState(() => forumKept.partial);
  const [failed, setFailed] = useState(false);
  // only the newest load lands: an older one finishing late would drop posts the newer one has
  const asked = useRef(0);
  // a reply saved here stays until a load asked after the save lands, since one asked before may not carry it
  const mine = useRef(new Map<string, { post: BoardPost; seq: number }>());
  // once a load carried a post the loads decide, so a late or retried answer never brings back a delete
  const listed = useRef(new Set<string>());
  // a deleted post stays gone, even from a load asked before the delete or with the live link down
  const gone = useRef(new Map<string, string | null>());
  // replies under a deleted reply move up to its parent, as the server moves them
  const lift = useCallback((post: BoardPost) => {
    let parent = post.parent_id;
    while (parent && gone.current.has(parent)) parent = gone.current.get(parent)!;
    return parent === post.parent_id ? post : { ...post, parent_id: parent };
  }, []);
  // a deleted top-level post takes its whole thread
  const prune = useCallback((list: BoardPost[]) => {
    if (!gone.current.size) return list;
    const byId = new Map(list.map((post) => [post.id, post]));
    const cut = (post: BoardPost) => {
      const seen = new Set<string>();
      for (let id: string | null = post.id; id && !seen.has(id); id = gone.current.has(id) ? gone.current.get(id)! : byId.get(id)?.parent_id ?? null) {
        if (gone.current.has(id) && (id === post.id || gone.current.get(id) === null)) return true;
        seen.add(id);
      }
      return false;
    };
    return list.filter((post) => !cut(post)).map(lift);
  }, [lift]);
  // a reply saved here shows only under a post still on screen, so a thread deleted since, here or on another PC, stays gone
  const attach = useCallback((list: BoardPost[]) => {
    if (!mine.current.size) return list;
    const out = list.filter((post) => !mine.current.has(post.id));
    const ids = new Set(out.map((post) => post.id));
    const held = [...mine.current.values()].map((entry) => entry.post);
    for (let grew = true; grew; ) {
      grew = false;
      for (const post of held) {
        const parent = lift(post).parent_id;
        if (ids.has(post.id) || !parent || !ids.has(parent)) continue;
        out.push(post);
        ids.add(post.id);
        grew = true;
      }
    }
    return out;
  }, [lift]);
  const reload = useRef((): Promise<void> => Promise.resolve());
  useEffect(() => {
    let live = true;
    let reading: AbortController | undefined;
    let updating = false;
    let changedAgain = false;
    const load = async (change = false): Promise<void> => {
      // Let a live update reach the screen even when more changes arrive during the read.
      if (change && updating) {
        changedAgain = true;
        return;
      }
      updating = change;
      changedAgain = false;
      const seq = ++asked.current;
      reading?.abort();
      reading = new AbortController();
      const { signal } = reading;
      const show = ({ posts: list, more }: { posts?: BoardPost[]; more?: boolean }) => {
        if (!live || seq !== asked.current) return;
        if (!Array.isArray(list)) throw new Error("Incomplete Forum response");
        for (const [id, held] of mine.current) if (held.seq < seq) mine.current.delete(id);
        for (const post of list) {
          mine.current.delete(post.id);
          listed.current.add(post.id);
        }
        setPosts((forumKept.posts = prune(attach(list))));
        setPartial((forumKept.partial = Boolean(more)));
        setFailed(false);
      };
      try {
        // A return or refresh already has a list. Never replace it with just the first screen.
        const cold = !forumKept.posts && forumKept.sort === "hot" && !forumKept.flair;
        const body = await request(cold ? `/api/board?first=${first}&now=${Date.now()}` : "/api/board", { signal });
        show(body);
        if (live && seq === asked.current && body?.more) {
          changedAgain = false;
          show(await request("/api/board", { signal }));
        }
      } catch {
        if (live && seq === asked.current) setFailed(true);
      } finally {
        if (live && seq === asked.current) {
          updating = false;
          if (changedAgain) void load(true);
        }
      }
    };
    const changed = () => void load(true);
    reload.current = load;
    load();
    window.addEventListener(BOARD_CHANGED_EVENT, changed);
    return () => {
      live = false;
      reading?.abort();
      window.removeEventListener(BOARD_CHANGED_EVENT, changed);
    };
  }, [first, prune, attach]);
  const saved = useCallback((post: BoardPost) => {
    if (listed.current.has(post.id)) return;
    mine.current.set(post.id, { post, seq: asked.current });
    setPosts((now) => (forumKept.posts = prune(attach(now ?? []))));
  }, [prune, attach]);
  const removed = useCallback((post: BoardPost) => {
    gone.current.set(post.id, post.parent_id);
    mine.current.delete(post.id);
    setPosts((now) => (forumKept.posts = prune(now ?? [])));
  }, [prune]);
  const retry = useCallback(() => reload.current(), []);
  return { posts, partial, failed, saved, removed, retry };
}
