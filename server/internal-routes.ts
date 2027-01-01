import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { z } from "zod";

import { readOnlyRefusal } from "../shared/bot-sharing.ts";
import { CREDENTIAL_TARGETS, builtInLookalike, credentialIsConfigured, customCredentialId, customCredentialTarget, isCredentialTargetId, isOpenCredentialRequest, parseCustomService, type CredentialId, type CredentialTargetId } from "../shared/credential-request.ts";
import { EXTENDED_REACTIONS } from "../shared/reactions.ts";
import { roomWords } from "../shared/room-routing.ts";
import type { AskReply } from "./ask-bot.ts";
import type { watchAskHold } from "./ask-hold.ts";
import { askUserRequestSchema, postAskUser } from "./ask-user.ts";
import { importLocalImage, saveImage, type SavedAttachment } from "./attachments.ts";
import type { BoardCalls } from "./board-calls.ts";
import type { BotCalls } from "./bot-call.ts";
import { checkPicture } from "./bot-hooks.ts";
import { parseBotProfilePatch } from "./bot-profile.ts";
import { peerMessagePrompt } from "./chief-of-staff.ts";
import { coldLoad, coldLoading } from "./cold-thread.ts";
import type { CommsSource } from "./webhook-sessions.ts";
import { callerSnapshot, type CallerSnapshot } from "./comms-root.ts";
import { getOrCreateChannel, mirrorExchange, type CommsBus } from "./comms-visibility.ts";
import * as composio from "./composio.ts";
import { noteOlderRows } from "./cold-thread.ts";
import type { ComputerControl } from "./computer-control.ts";
import { newId, type ModelSelection } from "./contracts.ts";
import { DATA_DIR, type AppConfig } from "./config.ts";
import { appendDecision } from "./decision-log.ts";
import { orphans } from "./delegation-ledger.ts";
import { acceptPeerTask, answeringAskFrom, drainWaitingOn, findDelegationReceipt, finishDelegatedTurn, pollDelegation, resolveBotId, resolveDelegationId, waitForAnswer, type DelegatedTurn, type QueueResult, type drainDelegations } from "./delegations.ts";
import { queuePeer } from "./peer-inbox.ts";
import { handMail, recentDelegations, toolMailResult } from "./mail.ts";
import { teamAndJobs } from "./tool-access.ts";
import { turnRegistry } from "./turn-registry.ts";
import { generateImageFile, generateImageRequestSchema } from "./generate-image.ts";
import { googleAccountRoute, type GoogleAccount } from "./google-account.ts";
import { json, readBody } from "./http-helpers.ts";
import type { KeepGoing } from "./keep-going.ts";
import { callApi, callApiRequestSchema, recordKeyUse } from "./key-broker.ts";
import { buildNotification, type Notification } from "./notify.ts";
import { requestPeerApproval, type ApprovalBus } from "./peer-approval.ts";
import { typedByHost, undelivered } from "./replies.ts";
import type { RoomFile } from "./rooms/db.ts";
import type { ForumPeerScope } from "./rooms/guards.ts";
import type { RoutineRequestService } from "./routine-requests.ts";
import type { RoutineManager, RoutineRun } from "./routines.ts";
import { cancelWake, setWake } from "./self-wake.ts";
import { agentRoster, sectionKey, type BotRecord, type GroupDefaultResponder, type GroupRecord, type OpenCard, type Store } from "./store.ts";
import { isRecoveryFlushReason } from "./task-recovery-flush.ts";
import { mergeTaskAsks, type TaskAsk } from "./task-asks.ts";
import { foldCompletedNextAction } from "./task-state-fold.ts";
import { recordedArtifactsPatch } from "./tool-activity.ts";
import { saveGroupPlan, type EndedStep } from "./group-steps.ts";
import { steadyNow } from "../shared/steady-time.ts";
import { assignTaskNextAction, groundTaskArtifacts, taskStateNotice, taskStateUpdateError, taskStateUpdateSchema, type TaskResumePacket } from "./task-state.ts";
import { workspaceDir } from "./workspace.ts";

type InternalRouteDeps = {
  cfg: AppConfig;
  utilityParentPort: object | undefined;
  googleAccount: GoogleAccount;
  MAX_COMMS_DEPTH: number;
  computerControl: ComputerControl;
  askBotAndWait: (targetBotId: string, message: string, depth: number, fromBotId?: string, peer?: { sender: BotRecord; channel?: GroupRecord; sourceThreadId: string; transcriptText?: string; taskId?: string; commsRoot?: string | null; reader?: boolean; ownerChats?: boolean; forumScope?: ForumPeerScope; webhook?: boolean }) => Promise<AskReply>;
  runDelegatedTurn?: Parameters<typeof drainDelegations>[3];
  /** Whether the turn running there may search the owner's chats. A job it hands another bot can do the same. */
  ownerSearch?: (botId: string, threadId: string) => boolean;
  visibleBots?: (source: CommsSource) => BotRecord[];
  /** Whether this is one of the bot's own chats with its owner: no routine's, no joined group's. */
  ownersChat?: (bot: BotRecord, threadId: string) => boolean;
  /** Whether people outside the team read what the turn running there says. */
  readByGuests?: (botId: string, threadId: string) => boolean;
  /** Forum privacy scope of the caller's turn (carried across immediate and queued peer requests). */
  forumScope?: (botId: string, threadId: string) => ForumPeerScope;
  resolveCommsCaller?: (header: string | string[] | undefined) => CommsSource | undefined;
  checkedMemberIds: (value: unknown) => { ok: true; memberIds: string[] } | { ok: false; error: string };
  checkedGroupResponder: (value: unknown, memberIds: string[]) => GroupDefaultResponder | null;
  createdBotSelection: (chief: ModelSelection, model: unknown, effort: unknown) => { ok: true; selection: ModelSelection } | { ok: false; status: number; error: string };
  store: Store;
  keepGoing: KeepGoing;
  wireBot: (bot: BotRecord) => Record<string, unknown>;
  broadcast: (payload: Record<string, unknown>) => void;
  taskPacketForWrite: (threadId: string) => TaskResumePacket | null;
  persistTaskPacket: (packet: TaskResumePacket, opts?: { staged?: boolean }, seen?: readonly TaskAsk[]) => TaskResumePacket | null;
  readOnlyTurn: (botId: string, threadId: string) => boolean;
  guestTurn?: (botId: string, threadId: string) => boolean;
  /** The user line a running room turn was dispatched to answer. */
  planTurn?: (threadId: string, botId: string) => { lineId?: string; askId?: string; guest?: { id: string; send: () => void } } | undefined;
  /** Which bots started in this chat since the caller's turn did, told once. */
  startedSince?: (threadId: string, botId: string) => string;
  /** the plan steps a save ended, with the files that save names */
  stepsDone?: (botId: string, threadId: string, steps: EndedStep[], at: number, files: string[]) => void;
  pictureShown?: (botId: string, threadId: string, name: string) => void;
  answeredLine: (threadId: string, botId: string) => string | undefined;
  /** An answer to that group question is on its way to its bot. */
  answering?: (threadId: string, cardId: string) => boolean;
  joinedAsk?: (threadId: string) => string | undefined;
  otherChatCards?: (botId: string, threadId: string) => OpenCard[] | undefined;
  directThrough?: (bot: BotRecord, threadId: string) => string | null;
  otherWriter?: (threadId: string, messageId: string) => string | null;
  /** The last text the bot's current turn in that thread wrote. */
  turnText?: (botId: string, threadId: string) => string | undefined;
  makeLineId?: (threadId: string) => string | undefined;
  notify: (notification: Notification | null, turnMs?: number, routineRun?: RoutineRun | null) => void;
  botCalls?: Pick<BotCalls, "blockers">;
  boardCalls?: Pick<BoardCalls, "hold" | "cleared" | "ask" | "ownStuck">;
  routines: RoutineManager;
  delegationWatch: Map<string, DelegatedTurn & { endTakeover?: () => void }>;
  askHold: ReturnType<typeof watchAskHold>;
  routineSourceThread: (run: RoutineRun) => string | null;
  routineRequests: RoutineRequestService;
  routineTimeZone: () => string;
  agentRoutine: (routine: ReturnType<RoutineManager["listRoutines"]>[number], latestRun?: RoutineRun) => Record<string, unknown>;
  commsBus: CommsBus;
  approvalBus: ApprovalBus;
  CONNECTOR_SLUG: RegExp;
  connectorThread: (botId: string, threadId: string) => ReturnType<Store["conversationForBot"]>;
  botOutputRoots: (bot: BotRecord, threadId: string, groupId?: string) => string[];
  routineProposalPersistence: (botId: string, threadId: string) => { ok: false; status: number; error: string } | { ok: true };
  maybeResumeConnectors: (botId: string, threadId: string, resumeKey: string) => boolean;
  captureRoomPicture?: (bot: BotRecord, threadId: string) => RoomPicture | null;
  planHint?: { room: (threadId: string) => boolean; workerReady: () => boolean; livePanes: (botId: string) => Promise<number | null> };
  onPauseAutomaticWakes?: (botId: string, threadId: string, group: GroupRecord | null) => void;
};

