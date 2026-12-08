import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import { askUserCardPatchSchema, settledAsk } from "./ask-user.ts";
import { validateBotCwd } from "./bot-cwd.ts";
import { EVENTS_DIR, NATIVE_DIR } from "./config.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import type { ProviderInstance } from "./contracts.ts";
import { json, readBody } from "./http-helpers.ts";
import { canChangeRoomCwd, repinRoomCwd } from "./room-cwd.ts";
import { laneKey } from "./room-lane.ts";
import { steerRoomSend } from "./room-steer.ts";
import { removeRotatingLog } from "./rotating-log.ts";
import { finishEnd, stopRoomAsks, type HostedGroup } from "./rooms/asks.ts";
import { createRoom, noticeText, roomEntry, roomPeople } from "./rooms/db.ts";
import { roomBotsRefusal } from "./rooms/guards.ts";
import { roomFile } from "./rooms/files.ts";
import { createPeopleOnlyRoom, peopleOnlyRoster, setPeopleOnly } from "./rooms/people-only.ts";
import { groupOthers } from "./group-responders.ts";
import { hostRoomFiles, stopBotChain } from "./rooms/send.ts";
import { acceptedSendMatch, parseSendId, sendFingerprint, type SendSequencer } from "./send-idempotency.ts";
import { cancelQueuedRoomParticipations } from "./steer-queue.ts";
import { scanQuestion } from "../shared/open-question.ts";
import { serverClockCap, serverSendClock } from "./send-clock.ts";
import { coldLoad } from "./cold-thread.ts";
import type { BotRecord, GroupDefaultResponder, GroupRecord, Message, Store } from "./store.ts";
import type { RecoveryFlushReason, TaskResumeScheduler } from "./task-recovery-flush.ts";

const GROUP_BUSY = "this group is working or waiting on you - finish that turn first";
const GROUP_WORKING = "this group is working - stop that turn first";

type GroupRouteDeps = {
  store: Store;
  clientMessage: (message: Message) => Message;
  registry: ProviderRegistry;
  instanceForBot?: (bot: BotRecord, threadId?: string) => ProviderInstance | null;
  roomLaneThread?: (botId: string) => string | undefined;
  createGroupTaskRequestSchema: z.ZodType<{ title?: string }>;
  checkedMemberIds: (value: unknown, roster?: readonly string[]) => { ok: true; memberIds: string[] } | { ok: false; error: string };
  checkedGroupResponder: (value: unknown, memberIds: string[]) => GroupDefaultResponder | null;
  publicGroupState: (group: GroupRecord) => Record<string, unknown>;
  groupIsWorking: (group: GroupRecord) => boolean;
  groupWithThread: (group: GroupRecord) => Record<string, unknown>;
  broadcast: (payload: Record<string, unknown>) => void;
  lastReply: Map<string, { text: string; messageId: string }>;
  sendSequencer: SendSequencer;
  resolveReplyTarget: (threadId: string, value: unknown) => Message | undefined;
  startGroupTurn: (groupId: string, text: string, replyTo?: Message, sendId?: string, askerId?: string, answersCard?: string, roomFileIds?: readonly string[], actedAt?: number, waited?: boolean, sendSeq?: number, sentAfterId?: string | null, mentionIds?: string[], human?: boolean) => Message;
  /** A bot's own call: its line keeps file names, never the host's files, as on the host's room file routes. */
  botCaller?: (req: IncomingMessage) => boolean;
  userName: () => string;
  cancelGroupTurnOperations: (groupId: string, threadId: string) => void;
  taskResumes: TaskResumeScheduler;
  bumpTurnEpoch: (botId: string) => number;
  markThreadInterrupted: (threadId: string, botId: string, epoch: number) => void;
  flushInterruptedTask: (threadId: string, botId: string, reason: RecoveryFlushReason) => void;
  closeOpenApprovals: (threadId: string, botId?: string) => void;
  releaseInterruptedBot: (botId: string, threadId: string, lane?: boolean) => void;
  /** The room's open member runs: each turn runs on its own thread. */
  memberRunsIn?: (roomThreadId: string) => Array<{ threadId: string; botId: string }>;
  memberRunThread?: (roomThreadId: string, botId: string) => string | undefined;
  /** Profile sync hears each user edit; `edited` runs before the patch lands. */
  rooms?: {
    created: () => void;
    edited: (before: GroupRecord, patch: Partial<GroupRecord>) => void;
    removed: (group: GroupRecord) => void;
  };
  /** A send waits here while chat sync is fetching this thread's newer rows. */
  syncSettled?: (threadId: string) => Promise<void>;
};

