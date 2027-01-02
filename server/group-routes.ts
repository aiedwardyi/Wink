import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import { duoLine, freePlayer } from "../shared/start-cards.ts";
import { askUserCardPatchSchema, choiceLabel, settledAsk } from "./ask-user.ts";
import { validateBotCwd } from "./bot-cwd.ts";
import { EVENTS_DIR, NATIVE_DIR } from "./config.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import type { ProviderInstance } from "./contracts.ts";
import { json, readBody } from "./http-helpers.ts";
import { ensureWorkspace, workspaceDir } from "./workspace.ts";
import { repinRoomCwd } from "./room-cwd.ts";
import { withoutTaker } from "./line-taker.ts";
import { laneKey } from "./room-lane.ts";
import { cancelPeerUserReplies } from "./peer-user-reply.ts";
import { steerRoomSend } from "./room-steer.ts";
import { removeRotatingLog } from "./rotating-log.ts";
import { askById, askedBy, finishEnd, roomAsks, stopRoomAsks, turnAskedBy, type HostedGroup } from "./rooms/asks.ts";
import { unshareLeft } from "./rooms/bot-sharing.ts";
import { createRoom, pinnedText, roomEntry, roomPeople, setPersonGuestLinks } from "./rooms/db.ts";
import { roomBotsRefusal } from "./rooms/guards.ts";
import { groupPictureRoom } from "../shared/group-picture.ts";
import type { QuestionReply } from "./rooms/door.ts";
import { listRoomFiles, roomFile } from "./rooms/files.ts";
import { removeSharedFile } from "./rooms/file-routes.ts";
import { unbarRoomPerson } from "./rooms/invites.ts";
import type { OwnerAction } from "../shared/room-owner.ts";
import { createPeopleOnlyRoom, peopleOnlyRoster, setPeopleOnly } from "./rooms/people-only.ts";
import { groupOthers } from "./group-responders.ts";
import { hostRoomFiles, stopBotChain, type HostFiles } from "./rooms/send.ts";
import { acceptedSendMatch, parsePasted, parseSendId, type SendSequencer } from "./send-idempotency.ts";
import { createCardAnswers, type CardClaims } from "./live-sync/card-claims.ts";
import { cancelQueuedRoomParticipations } from "./steer-queue.ts";
import { ANSWERED_IN_CHAT, answerPrefix, answerText, isAskUserCard, questionAnsweredBy, scanQuestion, shownAnswer } from "../shared/open-question.ts";
import { offersChoice, pickedList } from "../shared/chat-options.ts";
import { mentionPlaces } from "../shared/mention-picks.ts";
import { EVERYONE_MENTION, type BoxFile } from "../shared/room-routing.ts";
import { serverClockCap, serverSendClock } from "./send-clock.ts";
import { coldLoad } from "./cold-thread.ts";
import type { BotRecord, GroupDefaultResponder, GroupRecord, Message, Store } from "./store.ts";
import type { RecoveryFlushReason, TaskResumeScheduler } from "./task-recovery-flush.ts";

const GROUP_BUSY = "this group is working or waiting on you - finish that turn first";
const GROUP_WORKING = "this group is working - stop that turn first";

type Settled = { status: number; body: unknown };
type GroupRouteDeps = {
  relayHost?: () => string | null;
  cardClaims?: CardClaims;
  store: Store;
  clientMessage: (message: Message) => Message;
  registry: ProviderRegistry;
  instanceForBot?: (bot: BotRecord, threadId?: string) => ProviderInstance | null;
  /** The turn on threadId is the bot's room lane turn. */
  onRoomLane?: (botId: string, threadId: string) => boolean;
  createGroupTaskRequestSchema: z.ZodType<{ title?: string }>;
  checkedMemberIds: (value: unknown, roster?: readonly string[]) => { ok: true; memberIds: string[] } | { ok: false; error: string };
  checkedGroupResponder: (value: unknown, memberIds: string[]) => GroupDefaultResponder | null;
  groupDispatchKey?: (group: GroupRecord) => string | null;
  publicGroupState: (group: GroupRecord) => Record<string, unknown>;
  groupIsWorking: (group: GroupRecord) => boolean;
  groupWithThread: (group: GroupRecord) => Promise<Record<string, unknown>>;
  broadcast: (payload: Record<string, unknown>) => void;
  lastReply: Map<string, { text: string; messageId: string }>;
  sendSequencer: SendSequencer;
  resolveReplyTarget: (threadId: string, value: unknown) => Message | undefined;
  roomBoxReady?(group: HostedGroup): boolean | Promise<boolean>;
  startGroupTurn: (groupId: string, text: string, replyTo?: Message, sendId?: string, askerId?: string, answersCard?: string, roomFiles?: HostFiles, actedAt?: number, waited?: boolean, sendSeq?: number, sentAfterId?: string | null, mentionIds?: string[], human?: boolean, pasted?: Message["pasted"], responder?: GroupDefaultResponder, mentionAt?: number[], retry?: string[]) => Message;
  /** A line this bot's running turn took and never read gets a turn of its own. */
  drainQueuedSends?: () => void;
  startUnreadLine?: (groupId: string, threadId: string, botId: string, line: Message) => void;
  replies?: import("./rooms/question-replies.ts").RoomReplies;
  turnLine?: (slot: string) => { from: { botId: string }; turnLineId?: string } | undefined;
  limitedStarts?: ReadonlySet<string>;
  /** A bot's own call: its line keeps file names, never the host's files, as on the host's room file routes. */
  botCaller?: (req: IncomingMessage) => boolean;
  userName: () => string;
  cancelGroupTurnOperations: (groupId: string, threadId: string, keep?: (askId: string) => boolean) => void;
  taskResumes: TaskResumeScheduler;
  bumpTurnEpoch: (botId: string) => number;
  markThreadInterrupted: (threadId: string, botId: string, epoch: number) => void;
  flushInterruptedTask: (threadId: string, botId: string, reason: RecoveryFlushReason) => void;
  closeOpenApprovals: (threadId: string, replyId?: string, botId?: string) => void;
  releaseInterruptedBot: (botId: string, threadId: string, lane?: boolean) => void;
  /** Profile sync hears each user edit; `edited` runs before the patch lands. */
  rooms?: {
    created: () => void;
    edited: (before: GroupRecord, patch: Partial<GroupRecord>) => void;
    removed: (group: GroupRecord) => void;
  };
  /** A send waits here while chat sync is fetching this thread's newer rows. */
  syncSettled?: (threadId: string) => Promise<void>;
  nextOwnerOrder?: () => number;
  onOwnerSteer?: (botId: string, group: GroupRecord, threadId: string, text: string, order: number, messageId: string, slot: string) => void;
  onOwnerGroupSend?: (group: GroupRecord, threadId: string, text: string, order: number, message: Message) => void;
};

