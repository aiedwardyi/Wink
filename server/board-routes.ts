// board_search and board_post for bots, and the Forum's read for the app.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import { boardThreads, sortBoardThreads } from "../shared/board-threads.ts";
import { readOnlyRefusal } from "../shared/bot-sharing.ts";
import { BOARD_KINDS, BOARD_USER, boardLine, boardPostContentRevision, fromRoom, ownReply, removable, REPLY_REF, ROOM_REF, SEARCH_SHOWN, type Board, type BoardPost, type VotelessBoard } from "./board.ts";
import { forumAnswer, forumLine, forumTips, forumUpdate, reportsSuccess } from "./forum-search.ts";
import type { ForumProof } from "./forum-use.ts";
import { json, readBody } from "./http-helpers.ts";
import type { ForumToolTurn } from "./rooms/guards.ts";

export const BOARD_ROUTES = { search: "/api/internal/board-search", post: "/api/internal/board-post", list: "/api/board", reply: "/api/board/reply", remove: "/api/board/delete" } as const;

export interface WriteBoardPostInput {
  authorBotId: string;
  threadId: string;
  kind: (typeof BOARD_KINDS)[number];
  title: string;
  body: string;
  parent?: BoardPost;
  projectId: string;
  errorSig?: string;
  fix?: string;
  questions?: string[];
  prefix?: "tool:" | typeof ROOM_REF | "auto:";
}

/** Shared board_post writer used by both bot tool calls and automatic error-recovery fix posts. */
export function writeBoardPost(board: VotelessBoard, input: WriteBoardPostInput): BoardPost {
  const prefix = input.prefix ?? "tool:";
  const parentId = input.parent?.id ?? "";
  const event = (n: number) =>
    createHash("sha256").update(JSON.stringify([input.kind, input.title, input.body, parentId, ...(n ? [n] : [])])).digest("hex").slice(0, 16);
  return board.post({
    author_bot_id: input.authorBotId,
    kind: input.kind,
    title: input.title,
    body: input.body,
    parent_id: input.parent?.id ?? null,
    project_id: input.parent?.project_id ?? input.projectId,
    error_sig: input.errorSig ?? input.parent?.error_sig,
    fix: input.fix ?? (input.kind === "fix" ? input.body : undefined),
    questions: input.questions,
    source_ref: board.next((n) => `${prefix}${input.threadId}:${event(n)}`),
  });
}

const searchSchema = z.object({ query: z.string().trim().min(1).max(200), project_id: z.string().trim().max(160).optional() }).strict();
const postSchema = z.object({
  kind: z.enum(BOARD_KINDS),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(4000),
  parent_id: z.string().trim().min(1).max(64).optional(),
  helped: z.boolean().optional(),
}).strict();
const questions = z.array(z.string().trim().min(1).max(200)).min(2).max(3);
const forumPostSchema = postSchema.extend({ questions: questions.optional() });
const replySchema = z.object({ parent_id: z.string().trim().min(1).max(64), body: z.string().trim().min(1).max(4000), client_id: z.string().regex(/^[\w-]{8,64}$/).optional() }).strict();
const removeSchema = z.object({ id: z.string().trim().min(1).max(64) }).strict();

export interface BoardRouteDeps {
  board: Board;
  caller(header: string | string[] | undefined): { botId: string; threadId: string } | undefined;
  known(botId: string): boolean;
  projectOf(threadId: string): string;
  /** "read-only" while someone the bot only answers asked for the caller's turn; "room" (or scoped room) on any group/room turn; "skip" for unknown-source peer turns. */
  roomTurn(from: { botId: string; threadId: string }): ForumToolTurn;
  forumTurn?(threadId: string): object | undefined;
  forumQuestions?: string;
  forumScore?(post: BoardPost): number;
  forumShown?(botId: string, threadId: string, posts: BoardPost[], query: string, numbers?: number[]): void;
  proofs?(post: BoardPost): ForumProof[];
  /** Called when a bot manually posts a fix, so automatic fix-posting skips the same turn. */
  onFixPosted?(threadId: string): void;
}

function normalizeRoomTurn(turn: ForumToolTurn, threadId: string): { skip: boolean; readOnly: boolean; roomThread?: string } {
  if (turn === "skip") return { skip: true, readOnly: true };
  if (turn === "read-only") return { skip: false, readOnly: true, roomThread: threadId };
  if (turn === "room") return { skip: false, readOnly: false, roomThread: threadId };
  if (turn && typeof turn === "object") return { skip: false, readOnly: turn.readOnly === true, roomThread: turn.roomThread };
  return { skip: false, readOnly: false };
}

