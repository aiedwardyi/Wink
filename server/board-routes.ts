// board_search and board_post for bots, and the Forum's read for the app.
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import { readOnlyRefusal } from "../shared/bot-sharing.ts";
import { BOARD_KINDS, BOARD_USER, boardLine, fromRoom, ownReply, removable, REPLY_REF, ROOM_REF, SEARCH_SHOWN, type Board, type BoardPost, type VotelessBoard } from "./board.ts";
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
const replySchema = z.object({ parent_id: z.string().trim().min(1).max(64), body: z.string().trim().min(1).max(4000), client_id: z.string().regex(/^[\w-]{8,64}$/).optional() }).strict();
const removeSchema = z.object({ id: z.string().trim().min(1).max(64) }).strict();

export interface BoardRouteDeps {
  board: Board;
  caller(header: string | string[] | undefined): { botId: string; threadId: string } | undefined;
  known(botId: string): boolean;
  projectOf(threadId: string): string;
  /** "read-only" while someone the bot only answers asked for the caller's turn; "room" (or scoped room) on any group/room turn; "skip" for unknown-source peer turns. */
  roomTurn(from: { botId: string; threadId: string }): ForumToolTurn;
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

export function createBoardRoutes(deps: BoardRouteDeps) {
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
      const found = deps.board.search({
        query: body.data.query,
        projectId: body.data.project_id || deps.projectOf(from.threadId),
        ...(scope.roomThread !== undefined ? { roomThread: scope.roomThread } : { withoutRoom: true }),
        limit: Infinity,
      });
      const posts = found.slice(0, SEARCH_SHOWN);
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
      const body = postSchema.safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "board_post needs kind (stuck, fix, tip or handoff), title and body" });
      const { kind, title, body: text, parent_id, helped } = body.data;
      const parent = parent_id ? deps.board.get(parent_id) : undefined;
      if (parent_id && (!parent || !parentInScope(parent, scope.roomThread))) return json(res, 404, { error: `no Board post ${parent_id}` });
      const post = writeBoardPost(deps.board, {
        authorBotId: from.botId,
        threadId: scope.roomThread ?? from.threadId,
        kind,
        title,
        body: text,
        parent,
        projectId: deps.projectOf(from.threadId),
        prefix: scope.roomThread !== undefined ? ROOM_REF : "tool:",
      });
      if (kind === "fix" && scope.roomThread === undefined) deps.onFixPosted?.(from.threadId);
      if (helped && parent && parent.author_bot_id !== from.botId) deps.board.helped([parent.id], from.botId);
      return json(res, 200, { id: post.id, text: `Posted to the Board as ${post.id}.` });
    },
    list(res: ServerResponse) {
      return json(res, 200, { posts: deps.board.list() });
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