/** Rooms from before setup existed carry neither stamp and stay usable. */
export function roomSetupPending(group: GroupRecord, rows: number): boolean {
  const hasMarker =
    Object.prototype.hasOwnProperty.call(group, "setupCompletedAt") ||
    Object.prototype.hasOwnProperty.call(group, "setupSkippedAt");
  return !group.dm && hasMarker && group.setupCompletedAt == null && group.setupSkippedAt == null && rows === 0;
}

export function groupEdits(
  { store, checkedMemberIds, replies, rooms }: Pick<GroupRouteDeps, "store" | "checkedMemberIds" | "replies" | "rooms">,
  stopMember: (threadId: string, botId: string) => Promise<void>,
) {
  const roster = (group: GroupRecord, memberIds: string[]) => {
    const empty = peopleOnlyRoster(memberIds);
    const checked = empty.ok ? empty : checkedMemberIds(memberIds, group.memberIds);
    if (!checked.ok) return { error: checked.error.replace("channel", "room") };
    if (group.hosted) {
      const refusal = roomBotsRefusal(checked.memberIds.map((id) => store.bot(id)!), roomPeople(group.hosted.roomId).map((person) => person.name));
      if (refusal) return { error: refusal };
    }
    return checked;
  };
  const save = async (existing: GroupRecord, patch: Partial<GroupRecord>, removeId?: string, allowed?: () => boolean) => {
    const members = patch.memberIds;
    if (members) {
      const leaving = new Set([...(replies?.active(existing.threadId, true) ?? []).map(run => run.bot.id), ...(existing.busyBotId ? [existing.busyBotId] : [])]);
      await Promise.all([...leaving].filter(id => !members.includes(id)).map(id => stopMember(existing.threadId, id)));
    }
    // Another device can edit the roster while the interrupt is pending.
    const current = removeId === undefined ? existing : store.group(existing.id);
    if (!current || (allowed && !allowed())) return null;
    if (removeId !== undefined) patch.memberIds = current.memberIds.filter(id => id !== removeId);
    if ("cwd" in patch) repinRoomCwd(store, current, patch.cwd);
    if (current.hosted && patch.memberIds) {
      setPeopleOnly(current.hosted.roomId, !patch.memberIds.length);
      unshareLeft(current.hosted.roomId, current.memberIds.filter((id) => !patch.memberIds!.includes(id)));
    }
    rooms?.edited(current, patch);
    const group = store.patchGroup(current.id, patch);
    if (patch.memberIds) replies?.wake();
    return group;
  };
  const removeMember = async (group: HostedGroup, botId: string, allowed: () => boolean) => {
    const checked = roster(group, group.memberIds.filter(id => id !== botId));
    if ("error" in checked) return false;
    return Boolean(await save(group, { memberIds: checked.memberIds }, botId, allowed));
  };
  return { roster, save, removeMember };
}

export function duoNote(group: GroupRecord, threadId: string, text: string | undefined, store: Store) {
  if (!text || group.hosted || group.duo?.threadId !== threadId) return;
  const lead = store.bot(group.duo.lead)?.name;
  const scout = store.bot(group.memberIds[1])?.name;
  if (!lead || !scout || (text !== duoLine("en", lead, scout) && text !== duoLine("ko", lead, scout))) return;
  return `The original game is open. Keep that run alive. Work on a group copy named star-hop-next.html. Another game is optional. Start now and never wait for it. ${scout} goes first. Play the actual game. Try real jumps. State one thing you saw and tag the builder. The builder changes only that in the copy, checks the same jumps, and tags ${scout}. ${scout} tries the changed game, reports one more thing and tags the builder. The builder changes and checks it, then ends with one plain sentence naming both changes and one link to the new copy. Never reopen the running game. No intermediate links. Use only short everyday words, one thought per line, no introductions. Keep the artwork, labels, languages and controls. Adjust existing roofs or stars. Keep their shapes separate. No invented play or fixes.`;
}