/** Rooms from before setup existed carry neither stamp and stay usable. */
export function roomSetupPending(group: GroupRecord, rows: number): boolean {
  const hasMarker =
    Object.prototype.hasOwnProperty.call(group, "setupCompletedAt") ||
    Object.prototype.hasOwnProperty.call(group, "setupSkippedAt");
  return !group.dm && hasMarker && group.setupCompletedAt == null && group.setupSkippedAt == null && rows === 0;
}

export function createGroupRoutes(deps: GroupRouteDeps) {
  const {
    store,
    clientMessage,
    registry,
    createGroupTaskRequestSchema,
    checkedMemberIds,
    checkedGroupResponder,
    publicGroupState,
    groupIsWorking,
    groupWithThread,
    broadcast,
    lastReply,
    sendSequencer,
    resolveReplyTarget,
    startGroupTurn,
    cancelGroupTurnOperations,
    taskResumes,
    bumpTurnEpoch,
    markThreadInterrupted,
    flushInterruptedTask,
    closeOpenApprovals,
    releaseInterruptedBot,
    rooms,
  } = deps;
  // a Stop that lands while a room send awaits its steer
  const roomStops = new Map<string, number>();
  const roomBots = (memberIds: string[], people: readonly string[] = []) => roomBotsRefusal(memberIds.map((id) => store.bot(id)!), people);
  /** Stop one member's turn and leave the rest of the room's queue alone; `ended` runs before the bot is free. `slot`: the run thread the turn runs on. */
  const stopMember = async (threadId: string, botId: string, ended?: () => Promise<unknown>, slot = threadId) => {
    const busy = store.bot(botId);
    const instance = busy ? (deps.instanceForBot ? deps.instanceForBot(busy, slot) : registry.get(busy.modelSelection.instanceId)) : undefined;
    // read before the interrupt: the lane lets go of the thread when the turn ends
    const lane = deps.roomLaneThread?.(botId) === slot;
    if (busy) {
      const key = lane ? laneKey(busy.id) : busy.id;
      const epoch = bumpTurnEpoch(key) - 1;
      markThreadInterrupted(slot, key, epoch);
      if (slot === threadId || store.groupByThread(threadId)?.busyBotId === busy.id) flushInterruptedTask(threadId, busy.id, "stop");
    }
    await instance?.adapter.interruptTurn(slot).catch(() => {});
    closeOpenApprovals(threadId, slot === threadId ? undefined : botId);
    if (ended) await ended().catch(() => {});
    if (busy && slot === threadId) releaseInterruptedBot(busy.id, threadId, lane);
  };
  const channelTaskBlocked = (group: GroupRecord) =>
    groupIsWorking(group) ||
    store.groupTasks(group.id).some((task) =>
      store.messagesFor(task.threadId).some(
        (message) =>
          message.kind === "options" &&
          message.card?.requestId &&
          !message.card.answered &&
          !message.card.dismissed,
      ),
    );
  return {
    order: async (req: IncomingMessage, res: ServerResponse) => {
      const parsed = z.object({ groupIds: z.array(z.string()) }).safeParse(await readBody(req));
      if (!parsed.success || !store.reorderGroups(parsed.data.groupIds)) {
        return json(res, 400, { error: "groupIds must list every group exactly once" });
      }
      return json(res, 200, { groupIds: parsed.data.groupIds });
    },
    create: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "channel must be a JSON object" });
      }
      if (body.peopleOnly !== undefined && (body.peopleOnly !== true || body.hosted !== true)) {
        return json(res, 400, { error: "peopleOnly must be true, on a hosted room" });
      }
      const roster = body.peopleOnly ? peopleOnlyRoster(body.memberIds) : checkedMemberIds(body.memberIds);
      if (!roster.ok) return json(res, 400, { error: roster.error });
      const { memberIds } = roster;
      if (body.name !== undefined && typeof body.name !== "string") {
        return json(res, 400, { error: "channel name must be a string" });
      }
      const name = body.name?.trim() || (memberIds.length ? `${store.bot(memberIds[0])!.name} & co.` : "");
      if (!name) return json(res, 400, { error: "a people-only room needs a name" });
      if (name.length > 100) return json(res, 400, { error: "channel name must be at most 100 characters" });
      let section: string | undefined;
      if (body.section !== undefined && body.section !== null) {
        if (typeof body.section !== "string") return json(res, 400, { error: "context must be a string" });
        section = body.section.trim() || undefined;
        if (section && section.length > 60) {
          return json(res, 400, { error: "context must be at most 60 characters" });
        }
      }
      let setup:
        | { bulletin: string; defaultResponder: GroupDefaultResponder; completed: true }
        | undefined;
      if (body.setup !== undefined) {
        if (!body.setup || typeof body.setup !== "object" || Array.isArray(body.setup)) {
          return json(res, 400, { error: "setup must be an object" });
        }
        const requested = body.setup as { bulletin?: unknown; defaultResponder?: unknown };
        if (typeof requested.bulletin !== "string") {
          return json(res, 400, { error: "setup.bulletin must be a string" });
        }
        if (requested.bulletin.length > 12_000) {
          return json(res, 400, { error: "setup.bulletin must be at most 12000 characters" });
        }
        const responder = checkedGroupResponder(requested.defaultResponder, memberIds);
        if (!responder) return json(res, 400, { error: "invalid setup.defaultResponder" });
        setup = { bulletin: requested.bulletin, defaultResponder: responder, completed: true };
      }
      if (body.hosted !== undefined && body.hosted !== true) return json(res, 400, { error: "hosted must be true" });
      const refusal = body.hosted ? roomBots(memberIds) : null;
      if (refusal) return json(res, 400, { error: refusal });
      const group = store.createGroup(name, memberIds, false, section, setup, body.hosted ? { roomId: (body.peopleOnly ? createPeopleOnlyRoom : createRoom)(name).id } : undefined);
      rooms?.created();
      return json(res, 201, { group: { ...publicGroupState(group), messages: [] } });
    },
    setup: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const group = store.group(m[1]);
      if (!group) return json(res, 404, { error: "no such room" });
      if (group.dm) return json(res, 400, { error: "direct-message channels do not have room setup" });
      const body = await readBody(req);
      if (body.action !== "complete" && body.action !== "skip") {
        return json(res, 400, { error: "action must be complete or skip" });
      }
      if (group.setupCompletedAt != null || group.setupSkippedAt != null) {
        return json(res, 200, { group: publicGroupState(group) });
      }
      if (store.messagesFor(group.threadId).length > 0) {
        return json(res, 409, { error: "room setup must be finished before the first message" });
      }

      const patch: Partial<Pick<GroupRecord, "cwd" | "defaultResponder" | "bulletin" | "setupCompletedAt" | "setupSkippedAt">> = {};
      if (body.action === "complete") {
        const checked = validateBotCwd(body.cwd ?? null);
        if (!checked.ok) return json(res, 400, { error: checked.error, code: checked.code });
        if (typeof body.bulletin !== "string") return json(res, 400, { error: "bulletin must be a string" });
        if (body.bulletin.length > 12_000) return json(res, 400, { error: "bulletin must be at most 12000 characters" });
        const value = body.defaultResponder as { kind?: unknown; botId?: unknown } | null;
        let responder: GroupDefaultResponder | null = null;
        if (value?.kind === "everyone") responder = { kind: "everyone" };
        else if (value?.kind === "mentions") responder = { kind: "mentions" };
        else if (value?.kind === "member" && typeof value.botId === "string" && group.memberIds.includes(value.botId)) {
          responder = { kind: "member", botId: value.botId };
        }
        if (!responder) return json(res, 400, { error: "invalid default responder" });
        patch.cwd = checked.cwd ?? undefined;
        patch.defaultResponder = responder;
        patch.bulletin = body.bulletin;
        patch.setupCompletedAt = Date.now();
      } else {
        patch.setupSkippedAt = Date.now();
      }
      rooms?.edited(group, patch);
      const updated = store.patchGroup(m[1], patch);
      if (!updated) return json(res, 404, { error: "no such room" });
      return json(res, 200, { group: publicGroupState(updated) });
    },
    createTask: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const group = store.group(m[1]);
      if (!group) return json(res, 404, { error: "no such channel" });
      if (group.dm) return json(res, 400, { error: "bot-to-bot channels keep one canonical conversation" });
      if (group.hosted) return json(res, 409, { error: "a team room keeps one conversation" });
      if (channelTaskBlocked(group)) {
        return json(res, 409, { error: GROUP_BUSY });
      }
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const request = createGroupTaskRequestSchema.safeParse(body);
      if (!request.success) return json(res, 400, { error: "title must be text" });
      const task = store.createGroupTask(group.id, request.data.title);
      if (!task) return json(res, 500, { error: "couldn't create that task" });
      const fresh = groupWithThread(store.group(group.id)!);
      broadcast({ kind: "group", group: fresh });
      return json(res, 201, { group: fresh, task });
    },
    switchTask: async (res: ServerResponse, m: RegExpMatchArray, url: URL) => {
      const group = store.group(m[1]);
      if (!group) return json(res, 404, { error: "no such channel" });
      if (group.dm) return json(res, 400, { error: "bot-to-bot channels keep one canonical conversation" });
      if (group.hosted) {
        // The shared thread stays active; an older task opens to read only.
        if (!store.groupTaskByThread(group.id, m[2])) return json(res, 404, { error: "no such channel task" });
        const view = { ...group, threadId: m[2] };
        return json(res, 200, { group: url.searchParams.get("messages") === "0" ? publicGroupState(view) : groupWithThread(view) });
      }
      if (channelTaskBlocked(group)) {
        return json(res, 409, { error: GROUP_BUSY });
      }
      const switched = store.switchGroupTask(group.id, m[2]);
      if (!switched) return json(res, 404, { error: "no such channel task" });
      const fresh = groupWithThread(switched);
      broadcast({ kind: "group", group: fresh });
      const responseGroup = url.searchParams.get("messages") === "0"
        ? publicGroupState(switched)
        : fresh;
      return json(res, 200, { group: responseGroup });
    },
    patchTask: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const group = store.group(m[1]);
      if (!group) return json(res, 404, { error: "no such channel" });
      if (group.dm) return json(res, 400, { error: "bot-to-bot channels keep one canonical conversation" });
      if (group.hosted) return json(res, 409, { error: "a team room keeps one conversation" });
      if (channelTaskBlocked(group)) {
        return json(res, 409, { error: GROUP_BUSY });
      }
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const task = store.renameGroupTask(m[1], m[2], String(body.title ?? ""));
      if (!task) return json(res, 404, { error: "no such channel task" });
      return json(res, 200, { task });
    },
    deleteTask: async (res: ServerResponse, m: RegExpMatchArray) => {
      const group = store.group(m[1]);
      if (!group) return json(res, 404, { error: "no such channel" });
      if (group.dm) return json(res, 400, { error: "bot-to-bot channels keep one canonical conversation" });
      if (group.hosted) return json(res, 409, { error: "a team room keeps one conversation" });
      if (channelTaskBlocked(group)) {
        return json(res, 409, { error: GROUP_BUSY });
      }
      if (!store.groupTaskByThread(group.id, m[2])) return json(res, 404, { error: "no such channel task" });
      lastReply.delete(m[2]);
      const updated = store.deleteGroupTask(group.id, m[2]);
      if (!updated) return json(res, 400, { error: "a channel keeps at least one task" });
      const fresh = groupWithThread(updated);
      broadcast({ kind: "group", group: fresh });
      return json(res, 200, { group: fresh });
    },
    patch: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const existing = store.group(m[1]);
      if (!existing) return json(res, 404, { error: "no such room" });
      // who answers and who is in are read when a message starts, so they may change mid-turn
      if (channelTaskBlocked(existing) && body.bulletin !== undefined) {
        return json(res, 409, { error: GROUP_BUSY });
      }
      const patch: Record<string, unknown> = {};
      if (body.name !== undefined) {
        if (typeof body.name !== "string") return json(res, 400, { error: "room name must be a string" });
        const name = body.name.trim();
        if (!name) return json(res, 400, { error: "room name must not be empty" });
        if (name.length > 100) return json(res, 400, { error: "room name must be at most 100 characters" });
        patch.name = name;
      }
      if (body.bulletin !== undefined) {
        if (typeof body.bulletin !== "string") return json(res, 400, { error: "bulletin must be a string" });
        if (body.bulletin.length > 12_000) {
          return json(res, 400, { error: "bulletin must be at most 12000 characters" });
        }
        patch.bulletin = body.bulletin;
      }
      if (body.unread !== undefined) {
        if (typeof body.unread !== "boolean") return json(res, 400, { error: "unread must be true or false" });
        patch.unread = body.unread;
      }
      if (body.readAt !== undefined) {
        if (!Number.isFinite(body.readAt)) return json(res, 400, { error: "readAt must be a time in ms" });
        patch.readAt = body.readAt;
      }
      if (body.memberIds !== undefined) {
        // A DM is the pair it was opened for; only real rooms have a roster.
        if (existing.dm) return json(res, 400, { error: "direct-message channels cannot change members" });
        const empty = peopleOnlyRoster(body.memberIds);
        const roster = empty.ok ? empty : checkedMemberIds(body.memberIds, existing.memberIds);
        if (!roster.ok) return json(res, 400, { error: roster.error.replace("channel", "room") });
        const refusal = existing.hosted ? roomBots(roster.memberIds, roomPeople(existing.hosted.roomId).map((person) => person.name)) : null;
        if (refusal) return json(res, 400, { error: refusal });
        patch.memberIds = roster.memberIds;
      }
      if (body.defaultResponder !== undefined) {
        const memberIds = (patch.memberIds as string[] | undefined) ?? existing.memberIds;
        const responder = checkedGroupResponder(body.defaultResponder, memberIds);
        if (!responder) return json(res, 400, { error: "invalid default responder" });
        patch.defaultResponder = responder;
      }
      if (body.cwd !== undefined) {
        if (existing.dm) return json(res, 400, { error: "direct-message channels cannot have a working folder" });
        if (!canChangeRoomCwd(existing.pinnedCwd)) {
          return json(res, 409, { error: "the room's working folder is fixed after its first turn" });
        }
        const checked = validateBotCwd(body.cwd);
        if (!checked.ok) return json(res, 400, { error: checked.error, code: checked.code });
        patch.cwd = checked.cwd ?? undefined;
      }
      if (body.picture !== undefined) {
        if (!existing.hosted) return json(res, 400, { error: "not a team room" });
        const file = typeof body.picture === "string" ? roomFile(existing.hosted.roomId, body.picture) : null;
        if (body.picture !== null && !file?.type.startsWith("image/")) return json(res, 400, { error: "picture must be a room image id" });
        patch.picture = file?.id;
      }
      if (body.notice !== undefined) {
        if (!existing.hosted) return json(res, 400, { error: "not a team room" });
        const entry = typeof body.notice === "string" && /^[\w-]{1,64}$/.test(body.notice) ? roomEntry(existing.hosted.roomId, body.notice) : null;
        if (body.notice !== null && !entry) return json(res, 400, { error: "notice must be a room line id" });
        patch.notice = entry ? { entryId: entry.id, by: "host", at: Date.now(), text: noticeText(entry.text) } : undefined;
      }
      // one pinned message per room; null/"" clears. The id is not
      // validated against the transcript here - a pin whose message was
      // edited away or deleted simply resolves to nothing in the UI.
      if (body.pinnedMessageId !== undefined) {
        if (body.pinnedMessageId === null || body.pinnedMessageId === "") patch.pinnedMessageId = undefined;
        else if (typeof body.pinnedMessageId === "string" && /^[\w-]+$/.test(body.pinnedMessageId)) {
          patch.pinnedMessageId = body.pinnedMessageId;
        } else return json(res, 400, { error: "pinnedMessageId must be a message id" });
      }
      // same contract as a bot's sidebar section: null/"" clears, 60 chars max
      if (body.section !== undefined) {
        if (body.section === null) patch.section = undefined;
        else if (typeof body.section !== "string") return json(res, 400, { error: "section must be a string" });
        else {
          const trimmed = body.section.trim();
          if (!trimmed) patch.section = undefined;
          else if (trimmed.length > 60) return json(res, 400, { error: "section must be at most 60 characters" });
          else patch.section = trimmed;
        }
      }
      if (body.pinned !== undefined) {
        if (typeof body.pinned !== "boolean") return json(res, 400, { error: "pinned must be a boolean" });
        patch.pinned = body.pinned;
      }
      const leaving = existing.busyBotId;
      if (Array.isArray(patch.memberIds)) {
        const members = patch.memberIds;
        const runs = deps.memberRunsIn?.(existing.threadId) ?? [];
        await Promise.all(runs.filter((run) => !members.includes(run.botId)).map((run) => stopMember(existing.threadId, run.botId, undefined, run.threadId)));
        if (leaving && !members.includes(leaving) && !runs.some((run) => run.botId === leaving)) await stopMember(existing.threadId, leaving);
      }
      if (body.cwd !== undefined) repinRoomCwd(store, existing, patch.cwd as string | undefined);
      if (existing.hosted && Array.isArray(patch.memberIds)) setPeopleOnly(existing.hosted.roomId, !patch.memberIds.length);
      rooms?.edited(existing, patch);
      const group = store.patchGroup(m[1], patch);
      if (!group) return json(res, 404, { error: "no such room" });
      return json(res, 200, { group: publicGroupState(group) });
    },
    read: async (res: ServerResponse, m: RegExpMatchArray) => {
      const group = store.patchGroup(m[1], { unread: false });
      if (!group) return json(res, 404, { error: "no such room" });
      broadcast({ kind: "group", group: publicGroupState(group) });
      return json(res, 200, { group: publicGroupState(group) });
    },
    remove: async (res: ServerResponse, m: RegExpMatchArray) => {
      const group = store.group(m[1]);
      if (!group) return json(res, 404, { error: "no such room" });
      if (groupIsWorking(group)) {
        return json(res, 409, { error: GROUP_WORKING });
      }
      const threadIds = new Set([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]);
      for (const threadId of threadIds) lastReply.delete(threadId);
      rooms?.removed(group);
      store.deleteGroup(group.id);
      for (const threadId of threadIds) {
        for (const dir of [EVENTS_DIR, NATIVE_DIR]) {
          removeRotatingLog(join(dir, `${threadId}.ndjson`));
        }
      }
      return json(res, 200, { ok: true });
    },
    postMessage: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const text = String(body.text ?? "").trim();
      if (!text) return json(res, 400, { error: "text required" });
      const group = store.group(m[1]);
      if (!group) return json(res, 404, { error: "no such group" });
      if (body.threadId !== undefined && (typeof body.threadId !== "string" || !/^[\w-]+$/.test(body.threadId))) {
        return json(res, 400, { error: "threadId must be a task id" });
      }
      const threadId = body.threadId ?? group.threadId;
      const ownsThread = group.dm
        ? group.threadId === threadId
        : Boolean(store.groupTaskByThread(group.id, threadId));
      if (!ownsThread) {
        return json(res, 409, { error: "the channel switched tasks before it could receive the message" });
      }
      const sendId = parseSendId(body.sendId);
      const replyTo = resolveReplyTarget(threadId, body.replyToId);
      const acted = typeof body.actedAt === "number" && Number.isFinite(body.actedAt) && body.actedAt >= 0 ? body.actedAt : undefined;
      // the clock is read as the send arrives: waiting for the chat below must not raise the cap a stamp ahead of it is held to
      const cap = acted === undefined ? undefined : serverClockCap();
      // the card, the clock, the sendId match and the room's turn read the chat: an unloaded one loads off the server thread rather than be read here
      if (!store.loaded(threadId)) await coldLoad(store, threadId);
      // a tapped question card is answered by the member that asked, whatever the room's rule
      const asked = typeof body.cardId === "string" ? store.messagesFor(threadId).find((message) => message.id === body.cardId) : undefined;
      const askerId = asked?.card?.askUser ? asked.from?.botId : undefined;
      const answersCard = asked?.card?.askUser ? asked.id : undefined;
      // capped by the client's own rule, so a row stamped ahead of this clock cannot reorder the line on reload
      const actedAt = acted === undefined ? undefined : Math.min(acted, serverSendClock(store.messagesFor(threadId), cap));
      const waited = body.waited === true || undefined;
      const sendSeq = typeof body.sendSeq === "number" && Number.isSafeInteger(body.sendSeq) && body.sendSeq > 0 ? body.sendSeq : undefined;
      const anchor = body.sentAfterId;
      const sentAfterId = anchor === null || typeof anchor === "string" ? anchor : undefined;
      const picked = Array.isArray(body.mentionIds) ? body.mentionIds.filter((id: unknown): id is string => typeof id === "string" && (group.memberIds.includes(id) || groupOthers(group).some((other) => other.id === id))) : [];
      const mentionIds = picked.length ? picked : undefined;
      // nobody was asked to answer: no busy patch will come to end the sender's Thinking
      const idle = () => !groupIsWorking(store.group(group.id) ?? group);
      const receipt = await sendSequencer.run(
        sendId ? `group:${group.id}:${threadId}:${sendId}` : undefined,
        sendFingerprint(text, replyTo?.id),
        async () => {
          if (sendId) {
            const accepted = acceptedSendMatch(store.messagesFor(threadId), sendId, text, replyTo?.id);
            if (accepted.kind === "conflict") {
              throw Object.assign(new Error("sendId already belongs to another message"), { status: 409 });
            }
            if (accepted.kind === "match") {
              return { ok: true as const, threadId, message: accepted.message, idle: idle() };
            }
          }
          const stops = roomStops.get(group.id);
          await deps.syncSettled?.(threadId);
          const human = !deps.botCaller?.(req);
          const roomFileIds = group.hosted ? await hostRoomFiles(group as HostedGroup, text, sendId, human) : [];
          const current = store.group(group.id);
          if (!current) throw Object.assign(new Error("no such group"), { status: 404 });
          if (current.threadId !== threadId) {
            throw Object.assign(new Error("the channel switched tasks before it could receive the message"), {
              status: 409,
            });
          }
          const steered = askerId && askerId !== current.busyBotId ? null : await steerRoomSend({ store, instanceForBot: deps.instanceForBot, userName: deps.userName, memberRunThread: deps.memberRunThread }, current, text, replyTo, sendId, answersCard, roomFileIds, actedAt, waited, sendSeq, sentAfterId, mentionIds);
          // a Stop during the steer await hands the line back, as a 1:1 Send now
          if (!steered && roomStops.get(current.id) !== stops) return { ok: true as const, cancelled: true as const, threadId };
          // a typed line answers the open question, so its asker takes it; a mention still wins
          const message = steered ?? startGroupTurn(current.id, text, replyTo, sendId, askerId ?? scanQuestion(store.messagesFor(threadId))?.from?.botId, answersCard, roomFileIds, actedAt, waited, sendSeq, sentAfterId, mentionIds, ...(human ? [] : [false] as const));
          const roomIdle = idle();
          if (sendId && roomIdle) broadcast({ kind: "group.send.idle", threadId, sendId });
          return { ok: true as const, threadId, message, idle: roomIdle };
        },
      ).catch((error: Error & { status?: number; code?: string; file?: string }) => {
        // a teammate's upload names its refused file the same way; the generic 5xx body would hide a full room
        if (error.code !== "ROOM_FILE" && error.code !== "ROOM_TEXT") throw error;
        return { status: error.status ?? 500, body: { error: error.message, code: error.code, ...(error.file === undefined ? {} : { file: error.file }) } };
      });
      return "body" in receipt ? json(res, receipt.status, receipt.body) : json(res, 202, receipt);
    },
    interrupt: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const group = store.group(m[1]);
      if (!group) return json(res, 404, { error: "no such room" });
      const rawBody = await readBody(req);
      if (rawBody !== null && (typeof rawBody !== "object" || Array.isArray(rawBody))) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const body = rawBody ?? {};
      if (body.threadId !== undefined && (typeof body.threadId !== "string" || !/^[\w-]+$/.test(body.threadId))) {
        return json(res, 400, { error: "threadId must be a task id" });
      }
      if (body.threadId !== undefined && body.threadId !== group.threadId) {
        return json(res, 409, { error: "the channel switched tasks before it could be interrupted" });
      }
      // Mark the whole room operation cancelled before awaiting the provider.
      // This covers setup-before-busy and responder handoffs, and makes every
      // queued responder observe cancellation before it can start.
      roomStops.set(group.id, (roomStops.get(group.id) ?? 0) + 1);
      cancelGroupTurnOperations(group.id, group.threadId);
      taskResumes.forgetThread(group.threadId);
      cancelQueuedRoomParticipations(group.id, group.threadId);
      if (group.hosted) {
        stopBotChain(group.hosted.roomId);
        // hides the strip even when no host bot was working
        broadcast({ kind: "group", group: publicGroupState(group) });
      }
      const stopping = group.hosted ? stopRoomAsks(group.hosted.roomId) : [];
      const busy = group.busyBotId ? store.bot(group.busyBotId) : undefined;
      const ended = stopping.length ? () => Promise.all(stopping.map((askId) => finishEnd(askId))) : undefined;
      // each member's run stops on its own thread, so the engine that asked is the one interrupted
      const runs = deps.memberRunsIn?.(group.threadId) ?? [];
      await Promise.all(runs.map((run) => stopMember(group.threadId, run.botId, undefined, run.threadId)));
      if (busy && !runs.some((run) => run.botId === busy.id)) await stopMember(group.threadId, busy.id, ended);
      else {
        closeOpenApprovals(group.threadId);
        void ended?.();
      }
      return json(res, 200, { ok: true });
    },
    stopMember,
    patchCard: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const group = store.group(m[1]);
      if (!group) return json(res, 404, { error: "no such group" });
      const existing = store.messagesFor(group.threadId).find((msg) => msg.id === m![2]);
      if (!existing?.card?.askUser) return json(res, 404, { error: "no such card" });
      const patch = askUserCardPatchSchema.parse(await readBody(req));
      const settled = patch.answered !== undefined && settledAsk(store.activePath(group.threadId), existing.id);
      if (settled) return json(res, 409, { error: "question already settled", message: clientMessage(settled) });
      const card = { ...existing.card };
      if (patch.answered !== undefined) card.answered = patch.answered;
      if (patch.dismissed) card.dismissed = true;
      const patched = store.patchMessage(group.threadId, m[2], { card });
      return json(res, 200, { message: patched && clientMessage(patched) });
    },
  };
}
