// Room threads ride chat sync v2 under the scope `room-<groupId>`, with the
// room's own thread ids. Bot ids inside rows travel as sync ids. Team rooms
// stay on their host.
import type { Council } from "../shared/council.ts";
import { localIdForSyncId } from "./profile-sync.ts";
import { UNTITLED_TASK, type GroupRecord, type Message, type Store } from "./store.ts";
import type { SyncChange } from "./thread-sync-v2.ts";

const ROOM_SCOPE = "room-";

export const isRoomScope = (scope: string) => scope.startsWith(ROOM_SCOPE);

export interface RoomThreadsHost {
  store: Store;
  botMap(): Record<string, string>;
  /** Mints one for a live bot that has none yet. */
  syncId(botId: string): string;
  added?(): void;
  /** A peer's delete landed: the room may show another task, and its tombstone can go now. */
  deleted?(groupId: string): void;
}

export type RoomThreads = ReturnType<typeof createRoomThreads>;

const target = (group: GroupRecord) => ({ botId: group.id, botSyncId: `${ROOM_SCOPE}${group.id}` });

export function mapCouncil({ seats, ends, verdict }: Council, map: (botId: string) => string | undefined): Council {
  const own = (botId: string) => map(botId) ?? botId;
  return {
    seats: seats.map((seat) => ({ ...seat, botId: own(seat.botId) })),
    ...(ends ? { ends: Object.fromEntries(Object.entries(ends).map(([botId, end]) => [own(botId), end])) } : {}),
    ...(verdict ? { verdict: { ...verdict, agree: verdict.agree.map(own) } } : {}),
  };
}

export function mapRow(message: Message, map: (botId: string) => string | undefined): Message {
  const next = { ...message };
  const from = message.from && map(message.from.botId);
  if (from) next.from = { ...message.from!, botId: from };
  const withBot = message.comm && map(message.comm.withBotId);
  if (withBot) next.comm = { ...message.comm!, withBotId: withBot };
  const request = message.card?.routineRequest;
  const requestBot = request && map(request.botId);
  if (requestBot) next.card = { ...message.card!, routineRequest: { ...request!, botId: requestBot } };
  if (message.council) next.council = mapCouncil(message.council, map);
  if (message.askedIds) next.askedIds = message.askedIds.map((botId) => map(botId) ?? botId);
  if (message.reactions) next.reactions = message.reactions.map((reaction) => ({ ...reaction, by: reaction.by === "user" ? "user" : map(reaction.by) ?? reaction.by }));
  return next;
}

function threadIds(group: GroupRecord): string[] {
  return [...new Set([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)])];
}

export function createRoomThreads(host: RoomThreadsHost) {
  const { store } = host;
  const room = (groupId: string) => {
    const group = store.group(groupId);
    return group && !group.hosted ? group : undefined;
  };

  function task(groupId: string, threadId: string): { title: string; createdAt: number } | undefined {
    const group = room(groupId);
    if (!group) return undefined;
    if (group.dm) return group.threadId === threadId ? { title: UNTITLED_TASK, createdAt: group.createdAt } : undefined;
    return store.groupTaskByThread(groupId, threadId);
  }

  function accepts(groupId: string, threadId: string): boolean {
    const group = room(groupId);
    return Boolean(group && (!group.dm || group.threadId === threadId));
  }

  function apply(groupId: string, threadId: string, changes: SyncChange[]): void {
    const group = room(groupId);
    if (!group || !changes.length || !accepts(groupId, threadId)) return;
    const deleted = changes.some((change) => change.kind === "delete");
    if (deleted && !threadIds(group).includes(threadId)) return;
    store.commitSyncImport((db) => {
      if (deleted) {
        store.deleteSyncedRows(threadId);
        return () => {
          if (!group.dm && group.tasks!.length > 1) store.deleteGroupTask(groupId, threadId, true);
          else store.forgetThreadRecord(threadId);
          host.deleted?.(groupId);
        };
      }
      const { events, metadata } = store.writeSyncPage(threadId, changes, db);
      return () => {
        if (!group.dm) {
          let record = store.groupTaskByThread(groupId, threadId);
          if (!record) {
            record = { threadId, title: UNTITLED_TASK, createdAt: 0 };
            group.tasks = [...(group.tasks ?? []), record];
            host.added?.();
          }
          if (metadata) {
            record.title = metadata.title;
            record.createdAt = metadata.createdAt;
          }
          group.tasks?.sort((a, b) => b.createdAt - a.createdAt);
        }
        store.syncedGroupThread(groupId, threadId);
        store.emitPage(events);
      };
    });
  }

  return {
    target(threadId: string) {
      const group = store.groupByThread(threadId);
      return group && !group.hosted ? target(group) : null;
    },
    scopes: () => store.groups.filter((group) => !group.hosted).map(target),
    accepts,
    threads: (groupId: string) => {
      const group = room(groupId);
      return group ? threadIds(group) : [];
    },
    /** Live bots' sync ids for seeding rows written before the room synced; members get one now, as `outgoing` would. */
    seedIds(groupId: string): Record<string, string> {
      for (const botId of room(groupId)?.memberIds ?? []) if (store.bot(botId)) host.syncId(botId);
      return Object.fromEntries(Object.entries(host.botMap()).filter(([botId]) => store.bot(botId)));
    },
    task,
    apply,
    /** A deleted bot has no sync id to give and keeps its local one. */
    outgoing: (message: Message) => mapRow(message, (botId) => store.bot(botId) ? host.syncId(botId) : undefined),
    incoming: (message: Message) => mapRow(message, (syncId) => localIdForSyncId(host.botMap(), syncId)),
  };
}