export function duoGame(group: GroupRecord, threadId: string) {
  if (group.hosted || group.duo?.threadId !== threadId || group.cwd !== workspaceDir(group.id)) return;
  return join(group.cwd, "star-hop.html");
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
  const memberStops = new Map<string, number>();
  const cardAnswers = createCardAnswers(deps.cardClaims);
  /** One answer to a question at a time: a plain line that would settle one waits for the answer already on its way, and is then a line like any other. */
  const answering = <T>(threadId: string, cardId: string | undefined, answered: string | undefined, line: string | undefined, work: (settled?: Message) => Promise<T>): Promise<T> => {
    const settles = line === undefined ? undefined : questionAnsweredBy(store.messagesFor(threadId), line)?.id;
    return settles ? cardAnswers.run(`${threadId}:${settles}`, () => work()) : cardAnswers.answer(threadId, cardId, answered, work);
  };
  // A synced room displays every row, including siblings outside the selected parent chain.
  const questionConflict = (rows: Message[], asked: Message) => {
    const settled = settledAsk(rows, asked.id);
    if (!settled) return;
    return {
      status: 409,
      body: { error: "question already settled", message: clientMessage(settled.message), answer: settled.answer && clientMessage(settled.answer) },
    };
  };
  const roomBots = (memberIds: string[], people: readonly string[] = []) => roomBotsRefusal(memberIds.map((id) => store.bot(id)!), people);
  /** Stop one member's turn and leave the rest of the room's queue alone; `ended` runs before the bot is free. */
  const stopMember = async (threadId: string, botId: string, ended?: () => Promise<unknown>) => {
    cancelPeerUserReplies(botId, threadId);
    memberStops.set(`${threadId}:${botId}`, (memberStops.get(`${threadId}:${botId}`) ?? 0) + 1);
    // one still preparing has its slot already, and must not be taken for the main chat's bot
    const answering = deps.replies?.in(threadId) ?? [];
    // a short answer is not its bot's turn: the turns the bot has elsewhere go on, and one ask's own end leaves the short ones
    const shorts = answering.filter(run => run.short && run.bot.id === botId);
    if (!ended) for (const run of shorts) run.finish("cancelled");
    const beside = answering.filter(run => !run.short);
    const member = beside.findLast(run => run.bot.id === botId && !run.end) ?? beside.findLast(run => run.bot.id === botId);
    const main = store.groupByThread(threadId)?.busyBotId;
    if (!member && main !== botId && (shorts.length || (main && !beside.some(run => run.bot.id === main)))) {
      closeOpenApprovals(threadId, undefined, botId);
      await ended?.().catch(() => {});
      return;
    }
    const slot = member?.slot ?? threadId;
    member?.finish("cancelled");
    const busy = store.bot(botId);
    const instance = busy ? (deps.instanceForBot ? deps.instanceForBot(busy, slot) : registry.get(busy.modelSelection.instanceId)) : undefined;
    // read before the interrupt: the lane lets go of the thread when the turn ends
    const lane = deps.onRoomLane?.(botId, slot) === true;
    let failure: unknown;
    if (busy) {
      const key = lane ? laneKey(busy.id) : busy.id;
      const epoch = bumpTurnEpoch(key) - 1;
      markThreadInterrupted(slot, key, epoch);
      if (!member || store.groupByThread(threadId)?.busyBotId === botId) {
        try { flushInterruptedTask(threadId, busy.id, "stop"); } catch (error) { failure = error; }
      }
    }
    if (member) closeOpenApprovals(threadId, undefined, botId);
    await instance?.adapter.interruptTurn(slot).catch(() => {});
    if (!member) closeOpenApprovals(threadId, undefined, botId);
    if (ended) await ended().catch(() => {});
    if (busy && !member) releaseInterruptedBot(busy.id, threadId, lane);
    if (failure) throw failure;
  };
  const edits = groupEdits(deps, stopMember);
  const taskFrame = async (group: GroupRecord) => {
    const { id, threadId } = group;
    const frame = await groupWithThread({ ...group });
    if (store.group(id)?.threadId === threadId) broadcast({ kind: "group", group: frame });
    return frame;
  };
  const channelTaskBlocked = (group: GroupRecord) =>
    groupIsWorking(group) ||
    store.groupTasks(group.id).some((task) =>
      store.optionRows(task.threadId).some(
        (message) =>
          message.card?.requestId &&
          !message.card.answered &&
          !message.card.dismissed,
      ),
    );
  const routes = {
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
        | { bulletin: string; defaultResponder: GroupDefaultResponder; completed: true; friend?: "en" | "ko" }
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
      if (body.friend === true) {
        const bot = memberIds.length === 1 && store.bot(memberIds[0]);
        if (!bot || bot.hidden || body.hosted || body.duo || !setup) return json(res, 400, { error: "invalid friend group" });
        const locale = body.locale === "ko" ? "ko" : "en";
        if (body.friendThreadId !== undefined) {
          const room = store.groups.find((group) => group.threadId === body.friendThreadId);
          if (!room || room.dm || room.duo || room.setupCompletedAt !== room.createdAt || !room.memberIds.includes(bot.id)) return json(res, 409, { error: "invalid friend group" });
          if (!room.friend && !store.messagesFor(room.threadId).length) store.patchGroup(room.id, { friend: { lead: bot.id, threadId: room.threadId, locale } });
          return json(res, 200, { group: await groupWithThread(room) });
        }
        const existing = store.groups.find((group) => group.friend?.lead === bot.id && group.friend.threadId === group.threadId && group.memberIds.includes(bot.id));
        if (existing) return json(res, 200, { group: await groupWithThread(existing) });
        if (deps.relayHost?.() === null) return json(res, 409, { error: "phone access is off" });
        if (store.groupsFile === "unreadable") return json(res, 409, { error: "chat list unavailable" });
        setup.friend = locale;
      }
      if (body.duo === true) {
        const bot = memberIds.length === 1 && store.bot(memberIds[0]);
        if (!bot || bot.hidden || body.hosted || !setup) return json(res, 400, { error: "invalid duo" });
        const existing = store.groups.find((group) => group.duo?.lead === bot.id);
        if (existing) {
          const group = await groupWithThread(existing);
          const game = duoGame(existing, existing.threadId);
          const scout = store.bot(existing.memberIds[1]);
          // A lost creation reply can leave the pair waiting for its first line in two windows.
          if (game && existing.memberIds.length === 2 && existing.memberIds[0] === bot.id && scout && !scout.hidden && !store.messagesFor(existing.threadId).length) {
            return json(res, 200, { group, scout: scout.name, lead: bot.name, game, sendId: existing.id });
          }
          return json(res, 200, { group });
        }
        if (store.groupsFile === "unreadable" || store.botsFile === "unreadable") return json(res, 409, { error: "chat list unavailable" });
        // No await between checking the pair and saving it, including when two windows click together.
        const locale = body.locale === "ko" ? "ko" : "en";
        const id = randomUUID();
        const cwd = ensureWorkspace(id);
        const game = join(cwd, "star-hop.html");
        const html = readFileSync(new URL("./star-hop.html", import.meta.url), "utf8");
        writeFileSync(game, html.replace("navigator.language", JSON.stringify(locale)));
        const scout = store.createBot({ name: freePlayer(locale, store.bots), modelSelection: { ...bot.modelSelection }, section: bot.section, autoApprove: bot.autoApprove });
        const group = store.createGroup(name, [bot.id, scout.id], false, bot.section, { ...setup, duo: { lead: bot.id, id, cwd } });
        rooms?.created();
        return json(res, 201, { group: { ...publicGroupState(group), messages: [] }, scout: scout.name, lead: bot.name, game, sendId: id });
      }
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
      const fresh = await taskFrame(store.group(group.id)!);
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
        return json(res, 200, { group: url.searchParams.get("messages") === "0" ? publicGroupState(view) : await groupWithThread(view) });
      }
      if (channelTaskBlocked(group)) {
        return json(res, 409, { error: GROUP_BUSY });
      }
      const switched = store.switchGroupTask(group.id, m[2]);
      if (!switched) return json(res, 404, { error: "no such channel task" });
      const slim = url.searchParams.get("messages") === "0" ? publicGroupState(switched) : undefined;
      const fresh = await taskFrame(switched);
      return json(res, 200, { group: slim ?? fresh });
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
      const fresh = await taskFrame(updated);
      return json(res, 200, { group: fresh });
    },
    patch: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const reply = await routes.update(m[1], await readBody(req));
      if ("group" in reply) return json(res, 200, { group: publicGroupState(reply.group) });
      return json(res, reply.status, reply.body);
    },
    update: async (id: string, body: any): Promise<Settled | { group: GroupRecord }> => {
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { status: 400, body: { error: "body must be a JSON object" } };
      }
      const existing = store.group(id);
      if (!existing) return { status: 404, body: { error: "no such room" } };
      // who answers and who is in are read when a message starts, so they may change mid-turn
      if (body.bulletin !== undefined && channelTaskBlocked(existing)) {
        return { status: 409, body: { error: GROUP_BUSY } };
      }
      const patch: Record<string, unknown> = {};
      if (body.name !== undefined) {
        if (typeof body.name !== "string") return { status: 400, body: { error: "room name must be a string" } };
        const name = body.name.trim();
        if (!name) return { status: 400, body: { error: "room name must not be empty" } };
        if (name.length > 100) return { status: 400, body: { error: "room name must be at most 100 characters" } };
        patch.name = name;
      }
      if (body.bulletin !== undefined) {
        if (typeof body.bulletin !== "string") return { status: 400, body: { error: "bulletin must be a string" } };
        if (body.bulletin.length > 12_000) {
          return { status: 400, body: { error: "bulletin must be at most 12000 characters" } };
        }
        patch.bulletin = body.bulletin;
      }
      if (body.unread !== undefined) {
        if (typeof body.unread !== "boolean") return { status: 400, body: { error: "unread must be true or false" } };
        patch.unread = body.unread;
      }
      if (body.readAt !== undefined) {
        if (!Number.isFinite(body.readAt)) return { status: 400, body: { error: "readAt must be a time in ms" } };
        patch.readAt = body.readAt;
      }
      const removal = z.object({ removeMemberId: z.string() }).safeParse(body);
      const removeId = removal.data?.removeMemberId;
      const memberIds = removeId === undefined ? body.memberIds : existing.memberIds.filter(id => id !== removeId);
      if (memberIds !== undefined) {
        // A DM is the pair it was opened for; only real rooms have a roster.
        if (existing.dm) return { status: 400, body: { error: "direct-message channels cannot change members" } };
        const roster = edits.roster(existing, memberIds);
        if ("error" in roster) return { status: 400, body: { error: roster.error } };
        patch.memberIds = roster.memberIds;
      }
      if (body.defaultResponder !== undefined) {
        const memberIds = (patch.memberIds as string[] | undefined) ?? existing.memberIds;
        const responder = checkedGroupResponder(body.defaultResponder, memberIds);
        if (!responder) return { status: 400, body: { error: "invalid default responder" } };
        patch.defaultResponder = responder;
      }
      if (body.cwd !== undefined) {
        if (existing.dm) return { status: 400, body: { error: "direct-message channels cannot have a working folder" } };
        const checked = validateBotCwd(body.cwd);
        if (!checked.ok) return { status: 400, body: { error: checked.error, code: checked.code } };
        patch.cwd = checked.cwd ?? undefined;
      }
      if (body.picture !== undefined) {
        if (existing.dm) return { status: 400, body: { error: "not a group" } };
        const file = typeof body.picture === "string" ? roomFile(groupPictureRoom(existing), body.picture) : null;
        if (body.picture !== null && !file?.type.startsWith("image/")) return { status: 400, body: { error: "picture must be a room image id" } };
        patch.picture = file?.id;
      }
      if (body.notice !== undefined) {
        if (!existing.hosted) return { status: 400, body: { error: "not a team room" } };
        const entry = typeof body.notice === "string" && /^[\w-]{1,64}$/.test(body.notice) ? roomEntry(existing.hosted.roomId, body.notice) : null;
        if (body.notice !== null && !entry) return { status: 400, body: { error: "notice must be a room line id" } };
        patch.notice = entry ? { entryId: entry.id, by: "host", at: Date.now(), text: pinnedText(entry) } : undefined;
      }
      // one pinned message per room; null/"" clears. The id is not
      // validated against the transcript here - a pin whose message was
      // edited away or deleted simply resolves to nothing in the UI.
      if (body.pinnedMessageId !== undefined) {
        if (body.pinnedMessageId === null || body.pinnedMessageId === "") patch.pinnedMessageId = undefined;
        else if (typeof body.pinnedMessageId === "string" && /^[\w-]+$/.test(body.pinnedMessageId)) {
          patch.pinnedMessageId = body.pinnedMessageId;
        } else return { status: 400, body: { error: "pinnedMessageId must be a message id" } };
      }
      // same contract as a bot's sidebar section: null/"" clears, 60 chars max
      if (body.section !== undefined) {
        if (body.section === null) patch.section = undefined;
        else if (typeof body.section !== "string") return { status: 400, body: { error: "section must be a string" } };
        else {
          const trimmed = body.section.trim();
          if (!trimmed) patch.section = undefined;
          else if (trimmed.length > 60) return { status: 400, body: { error: "section must be at most 60 characters" } };
          else patch.section = trimmed;
        }
      }
      if (body.pinned !== undefined) {
        if (typeof body.pinned !== "boolean") return { status: 400, body: { error: "pinned must be a boolean" } };
        patch.pinned = body.pinned;
      }
      const group = await edits.save(existing, patch, removeId);
      if (!group) return { status: 404, body: { error: "no such room" } };
      return { group };
    },
    read: async (res: ServerResponse, m: RegExpMatchArray) => {
      const group = store.patchGroup(m[1], { unread: false });
      if (!group) return json(res, 404, { error: "no such room" });
      broadcast({ kind: "group", group: publicGroupState(group) });
      return json(res, 200, { group: publicGroupState(group) });
    },
    remove: async (res: ServerResponse, m: RegExpMatchArray) => {
      const reply = routes.removeGroup(m[1]);
      return json(res, reply.status, reply.body);
    },
    removeGroup: (id: string): Settled => {
      const group = store.group(id);
      if (!group) return { status: 404, body: { error: "no such room" } };
      if (groupIsWorking(group)) {
        return { status: 409, body: { error: GROUP_WORKING } };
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
      return { status: 200, body: { ok: true } };
    },
    ownerEdit: async (group: HostedGroup, change: OwnerAction): Promise<Settled> => {
      const { roomId } = group.hosted;
      if ("deleteGroup" in change) return routes.removeGroup(group.id);
      if ("letBack" in change || "guestLinks" in change) {
        const done = "letBack" in change ? unbarRoomPerson(roomId, change.letBack) : setPersonGuestLinks(roomId, change.guestLinks.personId, change.guestLinks.on);
        if (!done) return { status: 404, body: { error: "not found" } };
        store.emit({ type: "group", groupId: group.id });
      } else if ("deleteFile" in change || "files" in change) {
        try {
          if ("files" in change) return { status: 200, body: listRoomFiles(roomId, deps.userName(), true) };
          await removeSharedFile(store, group, change.deleteFile);
          broadcast({ kind: "room.files", roomId });
        } catch { return { status: 503, body: { error: "room files folder is unavailable" } }; }
      } else {
        const reply = await routes.update(group.id, change);
        if (!("group" in reply)) return reply;
      }
      return { status: 200, body: { ok: true } };
    },
    postMessage: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray): Promise<void> => {
      const reply = await routes.say(m[1], await readBody(req), req);
      return json(res, reply.status, reply.body);
    },
    /** A line for a group: `req` is the call it came with, none when another of the person's PCs sent it. */
    say: async (groupId: string, body: any, req?: IncomingMessage): Promise<Settled> => {
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { status: 400, body: { error: "body must be a JSON object" } };
      }
      const text = String(body.text ?? "").trim();
      if (!text) return { status: 400, body: { error: "text required" } };
      const group = store.group(groupId);
      if (!group) return { status: 404, body: { error: "no such group" } };
      if (body.threadId !== undefined && (typeof body.threadId !== "string" || !/^[\w-]+$/.test(body.threadId))) {
        return { status: 400, body: { error: "threadId must be a task id" } };
      }
      const threadId = body.threadId ?? group.threadId;
      const ownsThread = group.dm
        ? group.threadId === threadId
        : Boolean(store.groupTaskByThread(group.id, threadId));
      if (!ownsThread) {
        return { status: 409, body: { error: "the channel switched tasks before it could receive the message" } };
      }
      const sendId = parseSendId(body.sendId);
      const attached = Array.isArray(body.attached) ? body.attached.filter((file: Partial<BoxFile> | null): file is BoxFile => typeof file?.path === "string" && typeof file.name === "string") : undefined;
      // an answer in the person's own words, to the question their screen showed
      const worded = body.cardId === undefined && !body.replyToId && typeof body.questionId === "string" && body.questionId !== "";
      const cardId = worded ? body.questionId : typeof body.cardId === "string" && body.cardId ? body.cardId : undefined;
      // Previous clients send only cardId and the (possibly quoted) option text.
      const choice = cardId && shownAnswer({ role: "user", kind: "text", text, answersCard: cardId });
      const given = body.answered === undefined ? choice : typeof body.answered === "string" ? choiceLabel(body.answered) : undefined;
      const quoted = resolveReplyTarget(threadId, body.replyToId);
      const stops = roomStops.get(group.id);
      const acted = typeof body.actedAt === "number" && Number.isFinite(body.actedAt) && body.actedAt >= 0 ? body.actedAt : undefined;
      // the clock is read as the send arrives: waiting for the chat below must not raise the cap a stamp ahead of it is held to
      const cap = acted === undefined ? undefined : serverClockCap();
      // the choice, the card, the clock, the sendId match and the room's turn read the chat: an unloaded one loads off the server thread rather than be read here
      if (!store.loaded(threadId)) await coldLoad(store, threadId);
      const sent = store.messagesFor(threadId);
      const own = sendId ? sent.findIndex((row) => row.sendId === sendId) : -1;
      const answered = worded ? sent.find((row) => row.id === cardId)?.card?.options?.find((option) => choiceLabel(option) === choice) : given;
      const tap = !worded && body.cardId === undefined && answered === text;
      // a numbered choice goes to the bot that offered it, also when a tapped one's words hold a tag
      const before = own < 0 ? sent : sent.slice(0, own);
      const typed = cardId || tap ? undefined : pickedList(before, text, Array.isArray(body.mentionIds) && body.mentionIds.length > 0, quoted);
      // the app names the list it shows, so of two with this choice the sender may never have seen the newer one
      const unsure = typed && !quoted && body.sentAfterId !== undefined && pickedList(before.slice(0, before.indexOf(typed)), text, false);
      const offered = tap ? (quoted?.role === "bot" && offersChoice(quoted.text, text) ? quoted : undefined) : unsure ? undefined : typed;
      const tapped = tap && offered;
      const pasted = parsePasted(body.pasted, text, Boolean(tapped || (cardId && !worded)));
      if (!tapped && !worded && (body.cardId !== undefined || body.answered !== undefined) &&
          (!cardId || answered === undefined || body.replyToId || (text !== answered && choice !== answered))) {
        return { status: 400, body: { error: "send a question card and one of its choices together" } };
      }
      const offererId = offered?.from?.botId;
      const offerer = offererId && group.memberIds.includes(offererId) ? store.bot(offererId) : undefined;
      // one whose bot has left is a plain line again
      const pick = offered && (offered.author?.owner || (offerer && !offerer.hidden)) ? offered : undefined;
      // a tap shows no quote; a teammate's bot is found by it
      const replyTo = pick && !offerer ? pick : tapped ? undefined : quoted;
      const answers = cardId ?? pick?.id;
      // capped by the client's own rule, so a row stamped ahead of this clock cannot reorder the line on reload
      const actedAt = acted === undefined ? undefined : Math.min(acted, serverSendClock([{ at: store.newestStamp(threadId) }], cap));
      const waited = body.waited === true || undefined;
      const sendSeq = typeof body.sendSeq === "number" && Number.isSafeInteger(body.sendSeq) && body.sendSeq > 0 ? body.sendSeq : undefined;
      const anchor = body.sentAfterId;
      const sentAfterId = anchor === null || typeof anchor === "string" ? anchor : undefined;
      const source = !answers && typeof body.retryOf === "string" ? store.row(threadId, body.retryOf) : undefined;
      const retry = source?.role === "user" && source.text === text && source.replyToId === replyTo?.id && source.responderIds?.length === 1
        ? source.responderIds : undefined;
      const mentionIds = !answers && Array.isArray(body.mentionIds) ? body.mentionIds.filter((id: unknown): id is string => typeof id === "string") : undefined;
      const mentionAt = mentionPlaces(body.mentionAt, mentionIds);
      // A departed member still owns the tag. Only older clients need name matching.
      const picked = mentionAt ? mentionIds : mentionIds?.filter((id: string) =>
        id === EVERYONE_MENTION.id || group.memberIds.includes(id) || groupOthers(group).some((other) => other.id === id));
      // nobody was asked to answer: no busy patch will come to end the sender's Thinking
      const idle = () => !groupIsWorking(store.group(group.id) ?? group);
      const receipt = await sendSequencer.run(
        sendId ? `group:${group.id}:${threadId}:${sendId}` : undefined,
        JSON.stringify([text, replyTo?.id, answers, answered]),
        () => answering(threadId, cardId, answered, cardId || pick || quoted || own >= 0 ? undefined : text, async (remote) => {
          if (own < 0) await deps.syncSettled?.(threadId);
          if (sendId) {
            const accepted = acceptedSendMatch(store.messagesFor(threadId), sendId, text, replyTo?.id);
            if (accepted.kind === "conflict" || (accepted.kind === "match" && accepted.message.answersCard !== answers)) {
              throw Object.assign(new Error("sendId already belongs to another message"), { status: 409 });
            }
            if (accepted.kind === "match") {
              return { ok: true as const, threadId, message: { ...withoutTaker(accepted.message), steerRead: accepted.message.steerRead }, idle: idle() };
            }
          }
          if (deps.roomBoxReady && group.hosted && !await deps.roomBoxReady(group as HostedGroup)) throw Object.assign(new Error("unavailable"), { status: 503 });
          const human = !(req && deps.botCaller?.(req));
          const roomFiles = group.hosted ? await hostRoomFiles(group as HostedGroup, text, sendId, (!answers || worded) && human, attached) : undefined;
          const activeGroup = () => {
            const current = store.group(group.id);
            if (!current) throw Object.assign(new Error("no such group"), { status: 404 });
            if (current.threadId !== threadId) {
              throw Object.assign(new Error("the channel switched tasks before it could receive the message"), { status: 409 });
            }
            return current;
          };
          const choiceAsker = (current: GroupRecord) => {
            if (!cardId) return pick && offerer?.id;
            const rows = store.messagesFor(threadId);
            const asked = rows.find((message) => message.id === cardId);
            if (!asked || !isAskUserCard(asked)) throw Object.assign(new Error("no such question card"), { status: 404 });
            if (!worded && (answered === undefined || !asked.card!.options?.some(option => choiceLabel(option) === answered) || (text !== answered && text !== `${answerPrefix(asked)}${answered}`))) {
              throw Object.assign(new Error("choose an option from the question card"), { status: 400 });
            }
            const conflict = questionConflict(rows, asked);
            if (conflict) return conflict;
            if (remote) return { status: 409, body: { error: "question already settled", message: clientMessage(remote) } };
            const asker = asked.from?.botId;
            const bot = asker ? store.bot(asker) : undefined;
            if (!bot || bot.hidden || !current.memberIds.includes(bot.id)) {
              throw Object.assign(new Error("the member who asked this question is unavailable"), { status: 409 });
            }
            return bot.id;
          };
          // A second window may already have changed the default. Check the choice against the roster at dispatch.
          const shown = (room: GroupRecord) => {
            if (!human || room.dm || answers || body.responder === undefined) return;
            const responder = checkedGroupResponder(body.responder, room.memberIds);
            if (!responder) throw Object.assign(new Error("invalid default responder"), { status: 400 });
            return responder;
          };
          const current = activeGroup();
          const askerId = choiceAsker(current);
          if (typeof askerId === "object") return askerId;
          if (cardId && roomStops.get(current.id) !== stops) return { ok: true as const, cancelled: true as const, threadId };
          const canSteer = Boolean(current.busyBotId) && !(pick && !offerer);
          let taker: { botId: string; slot: string } | undefined;
          let missed: string | undefined;
          const ownerOrder = human ? deps.nextOwnerOrder?.() : undefined;
          const stopsBefore = new Map(memberStops);
          const unread = (botId: string, line: Message) => {
            const key = `${threadId}:${botId}`;
            if (roomStops.get(group.id) === stops && memberStops.get(key) === stopsBefore.get(key)) {
              deps.startUnreadLine?.(group.id, threadId, botId, line);
              return;
            }
            if (!store.patchRow(threadId, line.id, { stopped: true })) return;
            if (cardId && answered !== undefined && line.answersCard === cardId) {
              const card = store.row(threadId, cardId)?.card;
              if (card && card.answered === answered) store.patchRow(threadId, cardId, { card: { ...card, answered: undefined } });
            }
          };
          const steered = canSteer
            ? await steerRoomSend({ store, responder: shown(current), instanceForBot: deps.instanceForBot, userName: deps.userName, human, replies: deps.replies, limitedStarts: deps.limitedStarts, drain: deps.drainQueuedSends, taken: (botId, slot) => { taker = { botId, slot }; }, missed: (botId) => { missed = botId; }, unread }, current, text, replyTo, sendId, answers, roomFiles, actedAt, waited, sendSeq, sentAfterId, picked, askerId, pasted, mentionAt, retry)
            : null;
          // a Stop during the steer await hands the line back, as a 1:1 Send now
          if (!steered && roomStops.get(current.id) !== stops) return { ok: true as const, cancelled: true as const, threadId };
          if (steered && ownerOrder !== undefined && taker) {
            deps.onOwnerSteer?.(taker.botId, current, threadId, text, ownerOrder, steered.id, taker.slot);
          }
          let message: Message | null = steered && { ...withoutTaker(steered), steerRead: steered.steerRead };
          if (!message) {
            const ready = canSteer ? activeGroup() : current;
            // A typed answer uses the open asker as its fallback. A choice always goes to its own asker.
            const asker = (canSteer ? choiceAsker(ready) : askerId) ?? missed ?? (pick ? undefined : scanQuestion(store.messagesFor(threadId))?.from?.botId);
            if (typeof asker === "object") return asker;
            const responder = shown(ready);
            const marks: [boolean?, Message["pasted"]?, GroupDefaultResponder?, number[]?, string[]?] = mentionAt || retry ? [human, pasted, responder, mentionAt, retry] : responder ? [human, pasted, responder] : pasted ? [human, pasted] : human ? [] : [false];
            message = startGroupTurn(ready.id, text, replyTo, sendId, asker, answers, roomFiles, actedAt, waited, sendSeq, sentAfterId, picked, ...marks);
            if (human && ownerOrder !== undefined) {
              deps.onOwnerGroupSend?.(ready, threadId, text, ownerOrder, message);
            }
          }
          // Only a recorded reply settles the card. Older peers and bounded reads need the choice on the card itself.
          if (cardId && answered !== undefined && message.answersCard === cardId) {
            const card = store.row(threadId, cardId)?.card;
            if (card) store.patchRow(threadId, cardId, { card: { ...card, answered } });
          }
          const roomIdle = idle();
          if (sendId && roomIdle) broadcast({ kind: "group.send.idle", threadId, sendId });
          return { ok: true as const, threadId, message, idle: roomIdle };
        }),
      ).catch((error: Error & { status?: number; code?: string; file?: string }) => {
        // a teammate's upload names its refused file the same way; the generic 5xx body would hide a full room
        if (error.code !== "ROOM_FILE" && error.code !== "ROOM_TEXT") throw error;
        return { status: error.status ?? 500, body: { error: error.message, code: error.code, ...(error.file === undefined ? {} : { file: error.file }) } };
      });
      return "body" in receipt ? receipt : { status: 202, body: receipt };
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
      const key = deps.groupDispatchKey?.(group);
      if ((body.dispatchKey != null || body.sendId) && (body.dispatchKey ?? null) !== key) {
        // The new line can reach the room before its key reaches the sender.
        const line = typeof body.sendId === "string" && store.findLast(group.threadId, row => (row.roomEntryId ?? row.id) === key);
        if (!line || line.sendId !== body.sendId) return json(res, 200, { ok: true, stopped: false });
      }
      await routes.stopGroup(group);
      return json(res, 200, { ok: true });
    },
    stopGroup: async (group: GroupRecord) => {
      // Mark the whole room operation cancelled before awaiting the provider.
      // This covers setup-before-busy and responder handoffs, and makes every
      // queued responder observe cancellation before it can start.
      roomStops.set(group.id, (roomStops.get(group.id) ?? 0) + 1);
      const keep = group.hosted ? (id: string) => {
        const ask = askById(id);
        return Boolean(ask && !askedBy(ask));
      } : undefined;
      const failures: unknown[] = [];
      for (const stop of [
        () => cancelGroupTurnOperations(group.id, group.threadId, keep),
        () => taskResumes.forgetThread(group.threadId),
      ]) {
        try { stop(); } catch (error) { failures.push(error); }
      }
      const cancelled = cancelQueuedRoomParticipations(group.id, group.threadId, keep);
      if (group.hosted) {
        try { stopBotChain(group.hosted.roomId); } catch (error) { failures.push(error); }
      }
      if (group.hosted || cancelled) {
        // hides the strip even when no host bot was working
        broadcast({ kind: "group", group: publicGroupState(group) });
      }
      const stopping = group.hosted ? stopRoomAsks(group.hosted.roomId) : [];
      for (const run of deps.replies?.in(group.threadId) ?? []) if (run.short) run.finish("cancelled");
      const remaining = new Set(group.hosted ? roomAsks(group.hosted.roomId, ["running"]).map(ask => ask.botId) : []);
      if (group.hosted && deps.turnLine) {
        const slots = [
          ...(group.busyBotId ? [{ id: group.busyBotId, slot: group.threadId }] : []),
          ...(deps.replies?.active(group.threadId) ?? []).map((run) => ({ id: run.bot.id, slot: run.slot })),
        ];
        for (const { id, slot } of slots) {
          if (turnAskedBy(group.hosted.roomId, deps.turnLine(slot), id, (row) => store.row(group.threadId, row)) === false) remaining.add(id);
        }
      }
      const active = (deps.replies?.active(group.threadId) ?? []).filter(run => !remaining.has(run.bot.id));
      const busy = group.busyBotId && !remaining.has(group.busyBotId) && !active.some(run => run.bot.id === group.busyBotId) ? store.bot(group.busyBotId) : undefined;
      const ended = stopping.length ? () => Promise.all(stopping.map((askId) => finishEnd(askId))) : undefined;
      deps.replies?.wake();
      const failed = (error: unknown) => { failures.push(error); };
      const beside = Promise.all(active.map(run => stopMember(group.threadId, run.bot.id).catch(failed)));
      if (busy) await stopMember(group.threadId, busy.id, async () => { await beside; await ended?.(); }).catch(failed);
      else if (active.length) {
        await beside;
        await ended?.();
      } else void ended?.();
      if (!remaining.size) closeOpenApprovals(group.threadId);
      if (failures.length) throw failures[0];
    },
    stopMember,
    removeMember: edits.removeMember,
    patchCard: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray): Promise<void> => {
      const reply = await routes.closeCard(m[1], m[2]!, askUserCardPatchSchema.parse(await readBody(req)));
      return json(res, reply.status, reply.body);
    },
    closeCard: async (groupId: string, cardId: string, patch: z.infer<typeof askUserCardPatchSchema>): Promise<Settled> => {
      const group = store.group(groupId);
      if (!group) return { status: 404, body: { error: "no such group" } };
      const { threadId } = group;
      return cardAnswers.run(`${threadId}:${cardId}`, async () => {
        if (!store.loaded(threadId)) await coldLoad(store, threadId);
        if (store.group(group.id)?.threadId !== threadId) return { status: 409, body: { error: "the channel switched tasks before it could receive the message" } };
        const rows = store.messagesFor(threadId);
        const existing = rows.find(row => row.id === cardId);
        if (!existing?.card?.askUser) return { status: 404, body: { error: "no such card" } };
        if (patch.answered === undefined && patch.dismissed && (existing.card.dismissed || existing.card.answered === ANSWERED_IN_CHAT)) {
          return { status: 200, body: { message: clientMessage(existing) } };
        }
        const conflict = questionConflict(rows, existing);
        if (conflict) return conflict;
        // Legacy PATCH is a preflight only. A failed or switched POST must leave the choice open.
        if (patch.answered !== undefined) {
          const answered = choiceLabel(patch.answered);
          if (!isAskUserCard(existing) || !existing.card.options?.some(option => choiceLabel(option) === answered)) {
            return { status: 400, body: { error: "choose an option from the question card" } };
          }
          return { status: 200, body: { message: clientMessage(existing) } };
        }
        const patched = patch.dismissed && store.patchMessage(threadId, cardId, { card: { ...existing.card, dismissed: true } });
        return { status: 200, body: { message: clientMessage(patched || existing) } };
      });
    },
    /** A line typed on another of the person's PCs, in its turn among the answers to the same question. */
    answerLine: <T>(group: GroupRecord, text: string, cardId: string | undefined, work: (settled?: Message) => Promise<T>): Promise<T> => {
      const stops = roomStops.get(group.id);
      return answering(group.threadId, cardId, undefined, cardId === undefined ? text : undefined, (settled) => {
        if (roomStops.get(group.id) !== stops) throw Object.assign(new Error("the room changed"), { status: 409 });
        return work(settled);
      });
    },
    answerCard: cardAnswers.answer,
    /** An answer to this question is on its way to its bot. */
    answering: cardAnswers.answering,
    /** The same answer and ✕ from another of the person's PCs. */
    settleQuestion: async (group: GroupRecord, cardId: string, reply: QuestionReply): Promise<Settled> => {
      if ("dismissed" in reply) return routes.closeCard(group.id, cardId, reply);
      const { threadId } = group;
      if (!store.loaded(threadId)) await coldLoad(store, threadId);
      const rows = store.messagesFor(threadId);
      const card = rows.find((row) => row.id === cardId);
      return routes.say(group.id, { threadId, cardId, answered: reply.choice, text: card ? answerText(rows, card, reply.choice) : reply.choice });
    },
  };
  return routes;
}