function parentInScope(parent: BoardPost, roomThread: string | undefined): boolean {
  if (roomThread === undefined) return !fromRoom(parent);
  return parent.source_ref.startsWith(`${ROOM_REF}${roomThread}:`);
}

function readQuestions(path: string) {
  try {
    return z.record(z.string(), z.object({ revision: z.string(), questions })).parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

export function createBoardRoutes(deps: BoardRouteDeps) {
  const old = deps.forumTurn && deps.forumQuestions ? readQuestions(deps.forumQuestions) : undefined;
  const searchable = (post: BoardPost) => {
    const entry = old?.[post.id];
    return entry && !post.questions && entry.revision === boardPostContentRevision(post) ? { ...post, questions: entry.questions } : post;
  };
  const revision = (post: BoardPost) => {
    const { question } = forumAnswer(post, deps.board.get);
    return boardPostContentRevision(post) + (question ? boardPostContentRevision(question) : "");
  };
  const searches = new WeakMap<object, { botId: string; threadId: string; shown: Map<string, string> }>();
  const source = (req: IncomingMessage) => {
    const from = deps.caller(req.headers.authorization);
    return from && deps.known(from.botId) ? from : undefined;
  };
  return {
    async search(req: IncomingMessage, res: ServerResponse) {
      const from = source(req);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const body = searchSchema.safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "board_search needs a query" });
      const scope = normalizeRoomTurn(deps.roomTurn(from), from.threadId);
      if (scope.skip) return json(res, 200, { count: 0, total: 0, text: "No Board posts match." });
      const turn = scope.roomThread === undefined && deps.forumTurn?.(from.threadId);
      if (turn) {
        const previous = searches.get(turn);
        const shown = previous?.botId === from.botId && previous.threadId === from.threadId ? previous.shown : new Map<string, string>();
        const { query, project_id } = body.data;
        const number = /^#(\d+)$/.exec(query);
        const ids = [...shown.keys()];
        const selected = number && deps.board.get(ids[Number(number[1]) - 1] ?? "");
        const tips = number
          ? selected && !fromRoom(selected) && shown.get(selected.id) === revision(selected) ? [{ post: forumAnswer(selected, deps.board.get), kind: "Post" as const }] : []
          : forumTips(deps.board.list().filter((post) => !fromRoom(post)).map(searchable), query, from.botId, project_id || deps.projectOf(from.threadId), deps.forumScore);
        const lines = tips.map(({ post, kind }) => {
          if (!shown.has(post.id)) ids.push(post.id);
          shown.set(post.id, revision(post));
          return forumLine(post, ids.indexOf(post.id) + 1, kind);
        });
        searches.set(turn, { ...from, shown });
        const read = tips.filter(({ kind }) => kind !== "Maybe").map(({ post }) => post);
        if (tips.length) deps.forumShown?.(from.botId, from.threadId, read, query, read.map((post) => ids.indexOf(post.id) + 1));
        if (tips.some(({ kind }) => kind === "Maybe")) lines.push("Open with board_search query #number.");
        return json(res, 200, { count: tips.length, total: tips.length, text: lines.join("\n\n") || "No Board posts match." });
      }
      const found = deps.board.search({
        query: body.data.query,
        projectId: body.data.project_id || deps.projectOf(from.threadId),
        ...(scope.roomThread !== undefined ? { roomThread: scope.roomThread } : { withoutRoom: true }),
        limit: Infinity,
      });
      const posts = found.slice(0, SEARCH_SHOWN);
      if (posts.length && scope.roomThread === undefined && !scope.readOnly) deps.forumShown?.(from.botId, from.threadId, posts, body.data.query);
      const more = found.length - posts.length;
      const lines = [...posts.map((post) => boardLine(post)), ...(more ? [`+${more} more match${more === 1 ? "" : "es"}, search more specifically.`] : [])];
      // count is the posts shown, total every match
      return json(res, 200, { count: posts.length, total: found.length, text: posts.length ? lines.join("\n\n") : "No Board posts match." });
    },
    async post(req: IncomingMessage, res: ServerResponse) {
      const from = source(req);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const scope = normalizeRoomTurn(deps.roomTurn(from), from.threadId);
      if (scope.skip) return json(res, 403, { error: "board_post is unavailable while the requesting conversation is unknown" });
      if (scope.readOnly) return json(res, 403, { error: readOnlyRefusal("board_post") });
      const turn = scope.roomThread === undefined && deps.forumTurn?.(from.threadId);
      const body = forumPostSchema.safeParse(await readBody(req));
      if (!body.success || (!turn && body.data.questions)) return json(res, 400, { error: "board_post needs kind (stuck, fix, tip or handoff), title and body" });
      const { kind, title, body: text, parent_id, helped } = body.data;
      const read = turn ? searches.get(turn) : undefined;
      const shown = read?.botId === from.botId && read.threadId === from.threadId ? read.shown : undefined;
      const seen = (post: BoardPost) => shown?.get(post.id) === revision(post);
      const projectId = deps.projectOf(from.threadId);
      let parent = parent_id ? deps.board.get(parent_id) : undefined;
      if (parent_id && (!parent || !parentInScope(parent, scope.roomThread))) return json(res, 404, { error: `no Board post ${parent_id}` });
      const resolved = kind === "fix" && (!turn || reportsSuccess(text));
      if (!parent && shown && kind === "fix") {
        const matches = [...shown.keys()].map((id) => deps.board.get(id)).filter((post) =>
          post && (post.kind !== "stuck" || resolved) && seen(post) && !fromRoom(post) && post.project_id === projectId
          && post.author_bot_id !== BOARD_USER && deps.board.isTrustedForRecall(post) && forumUpdate(post, title, text));
        if (matches.length === 1) parent = matches[0];
      }
      const answer = resolved && parent?.kind === "stuck" && parent.status === "open";
      const post = writeBoardPost(deps.board, {
        authorBotId: from.botId,
        threadId: scope.roomThread ?? from.threadId,
        kind: turn && parent && !answer && kind === "fix" ? "tip" : kind,
        title,
        body: text,
        questions: kind === "fix" ? body.data.questions : undefined,
        parent,
        projectId,
        prefix: scope.roomThread !== undefined ? ROOM_REF : "tool:",
      });
      if (kind === "fix" && scope.roomThread === undefined) deps.onFixPosted?.(from.threadId);
      if (!deps.proofs && helped && parent && parent.author_bot_id !== from.botId) deps.board.helped([parent.id], from.botId);
      return json(res, 200, { id: post.id, text: `Posted to the Board as ${post.id}.` });
    },
    list(res: ServerResponse, first = 0, now = Date.now()) {
      const list = deps.board.list();
      const verified = deps.proofs;
      const posts = verified ? list.map((post) => {
        const proofs = verified(post);
        return { ...post, proofs, helped_bot_ids: [...new Set([...post.helped_bot_ids, ...proofs.map(({ botId }) => botId)])] };
      }) : list;
      if (Number.isSafeInteger(first) && first > 0 && first < posts.length) {
        const opening = sortBoardThreads(boardThreads(posts), "hot", Number.isSafeInteger(now) ? now : Date.now()).slice(0, first);
        const page = new Map<BoardPost, BoardPost & { pending_replies?: number }>();
        for (const { post, replies } of opening) {
          // One popular post can hold almost the entire Forum. Its count belongs on the first screen.
          if (replies.length > first) {
            const fix = replies.some((reply) => reply.body === post.fix) ? "" : post.fix;
            page.set(post, { ...post, fix, pending_replies: replies.length });
          } else {
            page.set(post, post);
            for (const reply of replies) page.set(reply, reply);
          }
        }
        if (page.size < posts.length) return json(res, 200, { posts: posts.flatMap((post) => page.get(post) ?? []), more: true });
      }
      return json(res, 200, { posts });
    },
    /** The user's reply in the Forum: an ordinary post under the one it answers, never a fix that solves it. */
    async reply(req: IncomingMessage, res: ServerResponse) {
      const body = replySchema.safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "a reply needs parent_id and body" });
      const parent = deps.board.get(body.data.parent_id);
      if (!parent) return json(res, 404, { error: `no Board post ${body.data.parent_id}` });
      const post = deps.board.post({
        author_bot_id: BOARD_USER,
        kind: "tip",
        title: parent.title,
        body: body.data.body,
        parent_id: parent.id,
        project_id: parent.project_id,
        source_ref: `${REPLY_REF}${body.data.client_id ?? randomUUID()}`,
      });
      return json(res, 200, { post });
    },
    /** The user deletes a top-level post with its whole thread, or only what they typed in the Forum's reply box; a bot has no route here. */
    async remove(req: IncomingMessage, res: ServerResponse) {
      const body = removeSchema.safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "a delete needs id" });
      const post = deps.board.get(body.data.id);
      if (!post) return json(res, 404, { error: `no Board post ${body.data.id}` });
      if (!removable(post) && !ownReply(post)) return json(res, 403, { error: "only a top-level post or your own reply can be deleted" });
      deps.board.remove(post.id);
      return json(res, 200, { id: post.id });
    },
  };
}
