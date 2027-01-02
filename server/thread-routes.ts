import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import { isOpenRequest, isSentByPerson, scanQuestion } from "../shared/open-question.ts";
import { readAttachment } from "./attachments.ts";
import { EVENTS_DIR, NATIVE_DIR, type AppConfig } from "./config.ts";
import { cardQuestion, paneNoteText } from "./context-compaction.ts";
import type { ProviderInstance } from "./contracts.ts";
import { json, readBody } from "./http-helpers.ts";
import { coldEarlierRequests, coldLoad, coldMediaPath, coldMessagePage, coldPageBefore, coldRoomPage, findInChat, findInChats, hitKey } from "./cold-thread.ts";
import { createMediaIndex } from "./media-index.ts";
import { searchHaystack, searchSnippet, type SearchHit } from "./message-db.ts";
import { resolvePeerComms, sendAnswer, type AnswerRequest, type ApprovalBus } from "./peer-approval.ts";
import { serveRoomFile } from "./rooms/files.ts";
import { screenRow } from "./rooms/mirror.ts";
import { usesRoomOrder, type BotRecord, type Message, type Store } from "./store.ts";
import { readThreadEvents } from "./thread-events.ts";
import type { createThreadSyncV2Gate } from "./thread-sync-v2-gate.ts";
import { turnIndex, turnIndexInPieces } from "./turn-index.ts";

// PC-local; never a profile-sync.json field, which builds through 1.0.205 read strictly.
const OPEN_THREAD_FILE = "open-thread.json";

type ThreadRouteDeps = {
  cfg: AppConfig;
  threadSyncGate: ReturnType<typeof createThreadSyncV2Gate>;
  store: Store;
  instanceForBot?: (bot: BotRecord, threadId?: string) => ProviderInstance | null;
  pullSyncedThread: (threadId: string) => void | Promise<void>;
  dataDir: string;
  DEFAULT_PAGE: number;
  pageSize: (raw: string | null) => number | null | undefined;
  clientMessage: (message: Message) => Message;
  /** The chat as the list names it, and the last frame before it. */
  openRecord?: (threadId: string) => { cursor: string; chat: object } | undefined;
  slimChatRow: (threadId: string) => (message: Message) => Message | Record<string, unknown>;
  messagePage: (threadId: string, limit: number, before?: string | null, from?: string | null) => { messages: unknown[]; lines?: unknown[]; hasMore?: boolean };
  messageWindow: (threadId: string, messageId: string, limit: number) => { messages: unknown[]; hasMore: boolean } | null;
  answerRequest: AnswerRequest;
  requestBehavior: (value: unknown) => "allow" | "deny" | "answer" | null;
  resolveAndSendRoutine: (res: ServerResponse, args: { botId: string; botName?: string; threadId: string; requestId: string; behavior: string }) => boolean;
  approvalBus: ApprovalBus;
  reacted?: (threadId: string, message: Message, emoji: string, by: string) => void;
};

