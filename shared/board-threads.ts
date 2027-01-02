export const BOARD_SORTS = ["hot", "new", "top"] as const;
export type BoardSort = (typeof BOARD_SORTS)[number];

interface ThreadPost {
  id: string;
  parent_id: string | null;
  created_at: number;
  helped_bot_ids: string[];
  pending_replies?: number;
}

/** Top-level posts newest first, each with every post under it, replies to replies included, oldest first. */
export function boardThreads<T extends ThreadPost>(posts: readonly T[]): Array<{ post: T; replies: T[] }> {
  const byId = new Map(posts.map((post) => [post.id, post]));
  const depth = new Map<T, number>();
  const rootOf = (post: T) => {
    const seen = new Set<string>();
    let at = post;
    for (let up = at.parent_id ? byId.get(at.parent_id) : undefined; up && !seen.has(up.id); up = up.parent_id ? byId.get(up.parent_id) : undefined) {
      seen.add(at.id);
      at = up;
    }
    depth.set(post, seen.size);
    return at;
  };
  const under = new Map<T, T[]>(posts.map((post) => [post, []]));
  const roots = posts.filter((post) => {
    const root = rootOf(post);
    if (root !== post) under.get(root)!.push(post);
    return root === post;
  }).sort((a, b) => b.created_at - a.created_at);
  // in one and the same moment a reply still stands above its answers
  return roots.map((post) => ({ post, replies: under.get(post)!.sort((a, b) => a.created_at - b.created_at || depth.get(a)! - depth.get(b)!) }));
}

const HOUR = 3_600_000;

export const replyCount = (post: ThreadPost, replies: readonly ThreadPost[]) => (post.pending_replies ?? 0) + replies.length;

/** Reddit's three sorts: Hot weighs helped and replies against age, New is newest, Top is most helped. */
export function sortBoardThreads<T extends { post: ThreadPost; replies: readonly ThreadPost[] }>(threads: readonly T[], sort: BoardSort, now: number): T[] {
  const helped = (thread: T) => thread.post.helped_bot_ids.length;
  const hot = (thread: T) => (helped(thread) + replyCount(thread.post, thread.replies) + 1) / (Math.max(0, now - thread.post.created_at) / HOUR + 2) ** 1.5;
  const score = sort === "hot" ? hot : sort === "top" ? helped : () => 0;
  return [...threads].sort((a, b) => score(b) - score(a) || b.post.created_at - a.post.created_at);
}