type RoomPicture = (path: string, name: string, caption: string) => Promise<
  { roomEntryId: string; roomFiles: RoomFile[]; replyToId?: string; url: string } | { messageId: string; url: string }
>;

/** A bot's token names its one conversation; only the boot token may speak for another. */
const tokenMismatch = (claimed: { botId: string; threadId: string } | undefined, botId: string, threadId: string) =>
  Boolean(claimed && (claimed.botId !== botId || claimed.threadId !== threadId));

export const PLAN_HINT = "This plan is big: write a card and hand it to a helper (terminal_playbook) before the first edit.";

/** Off for people: `typed` can't see a page or file the bot read in the same turn, so a routine waits for Confirm. Tests turn it on. */
const ROUTINES_AT_ONCE = process.env.WINK_ROUTINES_AT_ONCE === "1";
const OWNER_ASKS_BOTS = "Only the owner can ask you to message other bots.";
const GUESTS_READ_THIS = "people outside the team read this answer, and another bot would answer from its private chat, so do this one yourself";
const roomRefusal = (e: unknown) => ({ status: (e as { status?: number }).status ?? 500, error: `the room refused it: ${(e as Error).message}` });

async function publishRoomPicture(picture: RoomPicture, path: string, name: string, caption: string) {
  try {
    return await picture(path, name, caption);
  } finally {
    try { unlinkSync(path); } catch {}
  }
}