export function createThreadRoutes(deps: ThreadRouteDeps) {
  const {
    cfg,
    threadSyncGate,
    store,
    pullSyncedThread,
    DEFAULT_PAGE,
    pageSize,
    clientMessage,
    openRecord,
    slimChatRow,
    messagePage,
    messageWindow,
    answerRequest,
    requestBehavior,
    resolveAndSendRoutine,
    approvalBus,
  } = deps;
  const openPath = join(deps.dataDir, OPEN_THREAD_FILE);
  let openThread = readOpenThread(openPath);
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let mediaIndex: ReturnType<typeof createMediaIndex> | undefined;
  const refreshing = new Map<string, Promise<void>>();
  function refresh(threadId: string, selected = false) {
    let pull = refreshing.get(threadId);
    if (!pull || selected) {
      pull = Promise.resolve(pullSyncedThread(threadId))
        .catch(error => console.warn("chat sync v2: pull failed", error))
        .finally(() => { if (refreshing.get(threadId) === pull) refreshing.delete(threadId); });
      refreshing.set(threadId, pull);
    }
    return pull;
  }
  return {
    openThread: () => openThread,
    listMessages: async (res: ServerResponse, m: RegExpMatchArray, url: URL) => {
      const threadId = m[1];
      const owner = () => store.botByThread(threadId) ?? store.groupByThread(threadId);
      const chat = owner();
      if (!chat) {
        return json(res, 404, { error: "no such conversation" });
      }
      const limit = pageSize(url.searchParams.get("limit"));
      if (limit === null) return json(res, 400, { error: "limit must be a non-negative whole number" });
      const changed = openThread !== threadId;
      if (changed) {
        openThread = threadId;
        clearTimeout(openTimer);
        openTimer = setTimeout(() => {
          openTimer = undefined;
          void writeFile(openPath, `${JSON.stringify({ threadId: openThread })}\n`).catch(() => {});
        }, 1_000);
        openTimer.unref?.();
      }
      const before = url.searchParams.get("before");
      const around = url.searchParams.get("around");
      const pages = Number(url.searchParams.get("pages") ?? 1);
      if (before && around) return json(res, 400, { error: "before and around cannot be combined" });
      if (!Number.isInteger(pages) || pages < 1 || pages > 5 || (pages > 1 && around)) return json(res, 400, { error: "invalid page count" });
      const v2 = threadSyncGate.enabled;
      if (!v2) pullSyncedThread(threadId);
      else {
        const pull = refresh(threadId, changed && limit === 0);
        const head = store.loaded(threadId) ? store.activeLeaf(threadId) : store.findHead(threadId);
        if (limit === 0 && !before && !around) return json(res, 200, { messages: [], hasMore: Boolean(head) });
        // the open chat gets what the pull brings as frames; any other empty chat would stay empty
        if (around || (!head && (before || chat.threadId !== threadId))) await pull;
      }
      // taken before the page is read: a line meanwhile replays, and the client folds repeats by id
      const record = before || around ? undefined : openRecord?.(threadId);
      // an unloaded chat pages off disk: loading a 234k-row chat for one page held this answer 5-7 s
      const count = (limit ?? DEFAULT_PAGE) * pages;
      const missing = url.searchParams.get("from");
      const group = store.groupByThread(threadId);
      const from = group ? null : before ? missing : true;
      const cold = store.loaded(threadId) ? null
        : usesRoomOrder(group, threadId) ? await coldRoomPage(store, threadId, count, { before, around })
        : around ? null
        : v2 || !before ? await coldMessagePage(store, threadId, before, count, from, () => openThread === threadId, chat)
        : await coldPageBefore(store, threadId, before, count, from);
      if (record && cold && cold !== "missing" && cold.hasMore && cold.messages.length) Object.assign(record.chat, { earlierRequests: await coldEarlierRequests(store, threadId, cold.messages, slimChatRow(threadId)) });
      if (owner()?.id !== chat.id) return json(res, 404, { error: "no such conversation" });
      if (cold === "missing") return json(res, 404, { error: "no such message" });
      if (cold) return json(res, 200, { messages: cold.messages.map(slimChatRow(threadId)), lines: cold.lines?.map(slimChatRow(threadId)), hasMore: cold.hasMore, ...record });
      if (around) {
        const window = messageWindow(threadId, around, count);
        return window ? json(res, 200, window) : json(res, 404, { error: "no such message" });
      }
      const rows = store.messagesFor(threadId);
      if (!rows.length && store.oldFileWaits(threadId)) return json(res, 500, { error: "Could not read chat history." });
      // An unknown cursor must not silently answer with the newest page -
      // the client would paginate in a circle and never reach the top.
      if (before && rows.findLastIndex((msg) => msg.id === before) < 0) {
        return json(res, 404, { error: "no such message" });
      }
      const page = messagePage(threadId, count, before, missing);
      if (record && page.hasMore && page.messages.length) Object.assign(record.chat, { earlierRequests: store.earlierRequests(threadId, rows.slice(-count), slimChatRow(threadId)) });
      return json(res, 200, { ...page, ...record });
    },
    turns: async (res: ServerResponse, m: RegExpMatchArray) => {
      const threadId = m[1];
      const bot = store.botByThread(threadId);
      if (!bot) return json(res, 404, { error: "no such conversation" });
      if (threadSyncGate.enabled) await pullSyncedThread(threadId);
      else pullSyncedThread(threadId);
      // the rail asks as the phone scrolls up; a whole-chat read here held every other request, the older page too
      if (!store.loaded(threadId)) await coldLoad(store, threadId);
      await store.checkPath(threadId);
      const path = store.activePath(threadId);
      const index = await turnIndexInPieces(path);
      if (store.botByThread(threadId)?.id !== bot.id) return json(res, 404, { error: "no such conversation" });
      const current = store.activePath(threadId);
      if (current !== path) return json(res, 200, turnIndex(current));
      return json(res, 200, index);
    },
    media: async (res: ServerResponse, m: RegExpMatchArray, url: URL) => {
      const threadId = m[1];
      if (!store.botByThread(threadId) && !store.groupByThread(threadId)) return json(res, 404, { error: "no such conversation" });
      if (threadSyncGate.enabled) await pullSyncedThread(threadId);
      else pullSyncedThread(threadId);
      // the side pane asks ahead as a long chat opens: a whole-chat read here held every other request, and a load evicted the chat in use
      mediaIndex ??= createMediaIndex(store, async (id) => {
        const rows = await coldMediaPath(store, id);
        return store.groupByThread(id)?.hosted ? rows.map(screenRow) : rows;
      });
      return json(res, 200, await mediaIndex(threadId, url.searchParams.get("v")));
    },
    messageImage: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      // Same guard as the page route above, and for the same reason twice
      // over: an unknown id should 404 deliberately rather than by accident,
      // and `messagesFor` materialises and caches a ThreadState for whatever
      // it is handed. Without this, a client asking for images on ids that
      // do not exist grows the thread map for as long as it keeps asking.
      const group = store.groupByThread(m[1]);
      if (!store.botByThread(m[1]) && !group) {
        return json(res, 404, { error: "no such conversation" });
      }
      const message = store.row(m[1]!, m[2]!);
      if (message?.kind === "screen" && message.roomFiles) {
        const file = message.roomFiles.find((each) => !each.deleted && each.type.startsWith("image/"));
        if (file && group?.hosted && await serveRoomFile(req, res, group.hosted.roomId, file.id, true)) return;
        return json(res, 404, { error: "no image on that message" });
      }
      const attachment = message?.image ? readAttachment(message.image) : null;
      const bytes = attachment?.bytes ?? (message?.png ? Buffer.from(message.png, "base64") : null);
      if (!bytes) return json(res, 404, { error: "no image on that message" });
      res.writeHead(200, {
        "content-type": attachment?.mime ?? message?.mime ?? "image/png",
        "content-length": String(bytes.byteLength),
        "x-content-type-options": "nosniff",
        // a settled message's image never changes
        "cache-control": "private, max-age=31536000, immutable",
      });
      return res.end(bytes);
    },
    search: async (res: ServerResponse, url: URL, hidden: readonly string[] = []) => {
      const q = url.searchParams.get("q") ?? "";
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit ? Math.min(Math.max(Number(rawLimit) || 0, 1), 100) : 40;
      let threadId = url.searchParams.get("threadId")?.trim() || undefined;
      // in-chat find: the page after `before`, matched against what the chat's skin draws; its `at` and `row` place it even once that row is gone
      const before = threadId ? url.searchParams.get("before") || undefined : undefined;
      const at = Number(url.searchParams.get("at") ?? NaN);
      const row = Number(url.searchParams.get("row") ?? NaN);
      const place = before && Number.isSafeInteger(at) && Number.isSafeInteger(row) ? { at, row } : undefined;
      const chips = url.searchParams.get("view") === "chips";
      if (threadId && !store.botByThread(threadId) && !store.groupByThread(threadId)) {
        return json(res, 404, { error: "no such conversation" });
      }
      const needle = q.trim().toLowerCase();
      if (threadId && needle && threadSyncGate?.enabled) {
        const bot = store.botByThread(threadId);
        const owner = bot ?? store.groupByThread(threadId);
        await refresh(threadId, true);
        if (bot) threadId = store.followedThread(bot, threadId);
        if ((store.botByThread(threadId) ?? store.groupByThread(threadId)) !== owner) {
          return json(res, 404, { error: "no such conversation" });
        }
      }
      const skip = new Set([...store.trash.threadIds(), ...hidden]);
      // the scan and the branch check are read off the server thread: a long chat scans for seconds.
      // `shown` tells whether a hit sits on its thread's visible branch - a click on
      // one that does not has to switch versions first (and only then).
      let page: SearchHit[], more: boolean, shown: ReadonlySet<string>;
      if (threadId) ({ hits: page, more, shown } = await findInChat(threadId, q, limit, { before, place, chips, skip, store, head: store.findHead(threadId) }));
      else {
        const channels = url.searchParams.get("channels");
        const listed = channels === null ? null : new Set(channels.split(","));
        for (const group of store.groups) {
          if (!group.dm) continue;
          if (listed) {
            if (listed.has(group.id)) continue;
          } else {
            if (store.lastTypedId(group.threadId) && store.findLast(group.threadId, isSentByPerson)) continue;
            const cards = store.optionRows(group.threadId);
            if (cards.some(isOpenRequest) || scanQuestion(cards)) continue;
          }
          skip.add(group.threadId);
        }
        // typing on closes the request before it
        const closed = new AbortController();
        res.once?.("close", () => closed.abort());
        try {
          ({ hits: page, more, shown } = await findInChats(store, q, limit, { chips, skip, signal: closed.signal }));
        } catch (error) {
          if (closed.signal.aborted) return;
          throw error;
        }
      }
      const threadRows = new Map<string, Map<string, Message>>();
      const messageIn = (threadId: string, messageId: string) => {
        if (!store.loaded(threadId)) return store.row(threadId, messageId);
        let rows = threadRows.get(threadId);
        if (!rows) {
          const found = new Set(page.filter((hit) => hit.threadId === threadId).map((hit) => hit.messageId));
          threadRows.set(threadId, (rows = new Map()));
          const all = store.messagesFor(threadId);
          for (let i = all.length - 1; i >= 0 && found.size; i--) if (found.delete(all[i]!.id)) rows.set(all[i]!.id, all[i]!);
        }
        return rows.get(messageId);
      };
      const hits = page
        .map((hit) => {
          const bot = store.botByThread(hit.threadId);
          const group = bot ? undefined : store.groupByThread(hit.threadId);
          if (!bot && !group) return null;
          const active = shown.has(hitKey(hit));
          const message = messageIn(hit.threadId, hit.messageId);
          // words found apart: the line is shown around the one its hit marks, and holds no copy of the whole search
          const apart = !hit.matches && { matches: 0 };
          const marked = apart ? hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength).toLowerCase() : needle;
          const snippet = message ? { ...searchSnippet(searchHaystack(clientMessage(message), chips), marked), ...apart } : {};
          if (bot) {
            const task = store.taskByThread(bot.id, hit.threadId);
            return { ...hit, ...snippet, botId: bot.id, name: bot.name, task: task?.title, onActivePath: active };
          }
          if (group) {
            const task = store.groupTaskByThread(group.id, hit.threadId);
            return { ...hit, ...snippet, groupId: group.id, name: group.name, task: task?.title, onActivePath: active };
          }
          return null;
        })
        .filter((hit): hit is NonNullable<typeof hit> => hit !== null);
      return json(res, 200, { hits, more });
    },
    exportThread: async (res: ServerResponse, m: RegExpMatchArray, url: URL) => {
      const threadId = m[1];
      const bot = store.botByThread(threadId);
      const group = bot ? undefined : store.groupByThread(threadId);
      if (!bot && !group) return json(res, 404, { error: "no such conversation" });
      const format = url.searchParams.get("format") ?? "markdown";
      if (format !== "markdown" && format !== "json") {
        return json(res, 400, { error: "format must be markdown or json" });
      }
      const title = bot
        ? (store.taskByThread(bot.id, threadId)?.title || bot.name)
        : (store.groupTaskByThread(group!.id, threadId)?.title || group!.name);
      const filename = (title.replace(/[^\w\- ]+/g, "").trim() || "conversation").slice(0, 60);
      const messages = store.activePath(threadId).filter((message) => !message.summarized).map(clientMessage);
      if (format === "json") {
        // pixels stripped - an export is for reading and archiving, and a
        // base64 desktop frame is neither
        const slim = messages.map(({ png: _png, mime: _mime, ...rest }) => rest);
        res.writeHead(200, {
          "content-type": "application/json",
          "content-disposition": `attachment; filename="${filename}.json"`,
        });
        return res.end(JSON.stringify({ name: title, threadId, messages: slim }, null, 2));
      }
      const userName = cfg.profile?.name?.trim() || "User";
      const lines: string[] = [`# ${title}`, ""];
      for (const msg of messages) {
        // a user row is not always the host's: a group member or another bot may have written it
        const who = msg.author?.kind === "person" ? msg.author.name : msg.from?.name ?? (msg.role === "user" ? userName : bot?.name ?? "Bot");
        if (msg.kind === "text" && msg.text) lines.push(`**${who}:**`, "", msg.text, "");
        else if (msg.kind === "activity" && msg.tool) lines.push(`> ${msg.tool.name}`, "");
        else if (msg.kind === "note" && msg.text) lines.push(paneNoteText(msg.text), "");
        else if (msg.kind === "screen") lines.push("> [screen capture]", "");
        else if (msg.kind === "options" && msg.card) {
          const { card } = msg;
          const asked = card.tool ? `${card.title}: ${card.subtitle}` : cardQuestion(card);
          const answer = card.answered === "answer" && card.answerText || card.answered;
          lines.push(...`${asked}${answer ? ` - answered: ${answer}` : ""}`.split(/\r?\n/).map((line) => `> ${line}`), "");
        }
      }
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}.md"`,
      });
      return res.end(lines.join("\n"));
    },
    reaction: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const body = await readBody(req);
      const emoji = String(body.emoji ?? "").slice(0, 8);
      if (!emoji) return json(res, 400, { error: "emoji required" });
      const by = typeof body.by === "string" ? body.by : "user";
      if (body.on !== undefined && typeof body.on !== "boolean") return json(res, 400, { error: "bad request" });
      const prior = body.on === undefined ? undefined : store.row(m[1], m[2]);
      const patched = store.toggleReaction(m[1], m[2], emoji, by, body.on);
      if (!patched) return json(res, 404, { error: "no such message" });
      if (patched !== prior) deps.reacted?.(m[1], patched, emoji, by);
      return json(res, 200, { message: clientMessage(patched) });
    },
    respond: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray, desktop = false) => {
      const threadId = m[1];
      const body = await readBody(req);
      const behavior = requestBehavior(body.behavior);
      if (!behavior) return json(res, 400, { error: "behavior must be allow, deny, or answer" });
      const requestId = String(body.requestId);
      const routineCard = store.optionRows(threadId).find(
        (message) => message.card?.requestId === requestId && message.card.routineRequest,
      );
      if (routineCard?.card?.routineRequest) {
        // Derive the owner from the conversation, not from the executable
        // payload being authorized. Room cards carry their trusted sender;
        // one-to-one tasks resolve through the store's thread ownership.
        const routineBotId = routineCard.from?.botId ?? store.botByThread(threadId)?.id;
        if (!routineBotId) return json(res, 400, { error: "this routine request has no valid owner" });
        const routineOwner = store.bot(routineBotId);
        if (resolveAndSendRoutine(res, {
          botId: routineBotId,
          botName: routineOwner?.name,
          threadId,
          requestId,
          behavior,
        })) return;
      }
      // peer-approval intercept (see /api/bots/:id/respond above). A peer card
      // belongs to the bus rather than to a speaker, so resolve it before we go
      // looking for one - a room between turns has no speaker to find.
      if (resolvePeerComms(approvalBus, requestId, behavior)) {
        return json(res, 200, { ok: true, outcome: behavior === "allow" ? "allowed-once" : "rejected" });
      }
      const group = store.groupByThread(threadId);
      // busyBotId is in-memory only, so an approval that outlives its turn - or
      // the process - leaves a durable card with no speaker behind it. Fall back
      // to the member that raised it, and answer even when that member is gone:
      // answerRequest closes an unreachable card, and a pending approval owns
      // the composer, so a dead end here locks the room for good.
      const pending = store.optionRows(threadId).find((message) => message.card?.requestId === requestId);
      const owner = group
        ? (pending?.from ? store.bot(pending.from.botId) : undefined) ??
          (group.busyBotId ? store.bot(group.busyBotId) : undefined)
        : store.botByThread(threadId);
      if (!owner && !pending) return json(res, 404, { error: "nothing is waiting on an answer in this conversation" });
      const instanceId = owner && deps.instanceForBot ? deps.instanceForBot(owner, threadId)?.instanceId ?? "" : owner?.modelSelection.instanceId ?? "";
      const outcome = await answerRequest(threadId, instanceId, requestId, behavior, body.message, owner ? { id: owner.id, name: owner.name } : undefined, desktop ? "desktop" : undefined);
      return sendAnswer(res, outcome);
    },
    events: async (res: ServerResponse, m: RegExpMatchArray, url: URL) => {
      const threadId = m[1];
      const known =
        store.bots.some((b) => store.tasks(b.id).some((t) => t.threadId === threadId)) ||
        Boolean(store.groupByThread(threadId));
      if (!known) return json(res, 404, { error: "no such thread" });
      const rawLimit = url.searchParams.get("limit");
      const parsedLimit = rawLimit === null ? undefined : Number(rawLimit);
      if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit <= 0)) {
        return json(res, 400, { error: "limit must be a positive whole number" });
      }
      const limit = parsedLimit;
      return json(res, 200, readThreadEvents({ eventsDir: EVENTS_DIR, nativeDir: NATIVE_DIR, threadId, limit }));
    },
  };
}

function readOpenThread(path: string): string | null {
  try {
    const { threadId } = JSON.parse(readFileSync(path, "utf8"));
    return typeof threadId === "string" && threadId ? threadId : null;
  } catch {
    return null;
  }
}