export function createInternalRoutes(deps: InternalRouteDeps) {
  const caller = (req: IncomingMessage | undefined, botId: string, threadId: string): CommsSource | undefined => deps.resolveCommsCaller
    ? deps.resolveCommsCaller(req?.headers?.authorization) : { botId, threadId };
  // work left from a webhook goes on in the chat while the owner's own turn runs there
  const callersTurn = (source: CommsSource | undefined, threadId: string, botId: string) => source?.webhook || source?.backgroundKey ? undefined : turnRegistry.current(threadId, botId);
  // a turn someone else had a part in reaches the owner's other bots only on the owner's own request
  const unaskedGroupTurn = (threadId: string, snapshot: CallerSnapshot | null | undefined) => Boolean(snapshot && !snapshot.rootId && deps.store.groupByThread(threadId));
  const {
    cfg,
    utilityParentPort,
    googleAccount,
    MAX_COMMS_DEPTH,
    computerControl,
    askBotAndWait,
    checkedMemberIds,
    checkedGroupResponder,
    createdBotSelection,
    store,
    keepGoing,
    wireBot,
    broadcast,
    taskPacketForWrite,
    persistTaskPacket,
    notify,
    routines,
    delegationWatch,
    askHold,
    routineSourceThread,
    routineRequests,
    routineTimeZone,
    agentRoutine,
    commsBus,
    approvalBus,
    CONNECTOR_SLUG,
    connectorThread,
    botOutputRoots,
    routineProposalPersistence,
    maybeResumeConnectors,
  } = deps;
  const drainPeers = () => {
    if (deps.runDelegatedTurn) drainWaitingOn(commsBus, approvalBus, deps.runDelegatedTurn);
  };
  const privatePeer = (botId: string, threadId: string) => !deps.guestTurn?.(botId, threadId) && !deps.readByGuests?.(botId, threadId) && !deps.readOnlyTurn(botId, threadId);
  const depthLimitError = () =>
    `message chains are limited to ${MAX_COMMS_DEPTH === 1 ? "one hop" : `${MAX_COMMS_DEPTH} hops`}`;
  const connectedApps = (owner: NonNullable<ReturnType<typeof connectorThread>>) => composio.configured(cfg) && owner.bot.composio !== false;
  // A turn going on after its card is no webhook turn any more; the card says that one raised it.
  const webhookCard = (req: IncomingMessage, botId: string, threadId: string) =>
    (deps.resolveCommsCaller?.(req.headers?.authorization)?.webhook || turnRegistry.current(threadId, botId)?.unshared) && { webhook: true as const };
  const guestCard = (req: IncomingMessage) => {
    const role = deps.resolveCommsCaller?.(req.headers?.authorization)?.scope?.role;
    return role && !teamAndJobs.includes(role) && { guestJob: true as const };
  };
  const hinted = new Map<string, string>();
  const planHint = async (botId: string, threadId: string, plan: ReadonlyArray<{ status: string }>) => {
    const turn = turnRegistry.current(threadId, botId);
    if (!deps.planHint || !turn?.helperHint || turn.botId !== botId || hinted.get(threadId) === turn.turnId) return "";
    if (plan.filter((step) => step.status === "pending" || step.status === "active").length < 3) return "";
    if (deps.planHint.room(threadId) || !deps.planHint.workerReady()) return "";
    hinted.set(threadId, turn.turnId);
    return (await deps.planHint.livePanes(botId).catch(() => null)) === 0 ? PLAN_HINT : "";
  };
  const routineRequestSourceSchema = {
    fromBotId: z.string().min(1).max(128),
    fromThreadId: z.string().min(1).max(128),
  };
  const routineRequestEnvelopeSchema = z.discriminatedUnion("action", [
    z.object({ ...routineRequestSourceSchema, action: z.literal("create"), routine: z.unknown() }).strict(),
    z.object({
      ...routineRequestSourceSchema,
      action: z.literal("update"),
      routineId: z.unknown(),
      changes: z.unknown(),
    }).strict(),
    ...(["pause", "resume", "run_now", "delete"] as const).map((action) =>
      z.object({ ...routineRequestSourceSchema, action: z.literal(action), routineId: z.unknown() }).strict()
    ),
  ]);
  return {
    googleAccountChange: async (req: IncomingMessage, res: ServerResponse, method: "PUT" | "DELETE") => {
      const result = await googleAccountRoute(method, Boolean(utilityParentPort), () => readBody(req), googleAccount);
      return json(res, result.status, result.body);
    },
    taskState: async (req: IncomingMessage, res: ServerResponse) => {
      const raw = await readBody(req);
      const clipped: string[] = [];
      const parsed = taskStateUpdateSchema(clipped).safeParse(raw);
      if (!parsed.success) return json(res, 400, { error: taskStateUpdateError(parsed.error, raw) });
      const body = parsed.data;
      const bot = store.bot(body.fromBotId);
      if (!bot) return json(res, 403, { error: "unknown sender" });
      const conversation = store.conversationForBot(bot.id, body.fromThreadId);
      if (!conversation) return json(res, 403, { error: "source conversation does not belong to sender" });
      if (deps.readOnlyTurn(bot.id, body.fromThreadId)) {
        return json(res, 403, { error: readOnlyRefusal("update_task_state") });
      }
      const task = store.taskByThread(bot.id, body.fromThreadId);
      const groupTask = conversation.group
        ? store.groupTaskByThread(conversation.group.id, body.fromThreadId)
        : undefined;
      const current = taskPacketForWrite(body.fromThreadId);
      if (!current) return json(res, 409, { error: "task record is not ready" });
      const taskCwd = task?.cwd ?? groupTask?.pinnedCwd;
      // Auto already reads and writes any file here, so its record can name one.
      const anywhere = bot.autoApprove === true;
      if (body.artifacts?.length && !taskCwd && !anywhere) {
        return json(res, 400, { error: "this task has no working folder for artifacts" });
      }
      const folder = taskCwd ?? "";
      const { kept: artifacts, dropped } = groundTaskArtifacts(body.artifacts ?? [], folder, anywhere);

      const next = structuredClone(current);
      // Dropping the anchor is how the bot claims a field: a later instruction
      // re-seeds only what still matches its anchor, and matching text alone
      // must not hand a bot-curated goal or plan back to the harness. Each
      // write claims its own field only, or a plan-only call (the form the
      // tool asks for when the goal is unchanged) would freeze the goal.
      if (body.goal !== undefined) {
        next.goal = body.goal;
        delete next.instructionGoal;
      }
      if (body.plan !== undefined) {
        next.plan = body.plan;
        delete next.instructionStep;
      }
      if (body.completed_note !== undefined && next.completed.at(-1)?.note !== body.completed_note) {
        next.completed.push({ note: body.completed_note, at: Date.now() });
      }
      if (body.next_action !== undefined) assignTaskNextAction(next, body.next_action);
      foldCompletedNextAction(next);
      const board = body.blockers !== undefined && deps.boardCalls
        ? deps.boardCalls.hold(bot.id, body.fromThreadId, current.blockers, body.blockers)
        : null;
      if (body.blockers !== undefined) {
        next.blockers = [
          ...next.blockers.filter((blocker) => blocker.kind === "approval"),
          ...(board?.blockers ?? body.blockers),
        ];
      }
      for (const artifact of artifacts) {
        if (!next.artifacts.some((existing) => existing.ref === artifact.ref)) next.artifacts.push(artifact);
      }
      const asks = body.asks ? mergeTaskAsks(next, body.asks, Date.now()) : null;
      if (asks && "error" in asks) return json(res, 400, { error: asks.error });
      if (asks) Object.assign(next, { asks: asks.asks, lastAskId: asks.lastAskId });
      next.updatedAt = conversation.group ? steadyNow() : Date.now();
      next.updatedBy = "bot";
      if (!isRecoveryFlushReason(current.flushReason)) next.flushReason = "progress";
      next.turnsAtWrite = task?.usage?.turns ?? next.turnsAtWrite;
      const saved = persistTaskPacket(next, {}, asks?.trimmed);
      if (saved && (body.goal !== undefined || body.plan !== undefined)) {
        try {
          const turn = deps.planTurn?.(body.fromThreadId, bot.id);
          const group = conversation.group;
          if ((group && !group.dm) || turn?.guest) {
            const ended = saveGroupPlan(body.fromThreadId, turn?.guest?.id ?? bot.id, saved.updatedAt, body, turn?.lineId, group, store, turn?.askId);
            if (ended) {
              turn?.guest?.send();
              deps.stepsDone?.(bot.id, body.fromThreadId, ended, saved.updatedAt, artifacts.map((artifact) => artifact.ref));
            }
          }
        } catch (error) {
          console.warn("group plan could not be saved", error);
        }
      }
      if (artifacts.length) await coldLoading(body.fromThreadId);
      // the record stays on this PC; a 1:1 row syncs to the owner's other PCs, a room row would reach guests
      const row = saved && artifacts.length && !conversation.group ? recordedArtifactsPatch(store.messagesFor(body.fromThreadId), artifacts) : null;
      if (row) store.patchMessage(body.fromThreadId, row.id, { recorded: row.recorded });
      if (saved && body.blockers !== undefined) {
        deps.botCalls?.blockers(bot, body.fromThreadId, current.blockers, saved.blockers);
        try {
          deps.boardCalls?.cleared(body.fromThreadId, current.blockers, saved.blockers, body.completed_note);
        } catch (cause) {
          console.warn(`board: ${cause}`);
        }
      }
      if (saved && body.pause_automatic_wakes) {
        store.patchBot(bot.id, { paneWakePaused: true });
        keepGoing.pause(bot.id, "bot-paused");
        deps.onPauseAutomaticWakes?.(bot.id, body.fromThreadId, conversation.group ?? null);
      }
      const hint = saved && body.plan ? await planHint(bot.id, body.fromThreadId, body.plan) : "";
      return saved
        ? json(res, 200, { ok: true, updatedAt: saved.updatedAt, nextAction: saved.nextAction, automaticWakesPaused: bot.paneWakePaused === true, notice: [taskStateNotice(clipped, dropped, folder, anywhere), asks?.note, board?.notice, deps.boardCalls?.ownStuck(bot.id, body.fromThreadId), hint, body.plan && deps.startedSince?.(body.fromThreadId, bot.id)].filter(Boolean).join(" ") })
        : json(res, 409, { error: "task record could not be saved" });
    },
    agents: async (res: ServerResponse, url: URL, source?: CommsSource) => {
      const self = url.searchParams.get("self");
      const sender = self ? store.bot(self) : null;
      if (!sender) return json(res, 403, { error: "unknown sender" });
      // title/description included so a "chief of staff"-style bot can
      // judge the team (who does what, who has no job description yet)
      const bots = agentRoster(source && deps.visibleBots ? deps.visibleBots(source) : store.bots, sender)
        .map((b) => ({
          id: b.id,
          name: b.name,
          section: sectionKey(b.section) || undefined,
          model: b.modelSelection.model,
          busy: Boolean(b.busy || commsBus.senderBusy?.(b.id, b.threadId)),
          title: b.title || undefined,
          description: b.description || undefined,
        }));
      return json(res, 200, { bots });
    },
    listRoutines: async (res: ServerResponse, url: URL, req?: IncomingMessage) => {
      const fromBotId = String(url.searchParams.get("fromBotId") ?? "");
      const from = store.bot(fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const fromThreadId = String(url.searchParams.get("fromThreadId") ?? from.threadId);
      if (!connectorThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      const source = req ? deps.resolveCommsCaller?.(req.headers?.authorization) : undefined;
      if (source?.scope?.privateHelper) return json(res, 403, { error: "this turn helps another chat, so your private routines stay closed here" });
      if (deps.readByGuests?.(from.id, fromThreadId)) return json(res, 403, { error: "people outside the team read this answer, so your routines stay closed here" });
      const latestRuns = new Map<string, RoutineRun>();
      // listRuns is newest-first. Keep the first receipt per definition so
      // the agent can answer "did it run?" from scheduler truth rather
      // than guessing from conversation history.
      for (const run of routines!.listRuns()) {
        if (run.botId === from.id && !latestRuns.has(run.routineId)) latestRuns.set(run.routineId, run);
      }
      return json(res, 200, {
        now: new Date().toISOString(),
        timeZone: routineTimeZone(),
        routines: routines!.listRoutines()
          .filter((routine) => routine.botId === from.id)
          .slice(0, 100)
          .map((routine) => agentRoutine(routine, latestRuns.get(routine.id))),
      });
    },
    proposeRoutine: async (req: IncomingMessage, res: ServerResponse) => {
      const source = deps.resolveCommsCaller?.(req.headers?.authorization);
      const parsed = routineRequestEnvelopeSchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "invalid routine proposal" });
      const body = parsed.data;
      const fromBotId = body.fromBotId;
      const from = store.bot(fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const fromThreadId = body.fromThreadId;
      const owner = connectorThread(from.id, fromThreadId);
      if (!owner) return json(res, 403, { error: "source conversation does not belong to sender" });
      if (source?.webhook && tokenMismatch(source, from.id, fromThreadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
      const persistence = routineProposalPersistence(from.id, fromThreadId);
      if (!persistence.ok) {
        return json(res, persistence.status, { error: persistence.error });
      }
      const proposedInput = body.action === "create"
        ? { action: body.action, routine: body.routine }
        : body.action === "update"
          ? { action: body.action, routineId: body.routineId, changes: body.changes }
          : { action: body.action, routineId: body.routineId };
      const live = callersTurn(source, fromThreadId, from.id);
      const proposed = await routineRequests.propose({
        botId: from.id,
        threadId: fromThreadId,
        webhook: source?.webhook,
        atOnce: ROUTINES_AT_ONCE && live?.typed && live.asOwner,
        asks: live?.routineAsks,
        proposal: proposedInput,
        from: owner.group ? { botId: from.id, name: from.name, color: from.color } : undefined,
      });
      const proposedCard = store.row(fromThreadId, proposed.messageId)?.card;
      appendDecision(DATA_DIR, {
        threadId: fromThreadId,
        requestId: proposed.requestId,
        botId: from.id,
        botName: from.name,
        tool: proposedCard?.tool,
        // Audit what the human was actually shown, not the shorter tool
        // response returned to the model.
        summary: proposedCard?.subtitle ?? proposed.summary,
        decision: proposed.applied ? "auto-approved" : "card-shown",
        source: "routine",
      });
      return json(res, 201, proposed);
    },
    askBot: async (req: IncomingMessage, res: ServerResponse) => {
      const scoped = deps.resolveCommsCaller ? caller(req, "", "") : undefined;
      const captured = scoped ? callerSnapshot(scoped.botId, scoped.backgroundKey ?? scoped.threadId) : null;
      const body = await readBody(req);
      const source = deps.resolveCommsCaller ? scoped : caller(req, String(body.fromBotId ?? ""), String(body.fromThreadId ?? ""));
      if (!source) return json(res, 403, { error: "unknown sender" });
      const snapshot = deps.resolveCommsCaller ? captured : callerSnapshot(source.botId, source.threadId);
      const fromBotId = source.botId;
      const requestedId = String(body.toBotId ?? "");
      const message = String(body.message ?? "").trim();
      const reader = body.reader === true;
      const depth = snapshot?.depth ?? 0;
      if (source.readOnly || deps.readOnlyTurn(fromBotId, source.threadId)) return json(res, 403, { error: readOnlyRefusal("ask_bot") });
      if (deps.readByGuests?.(fromBotId, source.threadId)) return json(res, 403, { error: GUESTS_READ_THIS });
      if (unaskedGroupTurn(source.threadId, snapshot)) return json(res, 403, { error: OWNER_ASKS_BOTS });
      if (!requestedId || !message) return json(res, 400, { error: "toBotId and message required" });
      if (requestedId === fromBotId) return json(res, 400, { error: "a bot cannot message itself" });
      if (depth >= MAX_COMMS_DEPTH) return json(res, 200, { error: depthLimitError() });
      // An unknown sender used to fall through: no mirroring AND no
      // approval, while still running the peer turn. That made an
      // unresolvable id the cheapest way past the gate, so it is now a
      // hard refusal - every peer turn has an accountable sender.
      const from = store.bot(fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const found = resolveBotId(requestedId, deps.visibleBots?.(source) ?? store.bots, from);
      if ("error" in found) return json(res, found.status, { error: found.error });
      const target = found.bot;
      const toBotId = target.id;
      const fromThreadId = source.threadId || from.threadId;
      if (!connectorThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source thread does not belong to sender" });
      }
      const active = snapshot && turnRegistry.get(snapshot.turnId);
      if (!snapshot || !active) return json(res, 200, { error: "This turn has ended, so it can't message teammates." });
      if (active.limited) return json(res, 403, { error: "ask_bot is unavailable in peer turns." });
      // Capture the sender's access and Forum privacy scope before a possible approval or queue outlives this turn.
      const ownerChats = !reader && deps.ownerSearch?.(from.id, fromThreadId) ? true : undefined;
      const webhook = source.webhook === true;
      const forumScope: ForumPeerScope = deps.forumScope
        ? deps.forumScope(from.id, fromThreadId)
        : store.groupByThread(fromThreadId)
          ? "room"
          : (depth > 0 || active.owner === "peer") ? "closed" : "private";
      const instruction = active.turnLineId;
      const room = instruction && !reader ? store.groupByThread(fromThreadId) : undefined;
      let turnLineId: string | undefined;
      if (instruction && room && !room.dm && !room.hosted && room.memberIds.includes(toBotId)) {
        const line = store.row(fromThreadId, instruction);
        const members = room.memberIds.flatMap(id => store.bot(id) ?? []);
        const words = line && typedByHost(line) && line.text && roomWords(line.text, members);
        if (words && words === roomWords(message, members)) turnLineId = instruction;
      }
      const answer = turnLineId && store.groupAnswer(fromThreadId, turnLineId, toBotId);
      if (answer) return json(res, 200, { botName: target.name, text: answer.text, replied: true, shown: true });
      if (answeringAskFrom(toBotId, snapshot)) {
        return json(res, 200, { error: "They’re waiting for your reply here. 이 대화에서 답변을 기다리고 있어요." });
      }
      const taskId = newId();
      let currentFrom = from;
      let currentTarget = target;
      const queueAsk = (approved = false) => {
        // A queued ask runs later as a normal turn, so web_read's reader is never queued.
        if (reader) return json(res, 200, { busy: true });
        const queued = queuePeer(commsBus, currentFrom, { toBotId, message, depth, root: snapshot.rootId ?? undefined, ownerChats, forumScope }, MAX_COMMS_DEPTH, fromThreadId, { kind: "ask", ready: true, approved, turnId: snapshot.turnId, turnLineId, id: taskId, webhook }, privatePeer, drainPeers);
        if (!queued.id) return json(res, 200, { error: "no such bot" });
        drainPeers();
        return json(res, 200, { botName: currentTarget.name, taskId: queued.id, shown: false, text: `Queued for @${currentTarget.name}. Task id: ${queued.id}. Collect the reply with wait_delegation; do not ask again.` });
      };
      if (target.busy || commsBus.senderBusy?.(target.id, target.threadId)) return queueAsk();

      // the exchange is mirrored into a bot⇄bot channel: it shows up in
      // the sidebar like any room, keeps the pair's full history, and the
      // user can open it and chip in. Both 1:1 threads get a clickable
      // chip that opens the channel, so bot-to-bot turns are never
      // invisible (they cost the user tokens).
      //
      // per-bot approval gate: a chief-of-staff bot without this on is
      // free to coordinate; one with it on must wait for a human card
      // (15-min timeout → deny) before its peer turn starts. The channel
      // and the chips are created only AFTER the verdict, so a denied
      // contact leaves no trace of an exchange that never happened.
      if (from.approvePeerComms) {
        const verdict = await requestPeerApproval(
          approvalBus,
          from,
          target,
          message,
          "ask_bot",
          fromThreadId,
          snapshot.rootId ?? undefined,
        );
        if (verdict !== "allow") return json(res, 200, { error: "denied by user" });
        if (!turnRegistry.get(snapshot.turnId)) return json(res, 200, { error: "This turn has ended, so it can't message teammates." });
        // The card may have been open for minutes. Re-read both records so
        // deleted bots cannot recreate transcripts through stale objects.
        const freshFrom = store.bot(fromBotId);
        const freshTarget = store.bot(toBotId);
        if (!freshFrom || !freshTarget) return json(res, 404, { error: "no such bot" });
        if (!connectorThread(freshFrom.id, fromThreadId)) return json(res, 404, { error: "source task no longer exists" });
        currentFrom = freshFrom;
        currentTarget = freshTarget;
        if (freshTarget.busy || commsBus.senderBusy?.(freshTarget.id, freshTarget.threadId)) return queueAsk(true);
      }
      const channel = getOrCreateChannel(store, currentFrom, currentTarget);
      const sourceChipId = mirrorExchange(commsBus, currentFrom, currentTarget, message, channel, fromThreadId);
      const prefixed = peerMessagePrompt(currentFrom, message, "ask");
      acceptPeerTask(currentFrom, currentTarget, fromThreadId, "ask", "dispatching", taskId, snapshot.rootId ?? undefined, { turnId: snapshot.turnId, turnLineId, webhook });
      const reply = await waitForAnswer(taskId, askBotAndWait(toBotId, prefixed, depth, fromBotId, {
        sender: currentFrom,
        channel,
        sourceThreadId: fromThreadId,
        transcriptText: message,
        taskId,
        commsRoot: snapshot.rootId,
        ownerChats,
        forumScope,
        webhook,
        ...(reader ? { reader: true } : {}),
      }));
      // the peer's real reply reaches the channel and this thread when its turn ends
      if (reply.taskId) {
        const chip = sourceChipId ? store.row(fromThreadId, sourceChipId) : undefined;
        if (chip?.comm) store.patchMessage(fromThreadId, chip.id, { comm: { ...chip.comm, taskId: reply.taskId } });
        return json(res, 200, { botName: currentTarget.name, text: reply.text, taskId: reply.taskId, shown: false });
      }
      const shown = finishDelegatedTurn(commsBus, { toBotId, taskId, sourceThreadId: fromThreadId, sourceBotId: currentFrom.id, channelId: channel.id, ask: true, inline: true, engine: reply.engine }, reply.replied, reply.text, reply.text);
      if (reply.replied && turnRegistry.current(snapshot.threadId, currentFrom.id)?.turnId === snapshot.turnId) {
        handMail(store, fromThreadId, taskId, snapshot.turnId, randomUUID());
      }
      return json(res, 200, { botName: currentTarget.name, text: reply.text, replied: reply.replied, shown });
    },
    react: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const fromBotId = String(body.fromBotId ?? "");
      const fromThreadId = String(body.fromThreadId ?? "");
      const emoji = String(body.emoji ?? "").trim();
      const from = store.bot(fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      if (!connectorThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source thread does not belong to sender" });
      }
      const answered = deps.answeredLine(fromThreadId, fromBotId);
      const line = (id?: string) => store.findLastOnPath(fromThreadId, (m) => m.role === "user" && m.kind === "text" && (id ? m.id === id : !undelivered(m)));
      const target = (answered && line(answered)) || line();
      if (!target) return json(res, 200, { error: "no user message to react to yet" });
      if (!(EXTENDED_REACTIONS as readonly string[]).includes(emoji) && !target.reactions?.some((reaction) => reaction.emoji === emoji && reaction.by === fromBotId)) {
        return json(res, 400, { error: "unsupported emoji" });
      }
      const patched = store.toggleReaction(fromThreadId, target.id, emoji, fromBotId);
      if (!patched) return json(res, 404, { error: "message not found" });
      return json(res, 200, { ok: true });
    },
    wake: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const source = caller(req, String(body.fromBotId ?? ""), String(body.fromThreadId ?? ""));
      const from = source ? store.bot(source.botId) : undefined;
      if (!source || !from) return json(res, 403, { error: "unknown sender" });
      const fromThreadId = source.threadId;
      if (!connectorThread(from.id, fromThreadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
      if (source.readOnly || deps.readOnlyTurn(from.id, fromThreadId)) return json(res, 403, { error: readOnlyRefusal("wake_me") });
      if (typeof body.cancel === "string") {
        return cancelWake(routines, from.id, body.cancel)
          ? json(res, 200, { ok: true })
          : json(res, 404, { error: `No pending wake ${body.cancel}. list_routines shows your wakes.` });
      }
      const turn = callersTurn(source, fromThreadId, from.id);
      const requestId = typeof body.requestId === "string" ? JSON.stringify([turn?.turnLineId ?? turn?.rootId ?? source.backgroundKey, body.requestId]) : undefined;
      const result = setWake(routines, { botId: from.id, threadId: fromThreadId, at: body.at, note: body.note, requestId, webhook: source.webhook, guest: deps.guestTurn?.(from.id, fromThreadId), forGuests: deps.readByGuests?.(from.id, fromThreadId), answersGuest: source.scope?.answersGuest, asOwner: turn?.asOwner });
      return result.ok ? json(res, 200, result) : json(res, 400, { error: result.error });
    },
    setKeepGoing: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const from = store.bot(String(body.fromBotId ?? ""));
      if (!from) return json(res, 403, { error: "unknown sender" });
      if (typeof body.on !== "boolean") return json(res, 400, { error: "on must be true or false" });
      const fromThreadId = String(body.fromThreadId ?? "");
      const source = caller(req, from.id, fromThreadId);
      const turn = callersTurn(source, fromThreadId, from.id);
      const local = source && !deps.resolveCommsCaller && !turn;
      const owner = (local || (turn?.owner === "user" && !turn.unshared && !turn.limited)) && (source?.scope?.role ?? "owner") === "owner"
        && !(deps.guestTurn ?? deps.readOnlyTurn)?.(from.id, fromThreadId);
      const ownWake = local || (turn?.asOwner ?? turn?.keepGoingWake);
      const auto = owner ? from.autoApprove && !from.paneWakePaused && !!ownWake : null;
      const result = keepGoing.fromTool(from.id, fromThreadId, body.on, body.on ? taskPacketForWrite(fromThreadId) : null, body.start_after, auto);
      if ("error" in result) return json(res, 403, result);
      broadcast({ kind: "bot", bot: wireBot(from) });
      return json(res, 200, result);
    },
    askUser: async (req: IncomingMessage, res: ServerResponse) => {
      const body = askUserRequestSchema.parse(await readBody(req));
      if (body.close && body.question.trim() && body.fromThreadId && connectorThread(body.fromBotId, body.fromThreadId) && !store.loaded(body.fromThreadId)) {
        await coldLoad(store, body.fromThreadId);
      }
      // A held question may post after the next Make has started.
      const turnLineId = deps.makeLineId?.(body.fromThreadId);
      const result = postAskUser(
        {
          bot: (id) => store.bot(id),
          conversation: connectorThread,
          appendMessage: (threadId, message) => store.appendMessage(threadId, { ...message, ...(turnLineId && { turnLineId }), ...guestCard(req) }),
          activePath: (threadId) => store.activePath(threadId),
          patchMessage: (threadId, messageId, patch) => store.patchMessage(threadId, messageId, patch),
          answering: (threadId, cardId) => deps.answering?.(threadId, cardId) ?? false,
          joinedAsk: (threadId) => deps.joinedAsk?.(threadId),
          otherChatCards: deps.otherChatCards,
          directThrough: deps.directThrough,
          otherWriter: deps.otherWriter,
          cancelHeld: (botId, threadId, question, forumOnly) => askHold.cancel(botId, threadId, question, forumOnly),
          alertThread: (bot, threadId) => {
            // A routine run's alert opens the conversation that owns the routine.
            const run = routines?.activeRunForBot(bot.id);
            return (run?.threadId === threadId && routineSourceThread(run)) || threadId;
          },
          notifyQuestion: (bot, target, question, cardId) => {
            notify(buildNotification("question", bot, target, question, { cardId }));
          },
          whenSettled: (botId, threadId, post, question, forum) => askHold.whenSettled(botId, threadId, post, question, forum),
          forum: (botId, threadId, question, choices) => deps.boardCalls?.ask(botId, threadId, question, choices) ?? "",
          turnText: (botId, threadId) => deps.turnText?.(botId, threadId),
        },
        body,
      );
      return json(res, result.status, result.body);
    },
    showImage: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const fromBotId = String(body.fromBotId ?? "");
      const fromThreadId = String(body.fromThreadId ?? "");
      const from = store.bot(fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      if (!fromThreadId) return json(res, 400, { error: "no active thread" });
      const owner = connectorThread(from.id, fromThreadId);
      if (!owner) return json(res, 403, { error: "source thread does not belong to sender" });
      const source = deps.resolveCommsCaller?.(req.headers?.authorization);
      if (tokenMismatch(source, from.id, fromThreadId)) return json(res, 403, { error: "source thread does not belong to sender" });
      const picture = deps.captureRoomPicture?.(from, fromThreadId);
      const turn = callersTurn(source, fromThreadId, from.id);
      // whatever joined or woke the turn: only the owner reads this chat
      const inOwnersChat = turn?.owner === "user" && !turn.unshared && !turn.limited && !owner.group && deps.ownersChat?.(from, fromThreadId)
        && (source?.scope?.role ?? "owner") === "owner" && !source?.scope?.privateHelper && privatePeer(from.id, fromThreadId);
      const roots = [
        store.taskByThread(from.id, fromThreadId)?.cwd,
        owner.group ? store.groupTaskByThread(owner.group.id, fromThreadId)?.pinnedCwd : undefined,
        from.cwd,
        workspaceDir(from.id),
      ].filter((root): root is string => Boolean(root));
      let saved: ReturnType<typeof importLocalImage>;
      try {
        // a shared group's guests would get the file too
        saved = importLocalImage(String(body.path ?? ""), roots, !picture && (turn?.asOwner === true || inOwnersChat === true));
      } catch (e) {
        return json(res, (e as { status?: number }).status ?? 400, { error: (e as Error).message });
      }
      const verdict = checkPicture(from, saved.path, roots);
      if (!verdict.ok) {
        try { unlinkSync(saved.path); } catch {}
        return json(res, 403, { error: `picture gate: ${verdict.reason}. Run picture-gate check ${body.path}` });
      }
      const caption = typeof body.caption === "string" ? body.caption.trim().slice(0, 500) : "";
      let shared: Awaited<ReturnType<RoomPicture>> | undefined;
      try {
        if (picture) shared = await publishRoomPicture(picture, saved.path, basename(String(body.path)), caption);
      } catch (e) {
        const { status, error } = roomRefusal(e);
        return json(res, status, { error });
      }
      deps.pictureShown?.(from.id, fromThreadId, basename(String(body.path)));
      if (shared && "messageId" in shared) return json(res, 201, shared);
      const message = store.appendMessage(fromThreadId, {
        role: "bot",
        kind: "screen",
        ...(owner.group ? { from: { botId: from.id, name: from.name, color: from.color } } : {}),
        ...(shared ? { roomEntryId: shared.roomEntryId, roomFiles: shared.roomFiles, replyToId: shared.replyToId } : { image: saved.name }),
        shown: true,
        ...(caption ? { text: caption } : {}),
      });
      return json(res, 201, { messageId: message.id, url: shared?.url ?? `/api/attachments/${saved.name}` });
    },
    generateImage: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const fromBotId = String(body.fromBotId ?? "");
      const fromThreadId = String(body.fromThreadId ?? "");
      const from = store.bot(fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      if (!fromThreadId) return json(res, 400, { error: "no active thread" });
      const owner = connectorThread(from.id, fromThreadId);
      if (!owner) return json(res, 403, { error: "source thread does not belong to sender" });
      if (tokenMismatch(deps.resolveCommsCaller?.(req.headers?.authorization), from.id, fromThreadId)) return json(res, 403, { error: "source thread does not belong to sender" });
      if (deps.readOnlyTurn(from.id, fromThreadId)) return json(res, 403, { error: readOnlyRefusal("generate_image") });
      const parsed = generateImageRequestSchema.safeParse(body);
      if (!parsed.success) {
        return json(res, 400, { error: "needs a prompt and a supported size and quality" });
      }
      // The room task thread can start another ask while generation is pending.
      const picture = body.show === false || from.hooks?.pictures ? null : deps.captureRoomPicture?.(from, fromThreadId);
      const roots = botOutputRoots(from, fromThreadId, owner.group?.id);
      let generated: Awaited<ReturnType<typeof generateImageFile>>;
      try {
        generated = await generateImageFile(cfg.imageGen?.key ?? "", parsed.data, roots);
      } catch (e) {
        return json(res, (e as { status?: number }).status ?? 500, { error: (e as Error).message });
      }
      recordKeyUse(DATA_DIR, "openaiImageApiKey", from.id);
      if (body.show === false || from.hooks?.pictures) return json(res, 201, { path: generated.path });
      // Generation is slow; the conversation may be gone by now.
      const current = connectorThread(from.id, fromThreadId);
      if (!current) return json(res, 201, { path: generated.path, showError: "the conversation is gone" });
      let shown: SavedAttachment;
      try {
        shown = saveImage(generated.bytes, "image/png");
      } catch (e) {
        return json(res, 201, { path: generated.path, showError: (e as Error).message });
      }
      let shared: Awaited<ReturnType<RoomPicture>> | undefined;
      try {
        if (picture) shared = await publishRoomPicture(picture, shown.path, basename(generated.path), "");
      } catch (e) {
        return json(res, 201, { path: generated.path, showError: roomRefusal(e).error });
      }
      deps.pictureShown?.(from.id, fromThreadId, basename(generated.path));
      if (shared && "messageId" in shared) return json(res, 201, { path: generated.path, ...shared });
      const name = basename(shown.path);
      const message = store.appendMessage(fromThreadId, {
        role: "bot",
        kind: "screen",
        ...(current.group ? { from: { botId: from.id, name: from.name, color: from.color } } : {}),
        ...(shared ? { roomEntryId: shared.roomEntryId, roomFiles: shared.roomFiles, replyToId: shared.replyToId } : { image: name }),
        shown: true,
      });
      return json(res, 201, { path: generated.path, messageId: message.id, url: shared?.url ?? `/api/attachments/${name}` });
    },
    callKeyApi: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const source = deps.resolveCommsCaller?.(req.headers.authorization);
      const from = source ? store.bot(source.botId) : undefined;
      if (!source || !from || body.fromBotId !== source.botId || body.fromThreadId !== source.threadId) return json(res, 403, { error: "unknown sender" });
      const fromThreadId = source.threadId;
      const owner = connectorThread(from.id, fromThreadId);
      if (!owner) return json(res, 403, { error: "source thread does not belong to sender" });
      if (deps.readOnlyTurn(from.id, fromThreadId)) return json(res, 403, { error: readOnlyRefusal("call_api") });
      const parsed = callApiRequestSchema.safeParse(body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const error = issue?.code === "custom" ? issue.message : issue?.path[0] === "file"
          ? "Provide a file path and optional content_type as strings."
          : "needs credential_id, method, and url; headers must be strings";
        return json(res, 400, { error });
      }
      try {
        const result = await callApi(parsed.data, cfg, botOutputRoots(from, fromThreadId, owner.group?.id));
        recordKeyUse(DATA_DIR, parsed.data.credentialId, from.id);
        return json(res, 200, result);
      } catch (e) {
        return json(res, (e as { status?: number }).status ?? 500, { error: (e as Error).message });
      }
    },
    delegationStatus: async (res: ServerResponse, delegationMatch: RegExpMatchArray, url: URL, req?: IncomingMessage) => {
      const source = caller(req, String(url.searchParams.get("fromBotId") ?? ""), String(url.searchParams.get("fromThreadId") ?? ""));
      if (!source) return json(res, 403, { error: "unknown sender" });
      const fromBotId = source.botId;
      const fromThreadId = source.threadId;
      const from = store.bot(fromBotId);
      if (!from || !connectorThread(from.id, fromThreadId)) return json(res, 403, { error: "unknown sender" });
      if (source.scope?.privateHelper) return json(res, 403, { error: "this turn helps another chat, so your 1:1 delegations stay closed here" });
      const roster = teamAndJobs.includes(source.scope?.role ?? "owner") ? undefined : new Set(deps.visibleBots?.(source).map(bot => bot.id));
      if (delegationMatch[1] === "recent" && url.searchParams.get("list") === "1") return json(res, 200, { tasks: recentDelegations(store, from.id, fromThreadId, roster) });
      const runningIds = [...delegationWatch.values()].filter((watch) => watch.sourceThreadId === fromThreadId && watch.taskId).map((watch) => watch.taskId!);
      const resolved = resolveDelegationId(delegationMatch[1], fromThreadId, runningIds);
      if ("error" in resolved) {
        return json(res, resolved.error === "too_short" ? 400 : 409, {
          error: resolved.error === "too_short"
            ? "unknown task id; a prefix needs at least 8 characters"
            : "that task id prefix matches more than one delegation; use more characters",
        });
      }
      const taskId = resolved.id;
      if (roster && !roster.has(findDelegationReceipt(taskId)?.toBotId ?? "")) return json(res, 404, { error: "unknown task id" });
      const waitMs = Math.min(Math.max(Number(url.searchParams.get("wait_ms")) || 0, 0), 240_000);
      const slot = source.backgroundKey ?? fromThreadId;
      const requestingTurn = turnRegistry.current(slot, fromBotId)?.turnId;
      const polled = await pollDelegation(
        taskId,
        from.id,
        fromThreadId,
        waitMs,
        (id) => [...delegationWatch.values()].find((watch) => watch.taskId === id),
        (botId) => store.bot(botId)?.name ?? botId,
      );
      if (polled.code === 200 && "result" in polled.body) {
        const receipt = findDelegationReceipt(taskId);
        // a reply from before the lines had keys: not found, it is given again after it was read
        if (receipt && !orphans.has(taskId) && !store.loaded(fromThreadId)) {
          await noteOlderRows(fromThreadId, `${taskId}:reply:${fromThreadId}`, receipt.finishedAt)
            .catch((error: unknown) => console.warn("delegations: could not look for a reply's line", error));
        }
        const turn = turnRegistry.current(slot, fromBotId);
        polled.body.result = toolMailResult(store, fromThreadId, taskId, polled.body.result, turn?.botId === fromBotId && turn.turnId === requestingTurn ? { turnId: turn.turnId, requestId: randomUUID() } : undefined);
      }
      return json(res, polled.code, polled.body);
    },
    delegateBot: async (req: IncomingMessage, res: ServerResponse) => {
      const scoped = deps.resolveCommsCaller ? caller(req, "", "") : undefined;
      const captured = scoped ? callerSnapshot(scoped.botId, scoped.backgroundKey ?? scoped.threadId) : null;
      const body = await readBody(req);
      const source = deps.resolveCommsCaller ? scoped : caller(req, String(body.fromBotId ?? ""), String(body.fromThreadId ?? ""));
      if (!source) return json(res, 403, { error: "unknown sender" });
      const snapshot = deps.resolveCommsCaller ? captured : callerSnapshot(source.botId, source.threadId);
      const fromBotId = source.botId;
      const requestedId = String(body.toBotId ?? "");
      const message = String(body.message ?? "").trim();
      const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : undefined;
      const depth = snapshot?.depth ?? 0;
      if (!requestedId || !message) return json(res, 400, { error: "toBotId and message required" });
      const from = store.bot(fromBotId);
      if (!from) return json(res, 404, { error: "no such bot" });
      if (requestedId.startsWith("reply:")) {
        const [, sender, id, extra] = requestedId.split(":");
        const turn = snapshot && turnRegistry.get(snapshot.turnId);
        const watch = turn?.nowWatch.find(item => item.id === id);
        if (!watch || !sender || extra !== undefined || source.webhook || source.backgroundKey || source.readOnly ||
          turn?.owner !== "user" || turn.botId !== from.id || turn.threadId !== from.threadId || source.threadId !== from.threadId ||
          !privatePeer(from.id, from.threadId) || !watch.reply(sender, message)) {
          return json(res, 403, { error: "This turn cannot answer that message." });
        }
        return json(res, 200, { replied: true, message: "Reply sent." });
      }
      const found = resolveBotId(requestedId, deps.visibleBots?.(source) ?? store.bots, from);
      if ("error" in found) return json(res, found.status, { error: found.error });
      const target = found.bot;
      const toBotId = target.id;
      const fromThreadId = source.threadId || from.threadId;
      if (!connectorThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source thread does not belong to sender" });
      }
      if (source.readOnly || deps.readOnlyTurn(from.id, fromThreadId)) return json(res, 403, { error: readOnlyRefusal("delegate_bot") });
      if (deps.readByGuests?.(from.id, fromThreadId)) return json(res, 403, { error: GUESTS_READ_THIS });
      if (unaskedGroupTurn(fromThreadId, snapshot)) return json(res, 403, { error: OWNER_ASKS_BOTS });
      const active = snapshot && turnRegistry.get(snapshot.turnId);
      if (!snapshot || !active) return json(res, 200, { error: "This turn has ended, so it can't message teammates." });
      if (active.limited) return json(res, 403, { error: "delegate_bot is unavailable in peer turns." });
      if (depth >= MAX_COMMS_DEPTH) return json(res, 200, { error: depthLimitError() });
      const forumScope: ForumPeerScope = deps.forumScope
        ? deps.forumScope(from.id, fromThreadId)
        : store.groupByThread(fromThreadId)
          ? "room"
          : (depth > 0 || active.owner === "peer") ? "closed" : "private";
      const queued = queuePeer(
        commsBus,
        from,
        { toBotId, message, reason, depth, root: snapshot.rootId ?? undefined, ownerChats: deps.ownerSearch?.(from.id, fromThreadId) ? true : undefined, forumScope },
        MAX_COMMS_DEPTH,
        fromThreadId,
        { turnId: snapshot.turnId, ready: !!source.backgroundKey, webhook: source.webhook },
        privatePeer, drainPeers,
      );
      if (queued.result !== "ok" || !queued.id) {
        // the agent reads this string - a bare enum ("too_deep") tells it
        // nothing about what to do instead
        const said: Record<Exclude<QueueResult, "ok">, string> = {
          self: "a bot cannot delegate to itself",
          too_deep: depthLimitError(),
          no_target: "no such bot",
        };
        return json(res, 200, { error: said[queued.result === "ok" ? "no_target" : queued.result] });
      }
      if (source.backgroundKey && deps.runDelegatedTurn) drainWaitingOn(commsBus, approvalBus, deps.runDelegatedTurn);
      const targetName = store.bot(toBotId)?.name ?? toBotId;
      return json(res, 200, {
        queued: true,
        taskId: queued.id,
        message: from.approvePeerComms
          ? `Queued for review - @${targetName} will only pick it up if the user approves after your turn finishes.`
          : `Delegation queued - @${targetName} will pick it up after your current turn finishes.`,
      });
    },
    createBot: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const source = caller(req, String(body.fromBotId ?? ""), String(body.fromThreadId ?? ""));
      if (!source) return json(res, 403, { error: "unknown sender" });
      if (source.webhook) return json(res, 403, { error: "create_bot is unavailable in webhook turns." });
      const chief = store.bot(source.botId);
      if (!chief) return json(res, 403, { error: "unknown sender" });
      const fromThreadId = source.threadId || chief.threadId;
      const currentTurn = turnRegistry.current(fromThreadId, chief.id);
      const depth = Math.max(Number(body.depth) || 0, currentTurn?.depth ?? 0);
      if (currentTurn?.limited) return json(res, 403, { error: "create_bot is unavailable in peer turns." });
      if (depth >= MAX_COMMS_DEPTH) return json(res, 200, { error: depthLimitError() });
      if (!connectorThread(chief.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      if (!teamAndJobs.includes(source.scope?.role ?? "owner")) {
        return json(res, 403, { error: "people outside the team read this answer, so you can't create bots here" });
      }
      const name = String(body.name ?? "").trim();
      const role = String(body.role ?? "").trim();
      const instructions = String(body.instructions ?? "").trim();
      if (!name) return json(res, 400, { error: "Name required. 이름이 필요해요." });
      const profile = parseBotProfilePatch({ name, title: role, description: instructions });
      if (!profile.ok) return json(res, 400, { error: profile.error });
      const duplicate = store.bots.find(
        (candidate) =>
          !candidate.hidden &&
          sectionKey(candidate.section) === sectionKey(chief.section) &&
          candidate.name.trim().toLowerCase() === name.toLowerCase(),
      );
      if (duplicate) {
        return json(res, 409, { error: `@${duplicate.name} already exists in this section; use list_bots` });
      }
      const selection = createdBotSelection(chief.modelSelection, body.model, body.effort);
      if (!selection.ok) return json(res, selection.status, { error: selection.error });
      const created = store.createBot(
        {
          name,
          title: role,
          description: instructions,
          modelSelection: selection.selection,
          section: chief.section,
        },
        { seedMessages: false },
      );
      const safeBot = store.patchBot(created.id, {
        composio: chief.composio !== false,
        autoApprove: chief.autoApprove === true,
        approvePeerComms: chief.approvePeerComms === true,
      })!;
      return json(res, 201, {
        id: safeBot.id,
        name: safeBot.name,
        title: safeBot.title,
        section: safeBot.section || "General",
        model: safeBot.modelSelection.model,
      });
    },
    createChannel: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "channel must be a JSON object" });
      }
      const source = caller(req, String(body.fromBotId ?? ""), String(body.fromThreadId ?? ""));
      if (!source) return json(res, 403, { error: "unknown sender" });
      const sender = store.bot(source.botId);
      if (!sender) return json(res, 403, { error: "unknown sender" });
      const fromThreadId = source.threadId || sender.threadId;
      const currentTurn = turnRegistry.current(fromThreadId, sender.id);
      const depth = Math.max(Number(body.depth) || 0, currentTurn?.depth ?? 0);
      if (currentTurn?.limited) return json(res, 403, { error: "create_channel is unavailable in peer turns." });
      if (depth >= MAX_COMMS_DEPTH) return json(res, 200, { error: depthLimitError() });
      if (!connectorThread(sender.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      if (!teamAndJobs.includes(source.scope?.role ?? "owner")) {
        return json(res, 403, { error: "people outside the team read this answer, so you can't create channels here" });
      }
      if (!Array.isArray(body.memberIds) || body.memberIds.length === 0) {
        return json(res, 400, { error: "a channel needs at least one bot" });
      }
      const roster = checkedMemberIds(body.memberIds);
      if (!roster.ok) return json(res, 400, { error: roster.error });
      const visible = deps.visibleBots ? new Set(deps.visibleBots(source).map((b) => b.id)) : undefined;
      const memberIds = [...new Set([sender.id, ...roster.memberIds])];
      for (const id of memberIds) {
        const member = store.bot(id);
        if (!member || member.hidden || (visible && !visible.has(id))) {
          return json(res, 400, { error: `unknown channel member: ${id}` });
        }
      }
      if (body.name !== undefined && typeof body.name !== "string") {
        return json(res, 400, { error: "channel name must be a string" });
      }
      const name = typeof body.name === "string" && body.name.trim()
        ? body.name.trim()
        : `${store.bot(memberIds[0])!.name} & co.`;
      if (name.length > 100) return json(res, 400, { error: "channel name must be at most 100 characters" });
      // The room joins the sender's section, always. Sections are the
      // user's own filing - a free-text section here lets a bot invent
      // sidebar sections and file the user's rooms into them.
      const section = sender.section;
      let bulletin = "";
      if (body.bulletin !== undefined) {
        if (typeof body.bulletin !== "string") return json(res, 400, { error: "bulletin must be a string" });
        bulletin = body.bulletin.trim();
        if (bulletin.length > 12_000) {
          return json(res, 400, { error: "setup.bulletin must be at most 12000 characters" });
        }
      }
      const answers = body.answers ?? "everyone";
      const defaultResponder = checkedGroupResponder(
        answers === "everyone" || answers === "mentions" ? { kind: answers } : { kind: "member", botId: answers },
        memberIds,
      );
      if (!defaultResponder) {
        return json(res, 400, { error: 'answers must be "everyone", "mentions", or a member bot id' });
      }
      // A room the user asked for is usable the moment it exists - the
      // setup step would only stand between them and the bots they just
      // asked to assemble.
      const group = store.createGroup(name, memberIds, false, section, {
        bulletin,
        defaultResponder,
        completed: true,
      });
      return json(res, 201, {
        id: group.id,
        name: group.name,
        memberIds: group.memberIds,
        section: group.section || "General",
        threadId: group.threadId,
      });
    },
    requestCredential: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const fromBotId = String(body.fromBotId ?? "");
      const from = store.bot(fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const fromThreadId = String(body.fromThreadId ?? from.threadId);
      const owner = connectorThread(from.id, fromThreadId);
      if (!owner) return json(res, 403, { error: "source conversation does not belong to sender" });
      const source = deps.resolveCommsCaller?.(req.headers?.authorization);
      if (tokenMismatch(source, from.id, fromThreadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
      if (source && !teamAndJobs.includes(source.scope?.role ?? "owner")) {
        return json(res, 403, { error: "people outside the team read this answer, so credentials stay closed here" });
      }
      const custom = body.credentialId === "custom" ? parseCustomService(body.service) : undefined;
      if (custom && "error" in custom) return json(res, 400, { error: custom.error });
      if (!custom && !isCredentialTargetId(body.credentialId)) {
        return json(res, 400, { error: "unsupported credential id" });
      }
      const saved = custom && body.replace === true ? cfg.customKeys?.[custom.service.host] : undefined;
      // A replacement swaps only the value: the bot names just the host, the saved name, header and prefix stay.
      const service = custom && saved?.key ? { ...custom.service, name: saved.name, header: saved.header, prefix: saved.prefix } : custom?.service;
      const credentialId: CredentialId = service ? customCredentialId(service.host) : body.credentialId as CredentialTargetId;
      const target = service ? customCredentialTarget(service) : CREDENTIAL_TARGETS[body.credentialId as CredentialTargetId];
      const configured = credentialIsConfigured(cfg, credentialId);
      const replace = configured && body.replace === true;
      if (configured && !replace) {
        return json(res, 200, { alreadyConfigured: true, label: target.label });
      }
      const lookalike = service && !configured ? builtInLookalike(service) : null;
      if (lookalike) return json(res, 400, { error: lookalike });
      // One open box per chat: a repeat ask posts a fresh box where the user is, then retires the one above.
      await coldLoading(fromThreadId);
      const open = store.messagesFor(fromThreadId).filter((message) => isOpenCredentialRequest(message, credentialId, from.id, Boolean(owner.group)));
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 240) : "";
      const message = store.appendMessage(fromThreadId, {
        role: "bot",
        kind: "secret",
        ...webhookCard(req, from.id, fromThreadId),
        ...(owner.group ? { from: { botId: from.id, name: from.name, color: from.color } } : {}),
        secret: {
          target: credentialId,
          label: target.label,
          description: reason ? `${target.description} ${reason}` : target.description,
          placeholder: target.placeholder,
          helpUrl: target.helpUrl,
          requestKey: randomUUID(),
          ...(service ? { service } : {}),
          ...(replace ? { replace } : {}),
        },
      });
      // Only once the replacement landed: a failed post leaves the open box as it was.
      for (const row of open) store.patchRow(fromThreadId, row.id, { secret: { ...row.secret!, retired: true } });
      return json(res, 201, { messageId: message.id, label: target.label });
    },
    connectorMcp: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      // The key is workspace-wide. A bot's own token only counts for a bot that has connected apps on.
      const caller = deps.resolveCommsCaller?.(req.headers.authorization);
      if (caller) {
        const owner = connectorThread(caller.botId, caller.threadId);
        if (!owner) return json(res, 403, { error: "conversation does not belong to this bot" });
        if (deps.readOnlyTurn(caller.botId, caller.threadId)) return json(res, 403, { error: readOnlyRefusal("connected apps") });
        if (!connectedApps(owner)) return json(res, 409, { error: "connected apps are not enabled for this bot" });
      }
      const upstream = await composio.relayMcp(
        cfg,
        body,
        Array.isArray(req.headers["mcp-session-id"])
          ? req.headers["mcp-session-id"][0]
          : req.headers["mcp-session-id"],
      );
      const headers: Record<string, string> = {
        "content-type": upstream.contentType,
        "cache-control": "no-store",
      };
      if (upstream.transportSessionId) headers["mcp-session-id"] = upstream.transportSessionId;
      res.writeHead(upstream.status, headers);
      return res.end(Buffer.from(upstream.bytes));
    },
    computerControlRoute: async (req: IncomingMessage, res: ServerResponse, url: URL, method: string) => {
      const botId = url.searchParams.get("botId") ?? "";
      const bot = store.bot(botId);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const source = deps.resolveCommsCaller?.(req.headers.authorization);
      if (source && source.botId !== botId) return json(res, 403, { error: "this computer belongs to another bot" });
      if (method === "GET") {
        const snapshot = computerControl.snapshot(botId);
        return json(res, 200, { held: snapshot.held, helpOpen: snapshot.helpReason !== null });
      }
      if (method === "POST") {
        const body = await readBody(req);
        const { snapshot, requestId, defaultReason } = computerControl.requestHelpLease(botId, body.reason);
        // worth a buzz: the bot is blocked on the person's hands, which
        // is exactly the "blocked on you" rule notify.ts encodes
        notify(
          buildNotification("takeover", bot, bot.threadId, snapshot.helpReason ?? "asked you to take over", { defaultReason }),
        );
        return json(res, 200, { held: snapshot.held, helpOpen: snapshot.helpReason !== null, requestId });
      }
      if (method === "DELETE") {
        const body = await readBody(req);
        const snapshot = computerControl.expireHelp(botId, body.requestId);
        return json(res, 200, { held: snapshot.held, helpOpen: snapshot.helpReason !== null });
      }
      return json(res, 405, { error: "method not allowed" });
    },
    connectorRequest: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const botId = String(body.botId ?? "");
      const threadId = String(body.threadId ?? "");
      const resumeKey = String(body.resumeKey ?? "");
      const slugs: string[] = Array.isArray(body.slugs)
        ? [...new Set<string>(body.slugs.map((slug: unknown) => String(slug).toLowerCase()).filter((slug: string) => CONNECTOR_SLUG.test(slug)))]
        : [];
      const owner = connectorThread(botId, threadId);
      if (!owner || tokenMismatch(deps.resolveCommsCaller?.(req.headers.authorization), botId, threadId)) return json(res, 403, { error: "conversation does not belong to this bot" });
      if (!/^[\w-]{8,100}$/.test(resumeKey)) return json(res, 400, { error: "invalid resume key" });
      if (!slugs.length || slugs.length > 12) return json(res, 400, { error: "one to twelve valid apps are required" });
      if (!connectedApps(owner)) {
        return json(res, 409, { error: "connected apps are not enabled for this bot" });
      }
      const marks = { ...webhookCard(req, botId, threadId), ...guestCard(req) };
      const connectionState: Record<string, { connected?: boolean }> = await composio.connectionStatus(cfg, slugs).catch(() => ({}));
      const messageIds: string[] = [];
      for (const slug of slugs) {
        const existing = store.messagesFor(threadId).find(
          (message) => message.connector?.resumeKey === resumeKey && message.connector.slug === slug,
        );
        if (existing) {
          messageIds.push(existing.id);
          continue;
        }
        const toolkit = await composio.toolkitCard(cfg, slug);
        const connected = connectionState[slug]?.connected === true;
        const message = store.appendMessage(threadId, {
          role: "bot",
          kind: "connector",
          ...marks,
          ...(owner.group ? { from: { botId: owner.bot.id, name: owner.bot.name, color: owner.bot.color } } : {}),
          connector: {
            slug,
            label: toolkit.label,
            description: toolkit.blurb || `Connect ${toolkit.label} so the bot can continue`,
            status: connected ? "connected" : "required",
            resumeKey,
          },
        });
        messageIds.push(message.id);
      }
      maybeResumeConnectors(botId, threadId, resumeKey);
      return json(res, 200, { messageIds });
    },
  };
}
