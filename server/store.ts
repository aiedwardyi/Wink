// Bot + thread persistence. bots.json holds bot records (including the
// thread→instance binding and per-instance resume cursors — upstream's
// ProviderSessionDirectory, recipe step 6: persist the binding from day
// one). messages-<threadId>.json holds the folded transcript.
import { existsSync, readdirSync, readFileSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { commitList, flushList, isListRow, keepDamaged, latestList, readableRows, recoverList, stageList, writeFileAtomic } from "./atomic.ts";
import type { BotHooks } from "./bot-hooks.ts";
import { TrashList } from "./bot-trash.ts";
import { syncedRow, syncedRows } from "./line-taker.ts";
import { indexMailRow, rebuildMailIndex } from "./mail-index.ts";
import type { UsageWaitView } from "./limit-wait-store.ts";
import { peerAllowKey, type PeerAction } from "./peer-approval-key.ts";
import { DATA_DIR } from "./config.ts";
import { defaultComputerForNewBot } from "./local-routing.ts";
import * as mdb from "./message-db.ts";
import { currentAlarm, isOpenRequest, passesAlarm } from "../shared/open-question.ts";
import { maybeAsking, openAskCards } from "./open-cards.ts";
import type { SyncChange, SyncMutation } from "./thread-sync-v2.ts";
import { storedLeaf, syncPathChanged } from "./thread-sync-path.ts";
import { THREAD_CACHE_CHARS, ThreadCache, mutableWorkerPath, pathNow, rowPlaces, workerEventsByPath, type ThreadState } from "./thread-cache.ts";
import type { SafetyEngine } from "../shared/chat-error.ts";
import type { ToolDetail } from "../shared/tool-detail.ts";
import { parentPlaces } from "../shared/parent-places.ts";
import { carryPlaces, isNoteRow, pathPlaces, pathRows, pathRuns, placesBefore, rowKind, strays, trackPlaces, tracksPlaces } from "../shared/path-rows.ts";
import { linkOldLines, roomOrder } from "../shared/room-order.ts";
import { sendClock } from "../shared/send-clock.ts";
import { isReply } from "../src/lib/shown-message.ts";
import type { LeftFolder } from "../shared/group-folder.ts";
import { latestTaskAsks, sameTaskAsk } from "../shared/task-ask-list.ts";
import { moveMentionPicks, type MentionPick } from "../shared/mention-picks.ts";
import { mentionedBots, roomResponders, typedText } from "../shared/room-routing.ts";

export { mentionedBots, roomResponders };
import { removeWorkspace } from "./workspace.ts";
import { readSessionSystem, SESSION_SYSTEM_DIR, sessionSystemFile, writeSessionSystem } from "./session-system.ts";
import { newId, type CloudBackend, type ModelSelection, type ThreadId } from "./contracts.ts";
import { pickBotName } from "./names.ts";
import { applyPendingModel } from "./pending-model.ts";
import { clearAccountSessions } from "./account-sessions.ts";
import { validateProjectNotes } from "./project-notes.ts";
import { redactSecretsInText } from "./redact.ts";
import { noticeText } from "./rooms/db.ts";
import { roomTaskThreads } from "./rooms/joined.ts";
import { typedByHost } from "./replies.ts";
import { coalescedSave, saveOnStartup } from "./save-defer.ts";
import { redactToolMessage } from "./tool-detail.ts";
import { isOpenAsk, type TaskAsk } from "./task-asks.ts";
import { redactVerifyCard } from "./verify-message.ts";
import type { NativePrompt, ResumeSeed } from "./turn-context.ts";
import { deleteGroupLessons, keepLessonsOf } from "./group-lessons.ts";
import { deleteGroupPlans } from "./group-steps.ts";
import { backwards } from "./pane-wake.ts";
import {
  deleteTaskResumePacket,
  readTaskResumePacket,
  settleTaskResumePacket,
  stageTaskResumePacket,
  writeTaskResumePacket,
  type TaskResumePacket,
} from "./task-state.ts";
import { cutOffBots, saveCutOffBots } from "./task-cut-off.ts";
import { appendDoneLog, doneLines, logDroppedAsks } from "./task-dropped.ts";
import { isRecoveringPacket, lastUserInstruction, packetAfterInterruption, stoppedSince } from "./task-recovery-flush.ts";
import { FailedTaskReads } from "./task-read-memory.ts";
import { recordTaskCompletion } from "./task-state-fold.ts";
import { forgetTaskView, viewTaskState } from "./task-view.ts";
import {
  botAvatarChoiceSchema,
  botAvatarProfile,
  nextWinkAvatar,
  type BotAvatarChoice,
  type BotAvatarCrop,
} from "../shared/bot-avatar.ts";
import type { RoutineRequestCardData } from "../shared/routine-request.ts";
import type { RoutineRunCardData } from "../shared/routine-run.ts";
import type { CallPrefs } from "../shared/live-call.ts";
import type { VerifyCardData } from "../shared/live-verify.ts";
import { isCompactionRow, readContextCompaction, rowCompaction, type ContextCompactionV1 } from "../shared/context-compaction.ts";
import { isFallbackSummary, planCompaction } from "./context-compaction.ts";
import { inPieces } from "./context-steps.ts";
import { standingSteps, standingSummary, summaryWithValues, TYPED_VALUES_HEADER, typedValueLines } from "./typed-values.ts";
import { withoutTags } from "../shared/turn-index.ts";

export type MausColor =
  | "green"
  | "blue"
  | "red"
  | "orange"
  | "purple"
  | "cyan"
  | "pink"
  | "yellow"
  | "teal"
  | "coral"
  | "white"
  | "black"
  | "gray";

/**
 * The face a bot rests on, as one of the engine's state names. Kept as a plain
 * string rather than a union: bots saved under the app's earlier ten-face
 * vocabulary still carry those names, and the client resolves both on read.
 */
type MausExpression = string;

export interface OptionCardData {
  title: string;
  subtitle: string;
  /** permission cards: the text `subtitle` shortens; absent on older cards */
  full?: string;
  /** how many characters `full` leaves out of its middle */
  fullHidden?: number;
  /** where in `full` they were, and the long runs of blanks among them */
  fullCut?: { at: number; lines: number; spaces: number };
  options: string[];
  /** an ask_user card: each option's one-line detail, "" for none */
  details?: string[];
  answered?: string;
  /** a provider question's typed answer; `answered` holds only "answer" */
  answerText?: string;
  answeredAt?: number;
  dismissed?: boolean;
  /** Present when this card is a live provider ask (approval/question). */
  requestId?: string;
  /** A bot's non-blocking ask_user question; never has a requestId. */
  askUser?: true;
  askedAt?: number;
  expect?: string;
  came?: { text: string; messageId: string; answerId: string; at?: number; gone?: number[]; asExpected?: boolean };
  /** an ask_user card that waits until answered; older ones closed when typed past */
  staysOpen?: true;
  /** an ask_user card: the asking turn's last text; absent when that turn wrote none */
  replyId?: string;
  /** Last line of the bot's own chat the asking PC had seen when it posted this room question. */
  directThrough?: string;
  /** an ask_user card the bot closed as answered in chat: the person's message it answered */
  answeredBy?: string;
  /** permission cards: the tool being requested, so the card can show what
   * is actually being asked and offer "always allow this tool". */
  tool?: string;
  /** why this stopped despite auto mode (destructive-looking command) */
  held?: string;
  /** the narrow grant "always allow" remembers, e.g. "Bash:git" */
  allowKey?: string;
  /** In a group: the bot this asks for, when the row names none. */
  askerId?: string;
  /** Local actions never share remembered grants with cloud/tool approvals. */
  approvalScope?: "local-computer";
  /** A durable chat-created routine proposal. The scheduler only applies it
   * after this card is explicitly confirmed by the user. */
  routineRequest?: RoutineRequestCardData;
}

interface ConnectorCardData {
  /** Composio toolkit slug. It is validated server-side before every action. */
  slug: string;
  label: string;
  description: string;
  status: "required" | "authorizing" | "connected" | "failed";
  /** Cards created by one agent request resume together after all connect. */
  resumeKey: string;
  error?: string;
  dismissed?: boolean;
  resumed?: boolean;
}

export interface SecretRequestCardData {
  /** Fixed allowlisted credential id; never an arbitrary config path. */
  target: import("../shared/credential-request.ts").CredentialId;
  label: string;
  description: string;
  placeholder: string;
  helpUrl: string;
  requestKey: string;
  /** Custom keys only: the site the saved key is locked to. */
  service?: import("../shared/credential-request.ts").CustomService;
  /** Asks for a new key in place of a saved one. */
  replace?: boolean;
  provided?: boolean;
  dismissed?: boolean;
  resumed?: boolean;
  /** Asked again below: the newer box is the open one. */
  retired?: boolean;
  error?: string;
}

export interface Message {
  id: string;
  role: "bot" | "user";
  kind: "text" | "options" | "activity" | "screen" | "connector" | "secret" | "routine.run" | "compaction" | "note" | "launch";
  text?: string;
  /** Saved Markdown picture targets and their immutable attachment filenames. */
  pictures?: Record<string, string>;
  mailbox?: { key: string };
  /** Full pane identity. A null projection marks an ambiguous legacy prefix. */
  workerSessionId?: string | null;
  workerScript?: boolean;
  helperId?: string;
  workerActivity?: import("../shared/helper-job.ts").HelperActivity;
  roomWorker?: { botId: string; ask?: string; asker?: string | null; line?: string; delivered?: true; skipped?: true };
  /** A question a bot asked while it answered this line of a group another PC keeps. */
  joinedAsk?: string;
  workerPermission?: "open" | "closed";
  /** Page projection only, never persisted on a live request. */
  workerPermissionSettled?: true;
  /** For queued reports and deferred Codex turn endings. Receipt and permission times remain server stamped. */
  queuedReport?: { sentAt: number; historical?: true; turnEnded?: true };
  /** Versioned model-context state. Unknown versions stay intact on disk. */
  compaction?: unknown;
  card?: OptionCardData;
  connector?: ConnectorCardData;
  secret?: SecretRequestCardData;
  /** One idempotently updated status card in the conversation that created a
   * routine. The actual provider turn remains in its isolated task. */
  routineRun?: RoutineRunCardData;
  /** note messages: the bot's current Live Verify card. */
  verify?: VerifyCardData;
  /** activity messages: tool name + outcome. `spoken` is the same chip as
   * a phrase a voice can read ("reading a file") — computed once here so
   * call mode never has to re-derive it from the raw tool name, and absent
   * for chips not worth interrupting the ear for. */
  /** `setup` marks an error the user fixes by installing or configuring
   * something — the UI offers setup instead of a retry that cannot work. */
  tool?: {
    name: string;
    memoryBotId?: string;
    /** Claude Code tool name, when the engine said the kind. */
    verb?: string;
    ok?: boolean;
    spoken?: string;
    summary?: string;
    durationMs?: number;
    detail?: ToolDetail;
    /** files a successful call wrote, as the engine named them */
    writes?: string[];
    setup?: boolean;
    signIn?: boolean;
    /** the provider refuses this signed-in account; `name` carries its own line */
    accountRefused?: boolean;
    safetyRefusal?: SafetyEngine;
    accountId?: string;
    updateInstanceId?: string;
    folder?: string;
    /** ownerDeviceId: the PC whose turn hit the limit. */
    usageLimit?: { resetsAt: number | null; model?: boolean; planModel?: boolean; ownerDeviceId?: string };
    engineId?: string;
    usageWait?: UsageWaitView;
    /** Sent to windows only: the owner's other PC this usage row is about, unnamed when its name is unknown. */
    otherPc?: { name?: string };
    /** an auto-approval chip; the model replay skips it */
    approval?: boolean;
    /** Sleep's morning line: the run it archived and how many lines */
    tidy?: { runId: string; count?: number; undoneAt?: number; rest?: { goAheads: number; choices: number; notes: number; back: number; beforeBytes: number; afterBytes: number } };
  };
  /** Files a task-state call recorded; the record stays on this PC, the row syncs. */
  recorded?: Array<{ ref: string; label: string }>;
  /** user messages sent INTO a running turn (capabilities.queueing): the
   * model saw it mid-turn, so the transcript marks it — a reader should
   * know the reply above it may already account for this line */
  steered?: boolean;
  /** Only a confirmed read keeps a steer out of the interrupted request. */
  steerRead?: true;
  /** A line sent while the bot worked that the bot answers in its own reply: that bot's id. Kept on the row so a restart still knows, and no fast reply covers the line too. */
  takenBy?: string;
  /** Quick helper rows: an ask sent while the bot worked, its answer, or an ask handed to the bot. A receipt is the fixed line under an order and answers nothing. An answer's covers are earlier lines of the same busy turn it also replies to. */
  quick?: { state: "asked" | "answer" | "handoff"; askId?: string; covers?: string[]; noted?: true; receipt?: true };
  /** A hidden 1:1 row: what the bot said in a room, carried into its next 1:1 turn once. */
  roomEcho?: { groupId: string; noted?: true; post?: string };
  /** A bot's line posted into a group from another chat; the post marks the group itself. */
  posted?: true;
  /** A group line its owner took home, kept under its real author. */
  takenHome?: true;
  /** The person took this line back before a turn read it. */
  takenBack?: true;
  /** A reply to a guest that woke none of this PC's bots. */
  toVisitor?: true;
  /** Display fold. Older hidden rows do not distinguish raw text from a summary. */
  summarized?: boolean;
  replySource?: "summary" | "commentary" | "partial_answer" | "final_answer" | "answer";
  replyTurnId?: string;
  /** What began a 1:1 row's turn. None when nobody knows: older rows, a restart. */
  turnStart?: "typed" | "alarm" | "note";
  roomReplyId?: string;
  verdict?: import("./rooms/verdict.ts").Verdict;
  /** A question several bots answer in one card. */
  council?: import("../shared/council.ts").Council;
  /** A bot's answer to such a question: what it votes for. */
  vote?: import("../shared/council.ts").CouncilVote;
  /** A later answer overlapped enough to hide this row in the chat. */
  restated?: true;
  /** What a bot had written of a message when it read a person's line. */
  beforeLine?: true;
  /** The turn ended before this reply finished; the text is what was on screen. */
  stopped?: true;
  /** A corrected line: what the replies it took away had done already. The bot is told, nobody is shown it. */
  doneBefore?: string[];
  /** The reply of a new bot's offer turn that carries the Import Memory prompt; the provider buttons show only here. */
  importOffer?: true;
  /** Bot replies: the engine driver kind that wrote it; older rows have none. */
  engine?: string;
  /** The model used for this user message. */
  turnModel?: ModelSelection;
  call?: import("../shared/live-call.ts").CallTag;
  /** screen messages: a frame of the bot's computer (base64 image) */
  png?: string;
  mime?: string;
  /** a screen message published by show_image: never pruned, always shown */
  shown?: boolean;
  /** show_image: the attachment name its pixels load from */
  image?: string;
  /** wire only: pixels load from the message image route */
  hasImage?: boolean;
  at: number;
  /** the message this one follows; null = thread root. Edited messages
   * share a parentId with the version they replace — that's a fork. */
  parentId?: string | null;
  /** Optional flat reply reference. Unlike parentId this never changes the
   * conversation branch; it only quotes one earlier text message inline. */
  replyToId?: string;
  /** Stable client identity for at-most-once chat POST retries. */
  sendId?: string;
  pasted?: Array<[number, number]>;
  /** group threads: which member said this (sender attribution). */
  from?: { botId: string; name: string; color: string; chiefOfStaff?: boolean };
  /** group threads: the member whose question card this user line answers; recovery reads who it was for. */
  askedBy?: string;
  /** group threads: the bots a question went to; a bot that joins later is not one of them. */
  askedIds?: string[];
  /** The line the bot's turn that posted this row answers: in group threads, and where a stopped or limited 1:1 answer went on. */
  turnLineId?: string;
  /** A card a guest's turn put up: pressed, its job stays the guest's. */
  guestJob?: true;
  /** Team room rows: an ask's line that ended it without an answer. */
  askEnd?: import("../shared/ask-end.ts").AskEnd;
  /** Beside askEnd: who stopped it, or why it failed. */
  askWhy?: import("../shared/ask-end.ts").AskWhy;
  /** group threads: the row its turn ended on, saved as the turn completed; a row before it is never the answer. */
  turnEnd?: true;
  /** The line these last words of an engine answer, until it goes on after them; only a start after a crash reads it. */
  lastWords?: string;
  /** group threads: members picked from the @ menu, so a tag shared by two names wakes the picked one. */
  mentionIds?: string[];
  peerPicks?: MentionPick[];
  responderIds?: string[];
  /** The ask_user card this line answers, in a group also the written list. "" from chat sync: no card waited, whether it picks from a list is not said. */
  answersCard?: string;
  /** When the person acted, before card persistence or a queue delayed delivery. */
  actedAt?: number;
  /** Waited below the turn (after this turn, sync hold, Send now): drawn where it landed, not by actedAt. */
  waited?: boolean;
  /** One past every send the sending window knew: orders two lines the server stamped alike. */
  sendSeq?: number;
  /** Last transcript row visible at send time, or null for an empty transcript. */
  sentAfterId?: string | null;
  origin?: string;
  /** Team room rows: who said it, and the room log entry it mirrors. */
  author?: import("./rooms/db.ts").RoomAuthor;
  /** A joined room's row that anyone but this PC's person typed: no replay lets its @ name a file. */
  guest?: boolean;
  /** A joined room's Reply: who wrote the room line it answers; that line stays in the room. */
  repliedTo?: string;
  roomEntryId?: string;
  /** The room lines after `roomEntryId` that hold the rest of a long answer. */
  roomParts?: string[];
  roomFiles?: import("./rooms/db.ts").RoomFile[];
  /** The room's copies of the files the host's own line attached, whose tags stay in its text. */
  roomCopies?: import("./rooms/db.ts").RoomFile[];
  /** The room's copies of files a bot's reply links, by the href as written. */
  roomLinks?: Record<string, import("./rooms/db.ts").RoomFile>;
  quiet?: true;
  snagIds?: string[];
  reportIds?: string[];
  /** Set at filing, from the sender's proven relay label: one of the owner's own PCs sent this report, or a member who may make bots work in a group the owner hosts. */
  knownReport?: true;
  /** "visitor": a guest's line in a hosted group, which holds none of its words (rooms/mirror.ts screenRow). */
  noteType?: "team-report" | "held-spawn" | "visitor";
  /** emoji reactions; by = "user" or a member botId. */
  reactions?: Array<{ emoji: string; by: string }>;
  /** comm chips: "Message to @X" in the caller's chat, linking to the
   * bot⇄bot channel where the exchange is mirrored. `peer` marks a chip's role:
   * "message" and "reply" carry the sent message or the reply as `text`, except
   * a "message" chip in the channel itself, which shows it already; "from" is the
   * receiving side's chip and has none. */
  comm?: {
    groupId: string; withBotId: string; withName: string; withColor: string;
    peer?: "message" | "reply" | "from"; wake?: true;
    /** The row of a question that waited for a busy bot. A job handed over looks the same and has none. */
    asked?: true;
    taskId?: string;
    mailKey?: string;
    deliver?: "queued" | "now";
    state?: import("./mail-types.ts").MailState;
    read?: import("./mail-types.ts").MailRead;
  };
  /** user messages sent while the bot was mid-turn, waiting in the
   * steer-queue to auto-send on settle. Cleared when the drain consumes
   * them; a true stranded by a restart is inert because the client only
   * shows the affordance while the bot is busy. */
  queued?: boolean;
  /** steer-queue entry this drained user line came from. The client pending
   * chip matches on this id, not on equal text. Absent on ordinary sends. */
  queueId?: string;
}

export type GroupDefaultResponder =
  | { kind: "member"; botId: string }
  | { kind: "everyone" }
  | { kind: "mentions" };

/** One independent conversation inside a user-created channel. Channel
 * membership and instructions stay on GroupRecord; transcript-bound state
 * lives here so switching tasks never moves a pin or working directory into
 * another provider context. */
export interface GroupTaskRecord {
  threadId: ThreadId;
  title: string;
  createdAt: number;
  pinnedCwd?: string | null;
  leftFolders?: LeftFolder[];
  pinnedMessageId?: string;
}

/** A room: a shared thread where several bots + the user talk. Plain
 * messages follow `defaultResponder`; explicit @mentions always override it.
 * The bulletin is the room's shared instructions — every member's turn gets
 * it as part of its system prompt. */
/** A team room's pinned line; `by` is "host" or "person:<id>". */
export interface RoomNotice {
  entryId: string;
  by: string;
  at: number;
  /** The line's text, for viewers whose loaded lines no longer reach it. */
  text?: string;
}

/** A bot's open question card, with the chat it stands in; `group` is that group's name. */
export type OpenCard = { threadId: string; card: Message; group?: string; title?: string };

export interface GroupRecord {
  friend?: { lead: string; threadId: string; locale: "en" | "ko" };
  duo?: { lead: string; threadId: string };
  picture?: string;
  notice?: RoomNotice;
  id: string;
  /** The active task's thread. Direct-message channels remain single-threaded. */
  threadId: ThreadId;
  /** User-created channels have independent tasks, newest first. */
  tasks?: GroupTaskRecord[];
  name: string;
  memberIds: string[];
  defaultResponder: GroupDefaultResponder;
  bulletin: string;
  unread: boolean;
  /** When unread last cleared; rows count replies after it. */
  readAt?: number;
  createdAt: number;
  /** true for auto-created bot⇄bot channels (ask_bot exchanges live here;
   * the user can open the channel and chip in) */
  dm?: boolean;
  /** A team room this PC hosts; its people and log live in rooms.db. */
  hosted?: { roomId: string };
  /** transient: the member currently running a turn (never persisted) */
  busyBotId?: string | null;
  /** the room's shared desk: where member turns run their shell tools,
   * overriding each member's own folder. The room pins its own copy on its
   * first turn (pinnedCwd). Absent = each member's own default. */
  cwd?: string;
  /** Compatibility mirror of the active task's pinned folder. */
  pinnedCwd?: string | null;
  /** Compatibility mirror of the active task's pinned message. */
  pinnedMessageId?: string;
  /** sidebar section heading this room is filed under; shares the bots'
   * namespace so one heading can hold a project's room and its people */
  section?: string;
  pinned?: boolean;
  /** New rooms start with setup skipped, so older builds skip the setup page
   * too; both null is a room still pending from before. Records from before
   * room setup existed omit both keys and remain immediately usable. */
  setupCompletedAt?: number | null;
  setupSkippedAt?: number | null;
}

// Only the shared task follows the host's log. Older tasks keep their synced order.
export const usesRoomOrder = (group: GroupRecord | undefined, threadId: string) =>
  Boolean(group && (!group.hosted || group.threadId !== threadId));

/** One task = one conversation with its own context.
 *
 * A bot used to be a single endless thread, which meant every job
 * contaminated the next and the only way to get a clean slate was to
 * clone the bot. A task is that clean slate: its own thread, its own
 * transcript, and — the part that actually matters — its own provider
 * session. Sharing resume cursors between tasks would resume the other
 * task's session and quietly undo the whole thing. */
export interface TaskRecord {
  threadId: ThreadId;
  mailUnread?: string[];
  title: string;
  createdAt: number;
  /** provider-native continuation per instance, for THIS task only */
  resumeCursors: Record<string, unknown>;
  /** which instance dispatched the most recent turn. A cursor alone can't
   * say whether an engine's session is current — another engine may have
   * taken turns since — so this is what decides an inline replay. Absent
   * on tasks from before the field existed. */
  lastInstanceId?: string;
  /** A private chat holding lines its owner took home from one group; group turns never read it. */
  notesFrom?: { id: string; name: string };
  /** Opened in the background, by a routine's run or a joined room. */
  detached?: true;
  /** model used by the most recent dispatch; absent on older tasks */
  lastModel?: string;
  /** what this task has spent: banked once per turn from turn.completed */
  usage?: TaskUsage;
  /** the folder this task's turns run in, pinned on its first turn from
   * the bot's `cwd` at that moment. Pinned, not read live: Claude keeps
   * sessions per project directory and Codex threads carry their cwd, so
   * a folder that moved under a live session would break resume. `null`
   * = pinned to the default (home); absent = not pinned yet. */
  cwd?: string | null;
  /** User message that last recycled the provider session. Settled tools
   * after this id belong to the current native session; older chips do
   * not. Absent on tasks that have never soft-recycled. */
  providerSessionBoundId?: string;
  /** The session a turn certified. Counts only while `resumeCursors` still
   * holds that instance's cursor; absent means no session may be resumed
   * before a replay. */
  resumeSeed?: ResumeSeed;
  /** Until a fresh answer, the refused instruction belongs to history. */
  refusedInstance?: string;
  /** Newest pane note a dispatched turn carried; `null` once tracked with
   * none yet. Absent on tasks from before the field existed. */
  paneNotesDeliveredId?: string | null;
  /** Worker rows still owed, including those in a dispatch awaiting acceptance. */
  paneNotesPendingIds?: string[];
  /** Reaction marks (`reactionMarkKeys`) the last dispatched turn was told
   * about. Absent on tasks from before the field existed. */
  reactionsDelivered?: string[];
  /** Newest pane note a skipped wake settled. Only the startup re-arm reads
   * it; the next turn still carries the note. */
  paneNotesSkippedId?: string;
  /** Prompt sizes the engine last reported, for the session named by its
   * cursor. Says nothing once `resumeCursors` no longer holds that cursor. */
  nativePrompt?: NativePrompt;
  /** By engine account, the session it shortened without getting the chat back. */
  shortened?: Record<string, string>;
  /** By engine account, what came back that its session was told in front of a message. */
  told?: Record<string, { cursor: ResumeSeed["cursor"]; marks: string[] }>;
}

export interface TaskUsage {
  input: number;
  output: number;
  /** The part of `input` the provider served from its prompt cache — context
   * the model re-read rather than fresh text. Every turn resends the whole
   * conversation plus the system prompt and tool schemas, so on a chatty
   * thread this is most of `input`. Absent on records from older builds. */
  cachedInput?: number;
  /** Last settled turn's reported input tokens — the native session size
   * signal used to recycle a fat CLI session before the first compact.
   * Absent on older records and on turns that reported no tokens. */
  lastInput?: number;
  /** null until any turn reports a cost — most engines never do. Records
   * written by builds before cost existed lack the field; read as null. */
  costUsd: number | null;
  turns: number;
}

/** A tool's short labels are cut from its whole input or output, and a cut keeps all of that text in memory: a kept row holds its own copy. */
function ownToolText<T extends Pick<Message, "tool">>(message: T): T {
  return message.tool ? { ...message, tool: JSON.parse(JSON.stringify(message.tool)) } : message;
}

/** Everything the BOT authored is scrubbed of content-shaped secrets before
 * it is stored: its reply text, a tool title (an ACP engine's title can be
 * the whole command line), a permission card's summary. What the user typed
 * is theirs and stays as typed. Stored, not just displayed: the transcript
 * is replayed into every rebuild, and a leaked key would otherwise be
 * permanent. */
export function redactBotAuthored<T extends Omit<Message, "id" | "at"> & { at?: number }>(message: T): T {
  message = redactToolMessage(message);
  // A peer message lands in the recipient's transcript as role "user", so the
  // presence of `from`, not the role, decides who authored it. Test presence
  // rather than a truthy botId: this predicate must never fail open.
  if (message.role !== "bot" && !message.from) return message;
  const out = { ...message };
  if (typeof out.text === "string") out.text = redactSecretsInText(out.text);
  // an absent field is never valid, and the schema check was most of a long chat's frame build
  const compaction = out.compaction === undefined ? undefined : readContextCompaction({ value: out.compaction });
  if (compaction?.status === "valid") {
    out.compaction = { ...compaction.value, summary: redactSecretsInText(compaction.value.summary) };
  }
  if (out.tool) {
    out.tool = {
      ...out.tool,
      ...(typeof out.tool.name === "string" ? { name: redactSecretsInText(out.tool.name) } : {}),
      // Spoken lines are derived from the raw tool title (item.started).
      // Scrub them too — the bus no longer pre-redacts titles, and hydrate
      // / voice read this field from disk, not from the live SSE frame.
      ...(typeof out.tool.spoken === "string" ? { spoken: redactSecretsInText(out.tool.spoken) } : {}),
      ...(typeof out.tool.summary === "string" ? { summary: redactSecretsInText(out.tool.summary) } : {}),
    };
  }
  if (out.routineRun) {
    const routineRun = { ...out.routineRun };
    routineRun.routineName = redactSecretsInText(routineRun.routineName);
    if (routineRun.instruction) routineRun.instruction = redactSecretsInText(routineRun.instruction);
    if (routineRun.summary) routineRun.summary = redactSecretsInText(routineRun.summary);
    if (routineRun.error) routineRun.error = redactSecretsInText(routineRun.error);
    out.routineRun = routineRun;
  }
  if (out.verify) out.verify = redactVerifyCard(out.verify);
  if (out.card) {
    const card = { ...out.card } as OptionCardData & { summary?: string };
    card.title = redactSecretsInText(card.title);
    if (typeof card.subtitle === "string") card.subtitle = redactSecretsInText(card.subtitle);
    if (typeof card.full === "string") card.full = redactSecretsInText(card.full);
    if (typeof card.summary === "string") card.summary = redactSecretsInText(card.summary);
    if (typeof card.held === "string") card.held = redactSecretsInText(card.held);
    // `options` carry the model's own ask_user choices; `tool` its name for
    // them. The grant "always allow" matches on card.allowKey, not on these.
    if (typeof card.tool === "string") card.tool = redactSecretsInText(card.tool);
    if (Array.isArray(card.options)) card.options = card.options.map(redactSecretsInText);
    if (Array.isArray(card.details)) card.details = card.details.map(redactSecretsInText);
    // Routine definitions are executable bot-authored text stored behind the
    // visible summary. Scrub the durable payload too so nesting it on a card
    // cannot bypass the transcript's secret-redaction boundary.
    if (card.routineRequest) {
      const operation = card.routineRequest.operation;
      card.routineRequest = {
        ...card.routineRequest,
        operation: operation.action === "create"
          ? {
              ...operation,
              routine: {
                ...operation.routine,
                name: redactSecretsInText(operation.routine.name),
                instructions: redactSecretsInText(operation.routine.instructions),
              },
            }
          : operation.action === "update"
            ? {
                ...operation,
                changes: {
                  ...operation.changes,
                  ...(typeof operation.changes.name === "string"
                    ? { name: redactSecretsInText(operation.changes.name) }
                    : {}),
                  ...(typeof operation.changes.instructions === "string"
                    ? { instructions: redactSecretsInText(operation.changes.instructions) }
                    : {}),
                },
              }
            : { ...operation },
      };
    }
    out.card = card;
  }
  if (out.connector) {
    out.connector = {
      ...out.connector,
      label: redactSecretsInText(out.connector.label),
      description: redactSecretsInText(out.connector.description),
      error: out.connector.error ? redactSecretsInText(out.connector.error) : undefined,
    };
  }
  if (out.secret) {
    out.secret = {
      ...out.secret,
      label: redactSecretsInText(out.secret.label),
      description: redactSecretsInText(out.secret.description),
      error: out.secret.error ? redactSecretsInText(out.secret.error) : undefined,
    };
  }
  return out;
}

/** What changed, emitted by the store itself right after each write. The
 * server maps these onto its SSE frames in ONE place, so no mutation path
 * can persist without the app hearing about it — the two-write-paths bug
 * (persist without emit → UI drifts; emit without persist → a restart
 * loses what the user just watched) is closed by construction. Bot and
 * group changes carry only the id: the wire shape (cursor stripping) is
 * the caller's business. */
export type BotActivity = "working" | "waiting-on-you" | "idle" | "no-signal" | "dead";
/** The states in which the bot cannot take a new message. */
const ACTIVITY_BUSY: ReadonlySet<BotActivity> = new Set(["working", "waiting-on-you", "no-signal"]);

/** Store.rowMark: a loaded thread's row count, or an unloaded one's newest stored rowid. */
export type RowMark = { count: number } | { after: number };

interface SyncTaskUpdate {
  metadata?: Pick<TaskRecord, "title" | "createdAt">;
  moved: boolean;
  mail: string[];
  restoredMail?: string[];
}

type ShowHistory = (threadId: string) => void | Promise<void>;

export type StoreChange =
  | { type: "message"; threadId: string; message: Message; imported?: true; branched?: true; beside?: true }
  | { type: "message.patch"; threadId: string; message: Message; imported?: true; moved?: true }
  | { type: "thread"; threadId: string; activeLeafId: string }
  | { type: "thread.deleted"; threadId: string }
  | { type: "task.packet"; threadId: string }
  | { type: "bot"; botId: string; switched?: true }
  | { type: "bot.deleted"; botId: string }
  | { type: "bots.order"; botIds: string[] }
  | { type: "groups.order"; groupIds: string[] }
  | { type: "group"; groupId: string }
  | { type: "group.deleted"; groupId: string; hosted?: true };

/** What a task is called before its first message names it. */
export const UNTITLED_TASK = "New task";

/** A task's name, taken from the first thing you asked it to do. */
export function titleFromMessage(text: string): string {
  const line = withoutTags(text).trim().split("\n")[0]!.trim();
  return line.length > 48 ? `${line.slice(0, 47)}…` : line || UNTITLED_TASK;
}

export interface BotRecord {
  id: string;
  /** the ACTIVE task's thread — everything that runs a turn reads this */
  threadId: ThreadId;
  /** every task this bot has, newest first */
  tasks?: TaskRecord[];
  name: string;
  title: string;
  description: string;
  notifications: boolean;
  color: MausColor;
  mascotExpression?: MausExpression | null;
  /** A legacy recolorable face or a fixed built-in pack icon. */
  mascotStyle?: BotAvatarChoice;
  /** App-owned attachment served as this bot's custom profile image. */
  avatarUrl?: string;
  /** Mascot, or the crop applied to avatarUrl. */
  avatarCrop?: BotAvatarCrop;
  unread: boolean;
  /** When unread last cleared; rows count replies after it. */
  readAt?: number;
  unreadFromId?: string;
  /** The last line when the person marked the chat unread, "" in an empty one. */
  unreadAfterId?: string;
  readThrough?: string | null;
  modelSelection: ModelSelection;
  /** Picked mid-reply; becomes modelSelection when the bot goes idle. */
  pendingModelSelection?: ModelSelection;
  /** Skip user skills, plugins and plugin MCP servers at startup. Off unless on. */
  leanStartup?: boolean;
  hooks?: BotHooks;
  /** provider-native continuation per instance (e.g. claude session id) */
  resumeCursors: Record<string, unknown>;
  /** which computer the bot acts on: its cloud box, Local VM, this machine
   * (local CUA), or none. Unset = auto (box when it exists, else local when
   * available). Packaged Windows first-run defaults to off so chat does not
   * require a container runtime. */
  computer?: "cloud" | "vm" | "local" | "off";
  /** Which cloud computer backs `computer: "cloud"`; absent means Box. */
  cloudBackend?: CloudBackend;
  /** Auto mode may prepare/start this bot's managed VPS container. Off by
   * default because starting remote infrastructure is an external action. */
  autoStartVps?: boolean;
  /** where NEW tasks run their shell tools; each task pins its own copy
   * on its first turn (TaskRecord.cwd). Absent = resolve from chat, then
   * last remembered project, then the private bot workspace. */
  cwd?: string;
  /** The notes file a teacher bot keeps current; adds one prompt line when set. */
  projectNotes?: string;
  /** Soft last project resolved from chat when this bot had no pin.
   * Not a pin and not Settings — an explicit `cwd` still wins.
   * Cleared when chat rules that folder out, and when Settings Clear
   * drops the pin so the next task is the private workspace. */
  lastProjectCwd?: string;
  /** GitHub repos of the bot's pane origin remotes, where a bare "PR n" is looked up when the folder is not a repo. */
  knownRepos?: string[];
  /** When Settings Clear last dropped the folder. Chat lines from before it
   * are spent: no later turn may re-derive the cleared folder from them. */
  projectFolderClearedAt?: number;
  projectFolderClearedThrough?: Record<string, string | { id: string; at: number }>;
  /** Auto mode: the bot approves its own tool permissions and keeps
   * working instead of stopping to ask. Questions it asks YOU still come
   * through, and a short list of destructive commands still stops it. */
  autoApprove?: boolean;
  /** Optional model review of otherwise undecided, attended approval cards.
   * Unknown persisted values are treated as off by the review boundary. */
  autoReview?: "off" | "shadow" | "enforce";
  /** Tools this bot may always use without asking, even outside auto mode
   * (set by "Always allow" on an approval card). */
  alwaysAllow?: string[];
  /** Speak this bot's replies aloud as they settle, without being asked.
   * Off by default: a hosted voice costs money per character, so speaking
   * is something you turn on, never something that happens to you. */
  speakReplies?: boolean;
  /** This bot's own voice id, so a room of bots doesn't sound like one
   * person. Falls back to the app-wide voice in config. */
  voice?: string;
  call?: CallPrefs;
  /** true after an edit/branch-switch rewound the visible conversation:
   * provider sessions still hold the abandoned branch, so the next turn
   * must start fresh (drop cursors) and replay the surviving path. */
  rewound?: boolean;
  pinned?: boolean;
  hidden?: boolean;
  /** Optional labeled divider used to organize this bot in the sidebar. */
  section?: string;
  /** the one message pinned to the top of this bot's active thread; a pin
   * that no longer resolves (branch switched away, deleted) renders nothing */
  pinnedMessageId?: string;
  /** The coordinator for this bot's sidebar section. The store enforces
   * at most one Chief per section (including the unsectioned area). */
  chiefOfStaff?: boolean;
  /** Pause for human approval before this bot talks to a peer (ask_bot,
   * delegate_bot). Off by default: a chief-of-staff-style bot is most
   * useful when it can coordinate without nagging. */
  approvePeerComms?: boolean;
  /** Background notes from chat into MEMORY.md. Unset follows features.memoryNotes. */
  memoryNotes?: boolean;
  /** Whether this bot may use the workspace's connected apps (Composio).
   * Unset/true = allowed (the user configured the key deliberately);
   * false = this bot never receives the connection. Imported team members
   * start false — a shared persona must not reach the user's Gmail on
   * turn one. */
  composio?: boolean;
  /** Legacy browser profile still echoed to existing clients. */
  browserProfile?: string;
  /** Allow this bot's provider to read its own Orbit terminal screen. */
  shareTerminalWithChat?: boolean;
  /** Local pause until the next user message; worker reports remain in the thread. */
  paneWakePaused?: boolean;
  /** Public, package-authored playbooks installed for this bot. They carry
   * process guidance only—never executable code, credentials, or grants. */
  playbooks?: InstalledPlaybook[];
  /** Listing provenance and connector intent retained for package details
   * and future re-export. It never means the apps are authorized. */
  installedPackage?: InstalledPackageMetadata;
  /** Derived from `activity` — kept so the 200+ readers across the app and
   * tests keep working unchanged. Write through setActivity(), never here. */
  busy?: boolean;
  /** What the bot is doing right now, as the harness sees it. `busy` alone
   * could not tell working from waiting-on-you from a stalled engine.
   * Transient like busy: reset to idle on load. */
  activity?: BotActivity;
  /** Exact 1:1 task owned by a busy turn, persisted only for crash recovery. */
  activeThreadId?: ThreadId;
  createdAt: number;
}

export interface InstalledPlaybook {
  key: string;
  name: string;
  summary: string;
  triggers: string[];
  instructions: string;
}

interface InstalledPackageMetadata {
  id: string;
  name: string;
  release: string;
  requiredApps: Array<{ slug: string; label: string; reason: string; optional?: boolean }>;
}

const BOTS_FILE = join(DATA_DIR, "bots.json");
const GROUPS_FILE = join(DATA_DIR, "groups.json");
const fileMissing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const messagesFile = (threadId: string) => join(DATA_DIR, `messages-${threadId}.json`);

/** Only edits since startup belong over a list that was locked then. */
function resumeList<T extends { id?: string; threadId: string; resumeCursors?: BotRecord["resumeCursors"] }>(before: T[], live: T[], saved: T[]) {
  const key = (row: T) => row.id ?? row.threadId;
  const original = new Map(before.map((row) => [key(row), row]));
  const current = new Map(live.map((row) => [key(row), row]));
  const rows = live.filter((row) => !original.has(key(row)));
  const reordered = !isDeepStrictEqual([...original.keys()].filter((id) => current.has(id)), [...current.keys()].filter((id) => original.has(id)));
  for (const row of saved) {
    const old = original.get(key(row));
    const edit = current.get(key(row));
    if (!old) {
      if (!edit) rows.push(row);
    } else if (edit) {
      if (old.threadId === edit.threadId && old.resumeCursors && edit.resumeCursors && row.resumeCursors) {
        resumeFields(old.resumeCursors, edit.resumeCursors, row.resumeCursors);
      }
      resumeFields(old, edit, row, old.threadId !== edit.threadId);
      rows.push(edit);
    }
  }
  if (reordered) {
    const order = new Map(live.map((row, index) => [key(row), index]));
    rows.sort((a, b) => (order.get(key(a)) ?? -1) - (order.get(key(b)) ?? -1));
  }
  live.splice(0, live.length, ...rows);
}

function resumeFields<T extends object>(before: T, live: T, saved: T, switched = false) {
  for (const field in { ...before, ...saved }) {
    if (switched && (field === "resumeCursors" || field === "pinnedCwd" || field === "pinnedMessageId")) continue;
    const prior = before[field];
    const value = live[field];
    const hidden = saved[field];
    if (field === "tasks" && Array.isArray(prior) && Array.isArray(value) && Array.isArray(hidden)) {
      resumeList(prior, value, hidden);
    } else if (isDeepStrictEqual(prior, value)) {
      const descriptor = Object.getOwnPropertyDescriptor(saved, field);
      if (descriptor) Object.defineProperty(live, field, descriptor);
      else Reflect.deleteProperty(live, field);
    }
  }
}

/** Sections are persisted as display labels, so exact trimmed labels are
 * their identity. Missing/blank means the unsectioned (General) team. */
export const sectionKey = (section?: string | null): string => section?.trim() || "";

/** Every visible bot but `self`, its own section first. */
export function agentRoster<T extends { id: string; hidden?: boolean; section?: string }>(bots: T[], self: T): T[] {
  const peers = bots.filter((bot) => bot.id !== self.id && !bot.hidden);
  const home = (bot: T) => sectionKey(bot.section) === sectionKey(self.section);
  return [...peers.filter(home), ...peers.filter((bot) => !home(bot))];
}


/** Normalize persisted or API-provided routing. Old rooms did not have this
 * field; giving them their first member as lead fixes the old silent-send
 * behavior without making every prompt fan out to every model. */
export function normalizeGroupDefaultResponder(
  value: unknown,
  memberIds: string[],
  dm = false,
): GroupDefaultResponder {
  if (dm) return { kind: "mentions" };
  const ids = Array.isArray(memberIds) ? memberIds.filter((id): id is string => typeof id === "string") : [];
  if (value && typeof value === "object") {
    const candidate = value as { kind?: unknown; botId?: unknown };
    if (candidate.kind === "everyone") return { kind: "everyone" };
    if (candidate.kind === "mentions") return { kind: "mentions" };
    if (
      candidate.kind === "member" &&
      typeof candidate.botId === "string" &&
      ids.includes(candidate.botId)
    ) {
      return { kind: "member", botId: candidate.botId };
    }
  }
  if (ids.length === 0) return { kind: "mentions" };
  return { kind: "member", botId: ids[0]! };
}

function isValidGroupEntry(row: unknown): row is GroupRecord {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const g = row as Record<string, unknown>;
  if (typeof g.id !== "string" || !g.id || typeof g.threadId !== "string" || !g.threadId) return false;
  if (!Array.isArray(g.memberIds) || !g.memberIds.every((id) => typeof id === "string")) return false;
  if (g.tasks !== undefined && (!Array.isArray(g.tasks) || !g.tasks.every((t) => Boolean(t) && typeof t === "object" && typeof (t as { threadId?: unknown }).threadId === "string"))) return false;
  return true;
}


const workerEvent = rowKind((row: Message) => row.kind === "launch" || !!row.workerPermission ||
  (row.kind === "note" && !!row.workerSessionId && (row.queuedReport?.turnEnded || /(?:DONE|FAIL|BLOCKED) /.test(row.text ?? ""))));

const isQuickRow = rowKind((row: Message) => Boolean(row.quick));
const isOptionsRow = rowKind((row: Message) => row.kind === "options");
const checkedSummaries = new WeakSet<readonly Message[]>();
function latestSummary(path: readonly Message[]) {
  const at = pathPlaces(path, isCompactionRow).at(-1);
  return at === undefined ? undefined : path[at];
}

const copiedValues = (row: Message) => {
  if (row.kind !== "compaction") return false;
  const read = rowCompaction(row);
  return read.status === "valid" && read.value.summary.includes(TYPED_VALUES_HEADER);
};

// rows come and go, so a kept place counts only while its row is there
function rowPlace(rows: readonly Message[], id: string): number | undefined {
  const index = rowPlaces.get(rows);
  const at = index?.places.get(id);
  if (at !== undefined && rows[at]?.id === id) return at;
  if (!index || index.length !== rows.length || at !== undefined) {
    // One moved block needs just its last row. Only repeated jumps pay for an index.
    const found = rows.findLastIndex((row) => row.id === id);
    if (found < 0) return undefined;
    rowPlaces.set(rows, { places: new Map([[id, found]]), length: rows.length, first: 0, last: rows.length - 1 });
    return found;
  }
  while (index.first <= index.last) {
    const first = index.first++;
    const last = index.last--;
    index.places.set(rows[last]!.id, last);
    index.places.set(rows[first]!.id, first);
    if (rows[last]!.id === id) return last;
    if (rows[first]!.id === id) return first;
  }
  return undefined;
}

/** Root-to-leaf rows by parent links. A row's id is unique in its chat (the table's key). */
function walkPath(messages: readonly Message[], leafId: string | null, kept = false): Message[] {
  const runs = pathRuns(messages, messages.findLastIndex((row) => row.id === leafId));
  const path = runs.length ? messages.slice(...runs[0]!) : [];
  for (const [from, to] of runs.slice(1)) for (let at = from; at < to; at++) path.push(messages[at]!);
  if (kept) carryPlaces(messages, Object.freeze(path), runs);
  workerEventsByPath.set(path, pathRows(path, workerEvent));
  return path;
}

// Routes keep references to these records across a save, so restore the same objects.
function saveChanges(records: object[], change: () => void, retained?: () => boolean) {
  const before = records.map(row => ({ ...row }));
  try {
    change();
  } catch (error) {
    if (retained?.()) throw error;
    records.forEach((row, index) => {
      const saved = before[index]!;
      for (const key of Object.keys(row)) if (!Object.hasOwn(saved, key)) Reflect.deleteProperty(row, key);
      Object.assign(row, saved);
    });
    throw error;
  }
}

export class Store {
  bots: BotRecord[] = [];
  /** "missing" is a lost file; "unreadable" is there but did not load, so it may still hold good bots. */
  botsFile: "loaded" | "missing" | "unreadable" = "loaded";
  groups: GroupRecord[] = [];
  /** A removed lead and the fallback that replaced it; adding it back while that fallback stands restores it. */
  private removedLeads = new Map<string, { botId: string; fallback: GroupDefaultResponder }>();
  groupsFile: "loaded" | "missing" | "unreadable" = "loaded";
  readonly trash = new TrashList();
  /** Lists that were there but did not load; the first save waits for a copy of each. */
  private unloaded = new Set<string>();
  /** Lists with damaged entries dropped at load; startup writes the clean list after keeping the damaged file aside. */
  private repaired = new Set<string>();
  private blocked = new Map<string, string | undefined>();
  /** Rows of pending_sync_tasks whose change is in `bots` and waits for the next saved list. */
  private recoveredTasks: number[] = [];
  private threads: ThreadCache;
  private restoring = new Set<string>();
  /** Chats a find or jump answered from disk, where the old ones loaded them, with the head that load held: it stays until a head is stored. */
  private foundOnDisk = new Map<string, string | null>();
  /** Threads a driver still owns after Stop marked its bot idle; the cache keeps them. */
  private heldThreads: () => Iterable<string> = () => [];
  /** Crash marks a start could not write because the record would not read; each is written at that thread's next read. */
  private crashMarks = new Map<string, { botId: string; turnsAtWrite: number }>();
  private failedTaskReads = new FailedTaskReads();
  private taskPackets = new Map<string, TaskResumePacket | null>();
  /** Answered lines still open, oldest first, each with the bot that is next on it; `marked` while the record on disk says crash for them, `cut` once it names more than one, `prior` the record from before them. */
  private owed = new Map<string, { lines: Map<string, string>; marked: boolean; cut: boolean; prior: TaskResumePacket | null; withdrawn?: TaskResumePacket }>();
  private readonly stagedPackets = new WeakMap<TaskResumePacket, TaskResumePacket>();
  private defaultSelection: () => ModelSelection;
  private listeners = new Set<(change: StoreChange, history?: string) => void>();
  private histories = new Map<string, { depth: number; pending: Set<ShowHistory> }>();
  private followed = new WeakMap<BotRecord, { first: string; threadId: string }>();
  private writeListeners = new Set<(threadId: string) => void>();
  private syncWrite?: (threadId: string, mutations: SyncMutation[], write: () => void) => void;
  private syncImport = false;
  private coalesce: boolean;
  private botChanges = this.listChanges(BOTS_FILE);
  private groupChanges = this.listChanges(GROUPS_FILE);
  private botsSave = coalescedSave((background) => {
    this.saveList(BOTS_FILE, background === true ? "turn" : background);
    this.pruneSessionSystems();
  });

  constructor(defaultSelection: () => ModelSelection, opts: { coalesceSaves?: boolean; threadCacheChars?: number } = {}) {
    this.threads = new ThreadCache(opts.threadCacheChars ?? THREAD_CACHE_CHARS, () => this.busyThreads());
    this.defaultSelection = defaultSelection;
    this.coalesce = opts.coalesceSaves === true;
    mkdirSync(DATA_DIR, { recursive: true });
    this.bots = this.loadList(BOTS_FILE);
    this.groups = this.loadList(GROUPS_FILE);
    const { botsMigrated, groupsMigrated, crashedTaskThreads } = this.prepareLists(this.bots, this.groups);
    if (groupsMigrated || this.repaired.delete(GROUPS_FILE)) this.saveMigration(GROUPS_FILE);
    this.finishStartup(botsMigrated, crashedTaskThreads);
  }

  private prepareLists(bots: BotRecord[], groups: GroupRecord[]) {
    // busy never survives a restart - no turn does either.
    let botsMigrated = false;
    const crashedTaskThreads = new Map<string, string | null>();
    const chiefSectionsSeen = new Set<string>();
    let groupsMigrated = false;
    for (const b of bots) {
      // transient state never survives a restart — and if a previous
      // process died mid-turn, bots.json still says busy/working; persist
      // the reset so the next load does not read it again
      if (b.busy || (b.activity !== undefined && b.activity !== "idle")) botsMigrated = true;
      if (b.busy || (b.activity !== undefined && ACTIVITY_BUSY.has(b.activity))) {
        crashedTaskThreads.set(b.id, b.activeThreadId ?? null);
      }
      b.busy = false;
      b.activity = "idle";
      if (applyPendingModel(b)) botsMigrated = true;
      if (b.activeThreadId !== undefined) {
        delete b.activeThreadId;
        botsMigrated = true;
      }
      if (b.cloudBackend !== undefined && b.cloudBackend !== "box" && b.cloudBackend !== "vps") {
        delete b.cloudBackend;
        botsMigrated = true;
      }
      if (b.autoStartVps !== undefined && b.autoStartVps !== true && b.autoStartVps !== false) {
        delete b.autoStartVps;
        botsMigrated = true;
      }
      const avatar = botAvatarProfile(b);
      if (b.avatarUrl !== undefined && avatar.avatarUrl !== b.avatarUrl) {
        delete b.avatarUrl;
        botsMigrated = true;
      }
      if (b.avatarCrop !== undefined && avatar.avatarCrop !== b.avatarCrop) {
        delete b.avatarCrop;
        botsMigrated = true;
      }
      if (b.mascotStyle !== undefined && !botAvatarChoiceSchema.safeParse(b.mascotStyle).success) {
        delete b.mascotStyle;
        botsMigrated = true;
      }
      if (b.projectNotes !== undefined) {
        const notes = validateProjectNotes(b.projectNotes);
        if (!notes.ok || notes.path !== b.projectNotes) {
          if (notes.ok && notes.path) b.projectNotes = notes.path;
          else delete b.projectNotes;
          botsMigrated = true;
        }
      }
    }
    for (const b of bots) {
      if (!b.chiefOfStaff) continue;
      const key = sectionKey(b.section);
      if (!chiefSectionsSeen.has(key)) {
        chiefSectionsSeen.add(key);
        if (b.hidden) {
          b.hidden = false;
          botsMigrated = true;
        }
        continue;
      }
      b.chiefOfStaff = false;
      botsMigrated = true;
    }
    // Peer grants originally used mutable display names (ask_bot:@Helper).
    // Convert only when exactly one bot has that name; ambiguous legacy
    // entries remain inert rather than granting access to the wrong bot.
    for (const b of bots) {
      if (!Array.isArray(b.alwaysAllow) || !b.alwaysAllow.length) continue;
      let changed = false;
      const migrated = b.alwaysAllow.filter((key): key is string => typeof key === "string").map((key) => {
        const match = key.match(/^(ask_bot|delegate_bot):@(.+)$/);
        if (!match) return key;
        const candidates = bots.filter((candidate) => candidate.name === match[2]);
        if (candidates.length !== 1) return key;
        changed = true;
        return peerAllowKey(match[1] as PeerAction, candidates[0]!.id);
      });
      if (changed) {
        b.alwaysAllow = [...new Set(migrated)];
        botsMigrated = true;
      }
    }
    for (const g of groups) {
      g.busyBotId = null;
      // a pin from before the cap would ride every room state push
      if (typeof g.notice?.text === "string" && noticeText(g.notice.text) !== g.notice.text) {
        g.notice.text = noticeText(g.notice.text);
        groupsMigrated = true;
      }
      // a room saved before it had a pick answers as everyone
      const normalized = normalizeGroupDefaultResponder(g.defaultResponder ?? { kind: "everyone" }, g.memberIds, Boolean(g.dm));
      if (JSON.stringify(normalized) !== JSON.stringify(g.defaultResponder)) groupsMigrated = true;
      g.defaultResponder = normalized;
      // Bot-to-bot channels intentionally remain one canonical thread.
      if (g.dm) {
        if (g.tasks !== undefined) {
          delete g.tasks;
          groupsMigrated = true;
        }
        continue;
      }
      if (!g.tasks?.length) {
        const initialTask: GroupTaskRecord = {
          threadId: g.threadId,
          title: this.firstUserLine(g.threadId) ?? UNTITLED_TASK,
          createdAt: g.createdAt,
        };
        if (g.pinnedCwd !== undefined) initialTask.pinnedCwd = g.pinnedCwd;
        if (g.pinnedMessageId) initialTask.pinnedMessageId = g.pinnedMessageId;
        g.tasks = [initialTask];
        groupsMigrated = true;
      }
      // Repair a malformed/stale active pointer conservatively. Every task
      // transcript is retained; the newest known task becomes active.
      let active = g.tasks.find((task) => task.threadId === g.threadId);
      if (!active) {
        active = g.tasks[0]!;
        g.threadId = active.threadId;
        groupsMigrated = true;
      }
      g.pinnedCwd = active.pinnedCwd;
      g.pinnedMessageId = active.pinnedMessageId;
    }
    // bots saved before tasks existed have one endless thread; adopt it as
    // their first task so nothing is lost and nothing special-cases it
    for (const b of bots) {
      if (b.tasks?.length) {
        // Another save may have recorded a placeholder while the old file was unreadable.
        const task = b.tasks.find(t => t.threadId === b.threadId);
        if (task?.title === UNTITLED_TASK && this.oldFileWaits(b.threadId)) {
          const title = this.firstUserLine(b.threadId);
          if (title) {
            task.title = title;
            botsMigrated = true;
          }
        }
        continue;
      }
      const title = this.firstUserLine(b.threadId);
      if (title || !this.oldFileWaits(b.threadId)) botsMigrated = true;
      b.tasks = [{ threadId: b.threadId, title: title ?? UNTITLED_TASK, createdAt: b.createdAt, resumeCursors: b.resumeCursors ?? {} }];
    }
    return { botsMigrated, groupsMigrated, crashedTaskThreads };
  }

  private recoverSyncTasks() {
    // A crash after the message commit can leave bots.json one page behind.
    if (existsSync(mdb.messageDbFile())) {
      for (const row of mdb.messageDatabase().prepare("SELECT * FROM pending_sync_tasks ORDER BY id").all()) {
        if (this.recoveredTasks.includes(Number(row.id))) continue;
        const bot = this.bot(String(row.bot));
        if (bot) this.saveSyncTask(bot, String(row.thread), JSON.parse(String(row.update_json)), Number(row.id), true);
      }
    }
  }

  private finishStartup(botsMigrated: boolean, crashedTaskThreads: Map<string, string | null>) {
    this.recoverSyncTasks();
    if (botsMigrated || this.recoveredTasks.length) this.saveMigration(BOTS_FILE);
    // Search reads SQLite directly, so migrate every known legacy transcript
    // at startup rather than waiting until the user happens to open it. Only
    // pending JSON files are touched; already-migrated threads stay lazy.
    const knownThreads = new Set([
      ...this.bots.flatMap((b) => [b.threadId, ...(b.tasks ?? []).map((task) => task.threadId)]),
      ...this.groups.flatMap((group) => [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]),
    ]);
    for (const threadId of knownThreads) {
      const legacyFile = messagesFile(threadId);
      if (!existsSync(legacyFile)) continue;
      mdb.readThread(threadId, legacyFile);
      if (this.oldFileWaits(threadId)) console.warn(`store: ${legacyFile} does not read; its chat waits for it`);
    }
    this.markCrashedTasks(crashedTaskThreads);
  }

  private markCrashedTasks(crashedTaskThreads: Map<string, string | null>) {
    for (const [botId, threadId] of crashedTaskThreads) {
      const target = this.crashRecoveryTarget(botId, threadId);
      if (!target) continue;
      try {
        this.markCrash(botId, target.threadId, target.turnsAtWrite);
      } catch (error) {
        // one record that will not read must neither stop the start nor lose its mark
        console.error(`task state: crash mark for ${target.threadId} waits for its record to read`, error);
        this.crashMarks.set(target.threadId, { botId, turnsAtWrite: target.turnsAtWrite });
      }
    }
  }

  /** The finished reply to a private chat's open instruction, saved right before a crash kept the record from saying so. */
  private privateAnswer({ threadId, instructionId, settledInstructionId }: Pick<TaskResumePacket, "threadId" | "instructionId" | "settledInstructionId">): Message | undefined {
    if (!instructionId || instructionId === settledInstructionId || this.groupByThread(threadId)) return undefined;
    // a line steered in after them is still open
    const row = this.findLastOnPath(threadId, (m) => m.id === instructionId || m.lastWords === instructionId || (m.role === "user" && m.steered === true));
    return row?.lastWords ? row : undefined;
  }

  private markCrash(botId: string, threadId: string, turnsAtWrite: number): void {
    const existing = this.taskPacket(threadId);
    if (existing) {
      const answer = this.privateAnswer(existing);
      if (answer && !stoppedSince(existing, answer.at)) {
        this.writeTaskPacket(recordTaskCompletion(existing, { ok: true, reply: answer.text ?? "", messageId: answer.id, now: answer.at, turnsAtWrite }));
        return;
      }
      // a room packet names the line's first responder; Continue has to run the member that was cut off
      this.writeTaskPacket({ ...existing, botId, flushReason: "crash" });
      return;
    }
    const instruction = this.lastInstruction(threadId);
    if (instruction && this.privateAnswer({ threadId, instructionId: instruction.messageId })) return;
    const seeded = packetAfterInterruption(null, "crash", {
      now: Date.now(),
      turnsAtWrite,
    }, instruction
      ? {
        botId,
        threadId,
        text: instruction.text,
        messageId: instruction.messageId,
        now: instruction.at,
        turnsAtWrite,
      }
      : null);
    if (seeded) this.writeTaskPacket(seeded);
  }

  private listChanges(file: string) {
    return coalescedSave((background) => {
      if (this.blocked.has(file)) {
        this.checkList(file);
        if (!this.unloaded.has(file)) stageList(file, this.listJson(file));
      }
      if (background && file === BOTS_FILE && this.recoveredTasks.length) {
        return flushList(file, background === "publish", () => this.finishRecovery(file));
      }
      if (background === "publish") return flushList(file, true);
      if (background) return flushList(file);
      commitList(file);
      this.finishRecovery(file);
    });
  }

  /** A list's good rows; `lost` when another one did not read. */
  private readRows<T>(file: string, json: string): { rows: T[]; lost: boolean } {
    const { rows, whole } = readableRows(json);
    const good = rows.filter(file === BOTS_FILE ? isListRow : isValidGroupEntry) as (T & { section?: unknown })[];
    const lost = !whole || good.length < rows.length;
    const mend = good.filter((row) => row.section != null && typeof row.section !== "string");
    for (const row of mend) delete row.section;
    if (lost || mend.length) this.unloaded.add(file);
    else this.unloaded.delete(file);
    return { rows: good, lost };
  }

  private loadList<T>(file: string): T[] {
    const changes = file === BOTS_FILE ? this.botChanges : this.groupChanges;
    const pending = recoverList(file, changes.failed);
    let json;
    try {
      json = pending ?? readFileSync(file, "utf8");
      const { rows, lost } = this.readRows<T>(file, json);
      if (lost) {
        if (file === BOTS_FILE) this.botsFile = "unreadable";
        else if (rows.length) this.repaired.add(file);
        else this.groupsFile = "unreadable";
      }
      if (this.unloaded.has(file)) {
        try {
          keepDamaged(file);
        } catch {
          // A full disk must not stop the start; the first save asks for the copy again.
        }
      }
      return rows;
    } catch (error) {
      const state = fileMissing(error) ? "missing" : "unreadable";
      if (file === BOTS_FILE) this.botsFile = state;
      else this.groupsFile = state;
      if (state === "unreadable" && !changes.pending) changes.failed(error instanceof Error ? error : new Error(String(error)));
      return [];
    } finally {
      if (changes.pending) {
        this.blocked.set(file, json);
        // Cleanup cannot infer deletion from a list that may still be missing rows.
        if (pending === undefined) {
          if (file === BOTS_FILE) this.botsFile = "unreadable";
          else this.groupsFile = "unreadable";
        }
      }
    }
  }

  private checkList(file: string) {
    if (!this.blocked.has(file)) return;
    const before = this.blocked.get(file);
    const saved = latestList(file);
    if (saved !== before) {
      const prior = before && !this.unloaded.has(file) ? JSON.parse(before) : [];
      const { rows } = this.readRows<any>(file, saved ?? "[]");
      if (file === BOTS_FILE) {
        this.prepareLists(prior, []);
        const { crashedTaskThreads } = this.prepareLists(rows, []);
        resumeList(prior, this.bots, rows);
        this.recoverSyncTasks();
        this.markCrashedTasks(crashedTaskThreads);
      } else {
        this.prepareLists([], prior);
        this.prepareLists([], rows);
        resumeList(prior, this.groups, rows);
      }
    }
    if (!this.unloaded.has(file)) {
      if (file === BOTS_FILE) this.botsFile = "loaded";
      else this.groupsFile = "loaded";
    }
    this.blocked.delete(file);
  }

  private saveMigration(file: string) {
    if (this.blocked.has(file)) return;
    try {
      if (file === BOTS_FILE) this.saveBots();
      else this.saveGroups();
    } catch (error) {
      (file === BOTS_FILE ? this.botChanges : this.groupChanges).failed(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private listJson(file: string) {
    return JSON.stringify(file === BOTS_FILE ? this.bots : this.groups.map(({ busyBotId: _busyBotId, ...g }) => g), null, 2);
  }

  private saveList(file: string, stage: boolean | "turn" | "publish" = false) {
    this.checkList(file);
    if (this.unloaded.has(file)) {
      keepDamaged(file);
      this.unloaded.delete(file);
    }
    const json = this.listJson(file);
    const changes = file === BOTS_FILE ? this.botChanges : this.groupChanges;
    if (stage || changes.pending) {
      // A newer save replaces the recovery file first, so a restart can never restore an earlier change over it.
      stageList(file, json, false);
      if (stage === "publish") {
        try {
          changes.publish();
        } catch (error) {
          // The recovery file holds the removal, so a list another program keeps only delays it.
          changes.failed(error);
        }
      } else if (stage === "turn") changes.start();
      else if (stage) changes.soon();
      else changes.now();
    } else {
      writeFileAtomic(file, json, { mode: 0o600 });
      this.finishRecovery(file);
    }
  }

  private finishRecovery(file: string) {
    if (file === BOTS_FILE && this.recoveredTasks.length) {
      mdb.messageDatabase().prepare("DELETE FROM pending_sync_tasks WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(this.recoveredTasks));
      this.recoveredTasks = [];
    }
  }

  saveBots() {
    this.botsSave.now();
  }

  private replaceBots(bots: BotRecord[], added?: TaskRecord) {
    const before = this.bots;
    this.bots = bots;
    try {
      if (added) this.persistTask(added);
      this.saveBots();
    } catch (error) {
      this.bots = before;
      throw error;
    }
  }

  /** Turn and send bookkeeping: one write per tick, after the reply's frames leave. A crash loses at most that tick. */
  private saveBotsSoon() {
    if (this.coalesce) this.botsSave.soon();
    else this.botsSave.now();
  }

  flushSaves() {
    this.botsSave.flush();
    this.botChanges.flush();
    this.groupChanges.flush();
  }

  /** A dropped resume cursor takes its session's system text with it. */
  private pruneSessionSystems() {
    let files: string[];
    try {
      files = readdirSync(SESSION_SYSTEM_DIR);
    } catch {
      return;
    }
    // a trash list that did not load may still name sessions a restore needs
    if (this.trash.unreadable || this.botsFile === "unreadable") return;
    const live = new Set<string>();
    for (const bot of [...this.bots, ...this.trash.entries.map((entry) => entry.record)]) {
      for (const cursors of [bot.resumeCursors, ...(bot.tasks ?? []).map((task) => task.resumeCursors)]) {
        for (const [instanceId, cursor] of Object.entries(cursors ?? {})) live.add(sessionSystemFile(instanceId, cursor));
      }
    }
    for (const file of files) {
      try {
        if (!live.has(file)) rmSync(join(SESSION_SYSTEM_DIR, file), { force: true });
      } catch {
        // the next save retries
      }
    }
  }

  private saveGroups(groups = this.groups) {
    const before = this.groups;
    this.groups = groups;
    try {
      this.saveList(GROUPS_FILE);
    } catch (error) {
      this.groups = before;
      throw error;
    }
  }

  setSyncWriter(writer: Store["syncWrite"]): void {
    this.syncWrite = writer;
  }

  get importingSync(): boolean {
    return this.syncImport;
  }

  applySyncImport(work: () => void): void {
    const previous = this.syncImport;
    this.syncImport = true;
    try {
      work();
    } finally {
      this.syncImport = previous;
    }
  }

  private persistThread(threadId: string, mutations: SyncMutation[], write: () => void): void {
    if (this.syncWrite) this.syncWrite(threadId, mutations, write);
    else write();
  }

  private persistTask(task: TaskRecord | GroupTaskRecord): void {
    this.persistThread(task.threadId, [{ kind: "metadata", value: { title: task.title, createdAt: task.createdAt } }], () => {});
  }

  // ── groups ────────────────────────────────────────────────────────────
  /** Subscribe to every write. Listeners run after the write and after
   * save; a throwing listener never breaks the write. */
  onChange(listener: (change: StoreChange) => void, history?: ShowHistory): () => void {
    const receive = (change: StoreChange, threadId?: string) => {
      const entry = threadId ? this.histories.get(threadId) : undefined;
      if (entry && history) {
        entry.pending.add(history);
        // An edit can belong to an older page the window already holds.
        if (change.type !== "message.patch") return;
      }
      listener(change);
    };
    this.listeners.add(receive);
    return () => this.listeners.delete(receive);
  }

  /** Only the window takes a page at the end. Other listeners still see each committed change. */
  beginHistory(threadId: string, batch = true): () => Promise<void> {
    if (!batch) return async () => {};
    const entry = this.histories.get(threadId) ?? { depth: 0, pending: new Set<ShowHistory>() };
    entry.depth++;
    this.histories.set(threadId, entry);
    return async () => {
      if (--entry.depth) return;
      this.histories.delete(threadId);
      for (const show of entry.pending) {
        try {
          await show(threadId);
        } catch (error) {
          console.error("store: change listener threw", error);
        }
      }
    };
  }

  /** Runs before a message or leaf write reaches SQLite, so a crash never leaves a durable write unannounced. */
  onBeforeWrite(listener: (threadId: string) => void): () => void {
    this.writeListeners.add(listener);
    return () => this.writeListeners.delete(listener);
  }

  /** Runs before a person's line is saved, so a reply still on its way stands above it. */
  beforeLine?: (threadId: string) => void;

  private beforeWrite(threadId: string) {
    for (const listener of [...this.writeListeners]) {
      try {
        listener(threadId);
      } catch (error) {
        console.error("store: write listener threw", error);
      }
    }
  }

  /** A synced page's changes, in order. The page can move the chat's pick with every row, and only the last is ever the chat's. */
  emitPage(changes: readonly StoreChange[]): void {
    const pick = changes.findLastIndex((change) => change.type === "thread");
    changes.forEach((change, index) => {
      if (change.type !== "thread" || index === pick) this.emit(change, "threadId" in change ? change.threadId : undefined);
    });
  }

  emit(change: StoreChange, history?: string) {
    for (const listener of [...this.listeners]) {
      try {
        listener(change, history);
      } catch (error) {
        console.error("store: change listener threw", error);
      }
    }
  }

  group(id: string): GroupRecord | undefined {
    return this.groups.find((g) => g.id === id);
  }

  groupByThread(threadId: string): GroupRecord | undefined {
    return this.groups.find(
      (group) => group.threadId === threadId || group.tasks?.some((task) => task.threadId === threadId),
    );
  }

  /** The next user message may already be in the room when this answer lands. */
  groupAnswer(threadId: string, turnLineId: string, botId: string): Message | undefined {
    const row = this.findLast(threadId, (m) => m.id === turnLineId || (
      m.turnLineId === turnLineId && m.from?.botId === botId && m.role === "bot" && m.kind === "text" &&
      m.turnEnd === true && !m.askEnd && !m.stopped && !m.quick && !m.queued && !m.summarized && !!m.text?.trim()
    ));
    return row?.id === turnLineId ? undefined : row;
  }

  createGroup(
    name: string,
    memberIds: string[],
    dm = false,
    section?: string,
    setup?: {
      bulletin?: string;
      defaultResponder?: GroupDefaultResponder;
      completed?: boolean;
      friend?: "en" | "ko";
      duo?: { lead: string; id: string; cwd: string };
    },
    hosted?: GroupRecord["hosted"],
  ): GroupRecord {
    const threadId = newId();
    const createdAt = Date.now();
    const group: GroupRecord = {
      id: setup?.duo?.id ?? newId(),
      threadId,
      name,
      memberIds,
      defaultResponder: dm
        ? { kind: "mentions" }
        : normalizeGroupDefaultResponder(setup?.defaultResponder ?? { kind: "everyone" }, memberIds, false),
      bulletin: setup?.bulletin ?? "",
      unread: false,
      createdAt,
      dm: dm || undefined,
      busyBotId: null,
      section,
      ...(hosted ? { hosted } : {}),
      ...(setup?.friend && { friend: { lead: memberIds[0], locale: setup.friend, threadId } }),
      ...(setup?.duo && { duo: { lead: setup.duo.lead, threadId }, cwd: setup.duo.cwd }),
    };
    if (!dm) {
      group.tasks = [{ threadId, title: UNTITLED_TASK, createdAt }];
      group.setupCompletedAt = setup?.completed ? createdAt : null;
      group.setupSkippedAt = setup?.completed ? null : createdAt;
    }
    this.saveGroups([group, ...this.groups]);
    this.emit({ type: "group", groupId: group.id });
    return group;
  }

  /** A room another PC made, under that PC's ids. */
  addSyncedGroup(group: GroupRecord): GroupRecord {
    group.defaultResponder = normalizeGroupDefaultResponder(group.defaultResponder, group.memberIds, Boolean(group.dm));
    this.saveGroups([group, ...this.groups]);
    this.emit({ type: "group", groupId: group.id });
    return group;
  }

  /** Room thread imports write their rows outside the store. */
  syncedGroupThread(groupId: string, threadId: string): void {
    this.threads.delete(threadId);
    this.foundOnDisk.delete(threadId);
    this.saveList(GROUPS_FILE, this.coalesce);
    this.emit({ type: "group", groupId }, threadId);
  }

  /** The bot⇄bot channel for a pair, if it exists (order-insensitive). */
  dmGroup(a: string, b: string): GroupRecord | undefined {
    // the oldest, so PCs that each made one for the pair pick the same
    return this.groups.filter(
      (g) => g.dm && g.memberIds.length === 2 && g.memberIds.includes(a) && g.memberIds.includes(b),
    ).sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1))[0];
  }

  private readPatch<T extends { unread?: boolean; readAt?: number }>(chat: BotRecord | GroupRecord, patch: T): T {
    if (patch.readAt === undefined || patch.unread === true) return patch;
    if (patch.readAt < (chat.readAt ?? -Infinity)) {
      const rest = { ...patch };
      delete rest.readAt;
      delete rest.unread;
      return rest;
    }
    if (patch.unread === false && chat.unread && (this.findLastOnPath(chat.threadId, isReply)?.at ?? -Infinity) > patch.readAt) {
      return { ...patch, unread: true };
    }
    return patch;
  }

  patchGroup(id: string, patch: Partial<Pick<GroupRecord, "name" | "picture" | "notice" | "memberIds" | "defaultResponder" | "bulletin" | "unread" | "readAt" | "busyBotId" | "cwd" | "pinnedMessageId" | "section" | "pinned" | "setupCompletedAt" | "setupSkippedAt" | "hosted" | "friend">>): GroupRecord | null {
    const group = this.group(id);
    if (!group) return null;
    patch = this.readPatch(group, patch);
    if (patch.hosted && !group.hosted) mdb.saveRoomOrder(group.threadId, this.messagesFor(group.threadId), this.activeLeaf(group.threadId));
    const wasBusy = Boolean(group.busyBotId);
    const active = !group.dm && Object.hasOwn(patch, "pinnedMessageId") ? this.activeGroupTask(id) : undefined;
    let removed = this.removedLeads.get(id);
    saveChanges(active ? [group, active] : [group], () => {
      const lead = group.defaultResponder;
      if (patch.unread === false && patch.readAt === undefined) group.readAt = Date.now();
      Object.assign(group, patch);
      if (active) active.pinnedMessageId = patch.pinnedMessageId;
      group.defaultResponder = normalizeGroupDefaultResponder(group.defaultResponder, group.memberIds, Boolean(group.dm));
      if (Object.hasOwn(patch, "defaultResponder")) removed = undefined;
      else if (Object.hasOwn(patch, "memberIds")) {
        if (lead.kind === "member" && !group.memberIds.includes(lead.botId)) removed = { botId: lead.botId, fallback: group.defaultResponder };
        else if (removed && group.memberIds.includes(removed.botId) && JSON.stringify(removed.fallback) === JSON.stringify(group.defaultResponder)) {
          group.defaultResponder = { kind: "member", botId: removed.botId };
          removed = undefined;
        }
      }
      const fields = Object.keys(patch).filter((field) => field !== "busyBotId");
      if (fields.length) this.saveList(GROUPS_FILE, fields.every((field) => field === "unread" || field === "notice" || field === "readAt"));
    }, () => this.blocked.has(GROUPS_FILE));
    if (removed) this.removedLeads.set(id, removed);
    else this.removedLeads.delete(id);
    if (wasBusy && !group.busyBotId) this.threads.trim();
    if (Object.prototype.hasOwnProperty.call(patch, "memberIds")) this.repairRoomTaskPacketOwners(group);
    if (patch.memberIds && group.hosted) keepLessonsOf(group.hosted.roomId, group.memberIds);
    this.emit({ type: "group", groupId: group.id });
    return group;
  }

  /** A thread's durable record: DB rows plus any legacy JSON leftovers. `tell` false writes no delete for other PCs. */
  deleteThreadRecord(threadId: string, tell = true) {
    if (tell) this.deleteSyncedRows(threadId);
    else mdb.deleteThread(threadId);
    this.forgetThreadRecord(threadId);
  }

  deleteSyncedRows(threadId: string) {
    this.persistThread(threadId, [{ kind: "delete", value: { deletedAt: Date.now() } }], () => mdb.deleteThread(threadId));
  }

  forgetThreadRecord(threadId: string) {
    this.threads.delete(threadId);
    this.foundOnDisk.delete(threadId);
    this.taskPackets.delete(threadId);
    this.owed.delete(threadId);
    this.failedTaskReads.forget(threadId);
    this.crashMarks.delete(threadId);
    forgetTaskView(threadId);
    try {
      deleteTaskResumePacket(threadId);
    } catch {}
    try { deleteGroupPlans(threadId); } catch {}
    for (const file of [messagesFile(threadId), `${messagesFile(threadId)}.imported`]) {
      try {
        unlinkSync(file);
      } catch {}
    }
    this.emit({ type: "thread.deleted", threadId });
  }

  deleteGroup(id: string): boolean {
    const group = this.group(id);
    if (!group) return false;
    this.saveGroups(this.groups.filter((g) => g.id !== id));
    this.removedLeads.delete(id);
    for (const threadId of new Set([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)])) {
      this.deleteThreadRecord(threadId);
    }
    if (group.hosted) try { deleteGroupLessons(group.hosted.roomId); } catch {}
    this.emit({ type: "group.deleted", groupId: id, ...(group.hosted ? { hosted: true as const } : {}) });
    return true;
  }

  // ── channel tasks ────────────────────────────────────────────────────
  groupTasks(groupId: string): GroupTaskRecord[] {
    const group = this.group(groupId);
    return group?.dm ? [] : (group?.tasks ?? []);
  }

  activeGroupTask(groupId: string): GroupTaskRecord | undefined {
    const group = this.group(groupId);
    return group?.tasks?.find((task) => task.threadId === group.threadId);
  }

  groupTaskByThread(groupId: string, threadId: string): GroupTaskRecord | undefined {
    const group = this.group(groupId);
    if (!group || group.dm) return undefined;
    return group.tasks?.find((task) => task.threadId === threadId);
  }

  createGroupTask(groupId: string, title?: string): GroupTaskRecord | null {
    const group = this.group(groupId);
    if (!group || group.dm) return null;
    const task: GroupTaskRecord = {
      threadId: newId(),
      title: title?.trim().slice(0, 80) || UNTITLED_TASK,
      createdAt: Date.now(),
    };
    saveChanges([group], () => {
      group.tasks = [task, ...(group.tasks ?? [])];
      group.threadId = task.threadId;
      group.pinnedCwd = undefined;
      group.pinnedMessageId = undefined;
      this.saveGroups();
    });
    this.emit({ type: "group", groupId });
    return task;
  }

  switchGroupTask(groupId: string, threadId: string): GroupRecord | null {
    const group = this.group(groupId);
    const task = group?.tasks?.find((candidate) => candidate.threadId === threadId);
    if (!group || group.dm || !task) return null;
    saveChanges([group], () => {
      group.threadId = task.threadId;
      group.pinnedCwd = task.pinnedCwd;
      group.pinnedMessageId = task.pinnedMessageId;
      this.saveGroups();
    });
    this.emit({ type: "group", groupId });
    return group;
  }

  renameGroupTask(groupId: string, threadId: string, title: string): GroupTaskRecord | null {
    const task = this.groupTaskByThread(groupId, threadId);
    if (!task) return null;
    saveChanges([task], () => {
      task.title = title.trim().slice(0, 80) || UNTITLED_TASK;
      this.persistTask(task);
      this.saveGroups();
    });
    this.emit({ type: "group", groupId });
    return task;
  }

  titleGroupTaskFromFirstMessage(groupId: string, text: string, threadId?: string) {
    const task = threadId ? this.groupTaskByThread(groupId, threadId) : this.activeGroupTask(groupId);
    if (!task || task.title !== UNTITLED_TASK) return;
    this.renameGroupTask(groupId, task.threadId, titleFromMessage(text));
  }

  deleteGroupTask(groupId: string, threadId: string, rowsDeleted = false): GroupRecord | null {
    const group = this.group(groupId);
    if (!group || group.dm || !group.tasks || group.tasks.length < 2) return null;
    if (!group.tasks.some((task) => task.threadId === threadId)) return null;
    const tasks = group.tasks.filter((task) => task.threadId !== threadId);
    saveChanges([group], () => {
      group.tasks = tasks;
      if (group.threadId === threadId) {
        const next = tasks[0]!;
        group.threadId = next.threadId;
        group.pinnedCwd = next.pinnedCwd;
        group.pinnedMessageId = next.pinnedMessageId;
      }
      this.saveList(GROUPS_FILE, this.coalesce ? "publish" : false);
    });
    if (rowsDeleted) this.forgetThreadRecord(threadId);
    else this.deleteThreadRecord(threadId);
    this.emit({ type: "group", groupId });
    return group;
  }

  /** Older clients and bot tools send a toggle without the desired state. */
  toggleReaction(threadId: string, messageId: string, emoji: string, by: string, on?: boolean): Message | null {
    const existing = this.row(threadId, messageId);
    if (!existing) return null;
    const reactions = existing.reactions ?? [];
    const at = reactions.findIndex((r) => r.emoji === emoji && r.by === by);
    if (on === (at >= 0)) return existing;
    const next = at >= 0 ? reactions.filter((_, i) => i !== at) : [...reactions, { emoji, by }];
    return this.patchMessage(threadId, messageId, { reactions: next.length ? next : undefined });
  }

  /** The chat's file from before messages.db is still there and did not import: its rows are unread, not none. */
  oldFileWaits(threadId: string): boolean {
    return existsSync(messagesFile(threadId)) && mdb.lastMessageAt(threadId) === null;
  }

  private thread(threadId: string): ThreadState {
    const cached = this.threads.get(threadId);
    if (cached) return cached;
    const { state, chars } = this.readState(threadId);
    if (!state.messages.length && this.oldFileWaits(threadId)) return state;
    this.threads.set(threadId, state, chars);
    this.foundOnDisk.delete(threadId);
    return state;
  }

  /** Loads a cold chat only into spare cache room, as the least recent, so a warm never evicts a chat in use. */
  warm(threadId: string): void {
    if (this.threads.has(threadId)) return;
    const { state, chars } = this.readState(threadId);
    if (!state.messages.length && this.oldFileWaits(threadId)) return;
    this.threads.offer(threadId, state, chars);
    if (this.threads.has(threadId)) this.foundOnDisk.delete(threadId);
  }

  /** Takes a chat read off the server thread, unless a write loaded it first. */
  adopt(threadId: string, read: mdb.ThreadRows & { chars: number; newest?: number }): void {
    if (this.threads.has(threadId)) return;
    const { state, chars } = this.readCold(threadId, read);
    this.threads.set(threadId, state, chars);
    this.foundOnDisk.delete(threadId);
  }

  /** The active path of a chat read off the server thread, kept only in spare cache room, as warm keeps it. */
  look(threadId: string, read: mdb.ThreadRows & { chars: number; newest?: number }): Message[] {
    if (this.threads.has(threadId)) return this.activePath(threadId);
    const { state, chars, path } = this.readCold(threadId, read);
    if (this.threads.offer(threadId, state, chars)) this.foundOnDisk.delete(threadId);
    return path;
  }

  /** The state of a chat read off the server thread, its active path walked too. */
  private readCold(threadId: string, read: mdb.ThreadRows & { chars: number; newest?: number }): { state: ThreadState; chars: number; path: Message[] } {
    // with no stored head the reader picked the last row of the file, but a group ends at its newest line; a find or jump from disk kept the one an earlier load held
    const { state, chars } = this.readState(threadId, this.groupByThread(threadId) ? { ...read, activeLeafId: storedLeaf(mdb.messageDatabase(), threadId) } : this.foundOnDisk.has(threadId) ? { ...read, activeLeafId: this.diskHead(threadId) ?? read.activeLeafId } : read);
    const path = walkPath(state.messages, state.activeLeafId, true);
    pathPlaces(path, isCompactionRow);
    state.path = { leafId: state.activeLeafId, rows: path };
    state.newest = read.newest;
    return { state, chars, path };
  }

  private readState(threadId: string, read = mdb.readThread(threadId, messagesFile(threadId))): { state: ThreadState; chars: number } {
    // SQLite is the source of truth; a thread with no rows imports its
    // legacy messages-<threadId>.json once, inside readThread
    const { activeLeafId: storedLeaf, chars } = read;
    const group = this.groupByThread(threadId);
    const room = usesRoomOrder(group, threadId);
    const messages = room ? roomOrder(linkOldLines(read.messages), storedLeaf) : read.messages;
    let activeLeafId = storedLeaf;
    // legacy rows carry no parentId — chain them in array order
    let chained = room;
    const check = !room && tracksPlaces(messages) ? [0, ...pathPlaces(messages, strays)] : messages.keys();
    for (const at of check) {
      const row = messages[at];
      if (!row || row.parentId !== undefined) continue;
      row.parentId = messages[at - 1]?.id ?? null;
      chained = true;
    }
    if (chained) trackPlaces(messages);
    // a find or jump from disk kept the head an earlier load fell back to, while it is still there
    const kept = this.foundOnDisk.get(threadId);
    if (!activeLeafId) activeLeafId = (kept && messages.some((m) => m.id === kept) ? kept : messages.at(-1)?.id) ?? null;
    return { state: { messages, activeLeafId }, chars };
  }

  /** Threads a running turn writes to; the cache keeps them. */
  private busyThreads(): Set<string> {
    const busy = new Set(this.restoring);
    for (const bot of this.bots) if (bot.busy) busy.add(bot.activeThreadId ?? bot.threadId);
    for (const group of this.groups) if (group.busyBotId) busy.add(group.threadId);
    for (const threadId of this.heldThreads()) busy.add(threadId);
    return busy;
  }

  /** Driver turns survive Stop's cancel grace. Call trimThreadCache after a driver releases its thread. */
  holdThreads(held: () => Iterable<string>): void {
    this.heldThreads = held;
  }

  trimThreadCache(): void {
    this.threads.trim();
  }

  messagesFor(threadId: string): Message[] {
    const rows = this.thread(threadId).messages;
    // Older PCs sync the saved fields without asking for the active path.
    if (pathPlaces(rows, isCompactionRow).length) {
      const path = this.activePath(threadId);
      if (!checkedSummaries.has(path)) {
        const clean = new Map(pathRows(path, isCompactionRow).map(row => [row.id, row]));
        return rows.map(row => clean.get(row.id) ?? row);
      }
    }
    // SAFETY: callers read the transcript; rows change only through the thread cache.
    return rows as Message[];
  }

  /** One row by id: the cached copy when the thread is loaded, else a key read. */
  row(threadId: string, messageId: string): Message | undefined {
    const t = this.threads.peek(threadId);
    return t ? t.messages.findLast((m) => m.id === messageId) : mdb.readMessage(threadId, messageId);
  }

  /** A routine run's card: the cached copy when the thread is loaded, else an index read. */
  routineRunRow(threadId: string, runId: string): Message | undefined {
    const t = this.threads.peek(threadId);
    return t ? t.messages.find((m) => m.kind === "routine.run" && m.routineRun?.runId === runId) : mdb.routineRunRow(threadId, runId);
  }

  /** A handoff's line by its mail key: the cached copy when the thread is loaded, else a key read. */
  mailRow(threadId: string, mailKey: string): Message | undefined {
    const t = this.threads.peek(threadId);
    return t ? t.messages.find((m) => m.comm?.mailKey === mailKey) : mdb.mailRow(threadId, mailKey);
  }

  /** The chat's question and approval cards, oldest first: from memory when the thread is loaded, else from their index. */
  optionRows(threadId: string): readonly Message[] {
    return this.threads.has(threadId) ? pathRows(this.thread(threadId).messages, isOptionsRow) : mdb.optionRows(threadId);
  }

  /** With `walk`, which of its cards the chat shows is found off this thread; the answer stays that of the chat as it was asked. */
  earlierRequests<T>(threadId: string, page: readonly Message[], project: (row: Message) => T): T[] | undefined;
  earlierRequests<T>(threadId: string, page: readonly Message[], project: (row: Message) => T, walk: (ids: string[]) => Promise<ReadonlySet<string>>): T[] | undefined | Promise<T[] | undefined>;
  earlierRequests<T>(threadId: string, page: readonly Message[], project: (row: Message) => T, walk?: (ids: string[]) => Promise<ReadonlySet<string>>) {
    const steps = this.requestSteps(threadId, page, project);
    const asked = steps.next();
    if (asked.done) return asked.value;
    return walk ? walk(asked.value).then((path) => steps.next(path).value) : steps.next(this.onActivePath(threadId, asked.value)).value;
  }

  private *requestSteps<T>(threadId: string, page: readonly Message[], project: (row: Message) => T): Generator<string[], T[] | undefined, ReadonlySet<string>> {
    const shown = new Set(page.map(row => row.id));
    const waiting = (row: Message) => isOpenRequest(row) && row.card?.tool && !shown.has(row.id);
    const loaded = this.threads.peek(threadId);
    const group = this.groupByThread(threadId);
    let options: Message[] = [], first = 0;
    if (loaded) {
      const { messages, activeLeafId } = loaded;
      const cards = pathPlaces(messages, isOptionsRow);
      if (!cards.length) return;
      const typed = pathPlaces(messages, passesAlarm);
      const runs = group ? [[0, messages.length] as const] : pathRuns(messages, rowPlace(messages, activeLeafId ?? "") ?? -1);
      for (const [from, to] of runs) {
        const start = placesBefore(cards, from);
        const last = typed[placesBefore(typed, to) - 1];
        if (last !== undefined && last >= from) first = options.length + placesBefore(cards, last) - start;
        for (let i = start; cards[i]! < to; i++) options.push(messages[cards[i]!]!);
      }
    } else {
      options = mdb.quizRows(threadId).filter(row => row.card?.requestId);
      if (!options.some(waiting)) return;
      const alarm = options.some(row => row.card?.routineRequest && waiting(row));
      const typed = alarm && (group ? this.findLast(threadId, passesAlarm) : this.findLastOnPath(threadId, passesAlarm, { typed: true }));
      const last = typed ? mdb.rowCursor(threadId, typed.id) : undefined;
      if (!group) {
        // only an alarm is checked against the closed ones
        const path = yield options.filter(row => waiting(row) || (alarm && row.card?.routineRequest)).map(row => row.id);
        options = options.filter(row => path.has(row.id));
      }
      if (last !== undefined) first = options.findLastIndex(row => mdb.rowCursor(threadId, row.id)! < last) + 1;
    }
    if (!options.some(waiting)) return;
    return options.filter((row, i) => waiting(row) && (!row.card?.routineRequest || (i >= first && currentAlarm(row, options)))).map(project);
  }

  unansweredAsks(threadId: string): Array<{ id: string; at: number }> {
    const t = this.threads.peek(threadId);
    if (!t) return mdb.unansweredAsksOn(mdb.messageDatabase(), threadId);
    const rows = pathRows(t.messages, isQuickRow);
    const answered = new Set(rows.flatMap((row) => (row.role === "bot" && row.kind === "text" && row.quick?.askId ? [row.quick.askId] : [])));
    return rows.filter((row) => row.role === "user" && row.kind === "text" && row.quick?.state === "asked" && !answered.has(row.id));
  }

  /** lastUserInstruction over a chat, read newest first. */
  lastInstruction(threadId: string): ReturnType<typeof lastUserInstruction> {
    const isInstruction = (message: Message) => lastUserInstruction([message]) !== null;
    const group = this.groupByThread(threadId);
    let next = usesRoomOrder(group, threadId) ? this.activeLeaf(threadId) : undefined;
    let moved = false;
    const row = this.findLast(threadId, (message) => {
      moved ||= next !== undefined && message.id !== next;
      if (next !== undefined) next = message.parentId;
      return moved || isInstruction(message);
    });
    // a join stored this room's lines out of order; only the whole room puts them right
    const last = moved ? this.thread(threadId).messages.findLast(isInstruction) : row;
    return last ? lastUserInstruction([last]) : null;
  }

  /** A loaded chat keeps a cleared head and treats newly synced rows without parents as roots. */
  recallBranch(threadId: string): mdb.RecallBranch {
    const chat = this.threads.peek(threadId);
    const head = chat ? chat.activeLeafId : this.foundOnDisk.has(threadId) ? this.diskHead(threadId) : undefined;
    return { head, roots: chat?.syncedRoots?.size ? [...chat.syncedRoots] : undefined, roomOrder: usesRoomOrder(this.groupByThread(threadId), threadId) };
  }

  activeLeaf(threadId: string): string | null {
    const head = this.threads.has(threadId) ? undefined : this.diskHead(threadId);
    return head === undefined ? this.thread(threadId).activeLeafId : head;
  }

  /** Whether the transcript is in memory; the chat list reads an unloaded one's tail instead. */
  loaded(threadId: string): boolean {
    return this.threads.has(threadId);
  }

  private walkedPath(threadId: string): Message[] {
    const t = this.thread(threadId);
    const last = t.path;
    // rows added and patched since extend the last path: a 237k-row chat's walk held the server ~110 ms per send
    t.path = last && pathNow(last, t.activeLeafId);
    if (!t.path) {
      t.path = { leafId: t.activeLeafId, rows: walkPath(t.messages, t.activeLeafId, true) };
    } else if (t.path !== last) workerEventsByPath.set(t.path.rows, pathRows(t.path.rows, workerEvent));
    return t.path.rows;
  }

  /** activePath's look at old summaries ahead of it, in pieces: in a chat of 720k rows it held the server 290 ms. */
  async checkPath(threadId: string): Promise<void> {
    const rows = this.walkedPath(threadId);
    for (const row of checkedSummaries.has(rows) ? [] : pathRows(rows, isCompactionRow)) {
      const read = rowCompaction(row);
      if (read.status === "valid") await inPieces(standingSteps(rows, row, read.value.summary));
    }
  }

  /** Stable projection of replace-on-write rows from the root to the active leaf. */
  activePath(threadId: string): Message[] {
    const rows = this.walkedPath(threadId);
    if (checkedSummaries.has(rows)) return rows;
    const repairs: Message[] = [];
    for (const index of pathPlaces(rows, isCompactionRow)) {
      const row = rows[index]!;
      const read = rowCompaction(row);
      if (read.status !== "valid") continue;
      const summary = standingSummary(rows, row, read.value.summary);
      if (summary !== read.value.summary) repairs.push({ ...row, compaction: { ...read.value, summary } });
    }
    if (repairs.length) {
      if (saveOnStartup(() => this.patchTogether(threadId, repairs))) return this.activePath(threadId);
      // A failed repair must not put the old values back in a prompt.
      const clean = new Map(repairs.map(row => [row.id, row]));
      return rows.map(row => clean.get(row.id) ?? row);
    }
    checkedSummaries.add(rows);
    return rows;
  }

  /** sendClock's newest stamp of a loaded chat, kept as its rows are written. */
  newestStamp(threadId: string): number {
    const t = this.thread(threadId);
    return (t.newest ??= sendClock(t.messages, 0) - 1);
  }

  /** Up to `count` lines from `from` up. Most are saved right before the line below them, so each is looked for close to that one first, the first close to `near`. */
  linesUp(threadId: string, from: string | null | undefined, count: number, near: number): Message[] {
    const rows = this.messagesFor(threadId);
    const lines: Message[] = [];
    const passed = new Set<string>();
    for (let id = from, at: number | undefined = near; id && lines.length < count && !passed.has(id); id = rows[at]!.parentId) {
      passed.add(id);
      let away = 0;
      while (away <= 64 && rows[at - away]?.id !== id && rows[at + away]?.id !== id) away++;
      at = away > 64 ? rowPlace(rows, id) : rows[at - away]?.id === id ? at - away : at + away;
      if (at === undefined) break;
      lines.push(rows[at]!);
    }
    return lines.reverse();
  }

  /** Which of `ids` lie on the active path; a thread not loaded walks its stored path, never reading every row. `head`, from findHead when the find began, is the head a load then would have held. */
  onActivePath(threadId: string, ids: readonly string[], head?: string | null): Set<string> {
    if (!this.threads.has(threadId)) {
      this.readOnDisk(threadId, head);
      return mdb.onKeptPath(threadId, ids, this.diskHead(threadId)) ?? mdb.onStoredPath(threadId, ids, this.foundOnDisk.get(threadId));
    }
    const asked = new Set(ids);
    const held = new Set<string>();
    for (const { id } of backwards(this.activePath(threadId))) {
      if (!asked.size) break;
      if (asked.delete(id)) held.add(id);
    }
    return held;
  }

  /** The head onActivePath walks a chat not loaded from, for a walk off this thread. */
  pathHead(threadId: string, head?: string | null): string | null {
    this.readOnDisk(threadId, head);
    return this.diskHead(threadId) ?? null;
  }

  /** The rows around `messageId` read from disk for a chat not loaded, which a jump once loaded; null when it is loaded or no stored row has that id. */
  storedWindow(threadId: string, messageId: string, limit: number): { messages: Message[]; hasMore: boolean } | null {
    if (this.threads.has(threadId)) return null;
    const window = mdb.storedWindow(threadId, messageId, limit);
    if (window) this.readOnDisk(threadId);
    return window;
  }

  /** For a chat not loaded, the head a load now would hold: a find reads its hits off this thread, and a sync can land before they come back. */
  findHead(threadId: string): string | null | undefined {
    return this.threads.has(threadId) ? undefined : mdb.storedHead(threadId) ?? null;
  }

  /** Notes a chat a find or jump read from disk; the first read keeps the head a load there would have held. */
  private readOnDisk(threadId: string, head = mdb.storedHead(threadId) ?? null): void {
    if (!this.foundOnDisk.has(threadId)) this.foundOnDisk.set(threadId, head);
  }

  /** The head of a chat not loaded: once a find or jump read it from disk, the head a load there held until a head is stored. */
  private diskHead(threadId: string): string | null | undefined {
    return mdb.storedHead(threadId, this.foundOnDisk.get(threadId));
  }

  /** activePath newest first, read lazily from disk when the thread is not loaded. */
  activePathBack(threadId: string, notes?: mdb.NoteMarkers): Iterable<Message> {
    return (!this.threads.has(threadId) && mdb.activePathBack(threadId, this.foundOnDisk.get(threadId), notes)) || backwards(this.activePath(threadId));
  }

  /** messagesFor(threadId).findLast(predicate), read newest first from disk when the thread is not loaded. */
  findLast(threadId: string, predicate: (message: Message) => boolean): Message | undefined {
    if (this.threads.has(threadId)) return this.thread(threadId).messages.findLast(predicate);
    for (const message of mdb.rowsBack(threadId)) if (predicate(message)) return message;
    return undefined;
  }

  /** The newest line a person typed. */
  lastTypedId(threadId: string): string | undefined {
    if (!this.threads.has(threadId)) return mdb.lastTypedId(threadId, this.groupByThread(threadId)?.dm);
    return this.findLast(threadId, (row) => row.role === "user" && row.kind === "text" && !row.from?.botId)?.id;
  }

  /** activePath(threadId).findLast(predicate), walked back from disk when the thread is not loaded. */
  findLastOnPath(threadId: string, predicate: (message: Message) => boolean, notes?: mdb.NoteMarkers): Message | undefined {
    if (this.threads.has(threadId)) return this.activePath(threadId).findLast(predicate);
    for (const message of this.activePathBack(threadId, notes)) if (predicate(message)) return message;
    return undefined;
  }

  /** The active path's newest summary; a thread not loaded is walked back only when it has one, and only a short way: the summary can sit on another version. */
  lastCompaction(threadId: string): Message | undefined {
    if (this.threads.has(threadId)) return latestSummary(this.activePath(threadId));
    if (!mdb.hasCompaction(threadId)) return undefined;
    let walked = 0;
    let saved: Message | undefined;
    for (const message of this.activePathBack(threadId)) {
      if (message.kind === "compaction") { saved = message; break; }
      if (++walked === 500) { saved = mdb.lastStoredCompaction(threadId, this.foundOnDisk.get(threadId)); break; }
    }
    return saved && copiedValues(saved) ? latestSummary(this.activePath(threadId)) : saved;
  }

  /** activePath(threadId).slice(-count), walked back from disk when the thread is not loaded. */
  pathTail(threadId: string, count: number): Message[] {
    if (this.threads.has(threadId)) return this.activePath(threadId).slice(-count);
    const rows: Message[] = [];
    for (const message of this.activePathBack(threadId)) if (rows.unshift(message) >= count) break;
    return rows;
  }

  /** Where the rows a turn adds begin: the row count when the thread is loaded, else its newest stored rowid. */
  rowMark(threadId: string): RowMark {
    return this.threads.has(threadId) ? { count: this.thread(threadId).messages.length } : { after: mdb.lastCursor(threadId) };
  }

  /** The rows added since rowMark; a mark taken while the thread was unloaded reads them by rowid. */
  rowsSince(threadId: string, mark: RowMark): readonly Message[] {
    if ("count" in mark) return this.thread(threadId).messages.slice(mark.count);
    const rows: Message[] = [];
    for (let page = mdb.scanThreadRows(threadId, mark.after, 1024); page.messages.length; page = mdb.scanThreadRows(threadId, page.cursor, 1024)) rows.push(...page.messages);
    return rows;
  }

  /** messagesFor(threadId) from the first of `ids` on, read from disk when the thread is not loaded. */
  rowsFrom(threadId: string, ids: ReadonlySet<string>): readonly Message[] {
    if (this.threads.has(threadId)) {
      const rows = this.thread(threadId).messages;
      const from = rows.findIndex((row) => ids.has(row.id));
      return from < 0 ? [] : rows.slice(from);
    }
    const cursors = [...ids].flatMap((id) => mdb.rowCursor(threadId, id) ?? []);
    return cursors.length ? this.rowsSince(threadId, { after: Math.min(...cursors) - 1 }) : [];
  }

  /** Note rows newest first, read lazily from disk when the thread is not loaded. */
  notesBack(threadId: string): Iterable<Message> {
    return this.threads.has(threadId) ? pathRows(this.thread(threadId).messages, isNoteRow).reverse() : mdb.notesBack(threadId);
  }

  ensureSecretCard(threadId: string, matches: (row: Message) => boolean, create: () => SecretRequestCardData): Message {
    const card = () => ({ role: "bot", kind: "secret", secret: create() } as const);
    const cached = this.threads.peek(threadId);
    if (cached?.messages.length) return this.activePath(threadId).find(matches) ?? this.appendMessage(threadId, card());
    const head = mdb.headForAppend(threadId, messagesFile(threadId), this.foundOnDisk.get(threadId));
    if (cached) {
      if (head === null) return this.appendMessage(threadId, card());
      this.threads.delete(threadId); // a warm read missed the legacy rows too
    }
    return mdb.firstSecretOnPath(threadId, head, matches) ?? this.appendRow(threadId, card(), head);
  }

  appendMessage(threadId: string, message: Omit<Message, "id" | "at"> & { at?: number }): Message {
    if (message.role === "user") this.beforeLine?.(threadId);
    // a screen frame prunes older ones, so it needs the transcript
    const head = this.threads.has(threadId) || message.png ? undefined : this.diskHead(threadId);
    if (head === undefined) this.importOldFile(threadId);
    const existing = message.comm?.mailKey && this.mailRow(threadId, message.comm.mailKey);
    if (existing) {
      if (existing.comm?.peer === "reply") this.indexMail(threadId, existing);
      return existing;
    }
    if (head !== undefined) return this.appendRow(threadId, message, head);
    const t = this.thread(threadId);
    const full: Message = { id: newId(), at: Date.now(), parentId: t.activeLeafId, ...ownToolText(redactBotAuthored(message)) };
    const previousLeaf = t.activeLeafId;
    this.threads.push(threadId, full);
    t.activeLeafId = full.id;
    this.beforeWrite(threadId);
    try {
      this.persistThread(threadId, [{ kind: "row", value: full }, { kind: "head", value: full.id }], () => mdb.appendMessage(threadId, full));
    } catch (error) {
      this.threads.pop(threadId);
      t.activeLeafId = previousLeaf;
      throw error;
    }
    if (full.comm?.mailKey && full.comm.peer === "reply") this.indexMail(threadId, full);
    if (full.kind === "screen") {
      for (const [at, pruned] of this.pruneScreenFrames(t)) {
        this.persistThread(threadId, [{ kind: "row", value: pruned }], () => mdb.updateMessage(threadId, pruned));
        this.threads.put(threadId, at, pruned);
        this.emit({ type: "message.patch", threadId, message: pruned });
      }
    }
    this.emit({ type: "message", threadId, message: full });
    // The first-run quiz is not a live ask. Talking past it hides it so the
    // transcript is just what they said. Cards with a requestId are
    // permission/question prompts and stay until answered.
    if (full.role === "user" && full.kind === "text") this.dismissOnboardingCard(threadId);
    return full;
  }

  /** A first row would hide an old file that does not read, so this throws while there is one. */
  private importOldFile(threadId: string): void {
    if (!this.threads.has(threadId)) mdb.headForAppend(threadId, messagesFile(threadId));
  }

  /** appendMessage for a chat that is not loaded: writes the row and head by key and loads nothing, so a send never waits on a long chat's read. */
  private appendRow(threadId: string, message: Omit<Message, "id" | "at"> & { at?: number }, head: string | null): Message {
    const full: Message = { id: newId(), at: Date.now(), parentId: head, ...redactBotAuthored(message) };
    this.beforeWrite(threadId);
    this.persistThread(threadId, [{ kind: "row", value: full }, { kind: "head", value: full.id }], () => mdb.appendMessage(threadId, full));
    if (full.comm?.mailKey && full.comm.peer === "reply") this.indexMail(threadId, full);
    this.emit({ type: "message", threadId, message: full });
    if (full.role === "user" && full.kind === "text") this.dismissOnboardingCard(threadId);
    return full;
  }

  /** Rows that are saved together with `also`, or not at all: nothing is shown before that. */
  appendTogether(threadId: string, messages: ReadonlyArray<Omit<Message, "at">>, also: () => void): void {
    this.importOldFile(threadId);
    let head = this.activeLeaf(threadId);
    const rows = messages.map((message): Message => {
      const full = { at: Date.now(), parentId: head, ...redactBotAuthored(message) };
      head = full.id;
      return full;
    });
    this.beforeWrite(threadId);
    // a head after each row, as single appends write them: chat sync reads a row without its own as an edit
    this.persistThread(threadId, rows.flatMap((value): SyncMutation[] => [{ kind: "row", value }, { kind: "head", value: value.id }]), () => mdb.withMessageTransaction(() => {
      also();
      for (const row of rows) mdb.appendMessage(threadId, row);
    }));
    if (this.threads.has(threadId)) {
      const t = this.thread(threadId);
      for (const row of rows) this.threads.push(threadId, row);
      t.activeLeafId = head;
    }
    for (const message of rows) this.emit({ type: "message", threadId, message });
  }

  appendCompaction(threadId: string, compaction: ContextCompactionV1): Message {
    const checked = readContextCompaction({
      value: {
        ...compaction,
        summary: redactSecretsInText(compaction.summary),
      },
    });
    if (checked.status !== "valid") throw new Error("invalid context compaction state");
    return this.appendMessage(threadId, {
      role: "bot",
      kind: "compaction",
      compaction: checked.value,
    });
  }

  /** Hide the first-run quiz on this thread, if it is still open. */
  dismissOnboardingCard(threadId: string): Message | null {
    // A hosted room can receive many user lines while loaded. Look for a quiz
    // through the same options index as a cold chat instead of walking the log.
    const rows = this.threads.has(threadId) && !this.groupByThread(threadId)?.hosted ? pathRows(this.thread(threadId).messages, isOptionsRow) : mdb.quizRows(threadId);
    const card = rows.find(
      (message) =>
        message.kind === "options" && message.card && !message.card.requestId && !message.card.askUser && !message.card.dismissed,
    );
    if (!card?.card) return null;
    return this.patchRow(threadId, card.id, { card: { ...card.card, dismissed: true } });
  }

  recordCardAnswer(threadId: string, messageId: string, text: string): Message | null {
    const card = this.row(threadId, messageId)?.card;
    if (!card) return null;
    return this.patchMessage(threadId, messageId, { card: { ...card, answerText: text, answeredAt: Date.now() } });
  }

  /** Screen frames are ~100-500KB of base64 each; keeping every frame of a
   * long computer session bloats the transcript for nothing the client
   * would ever show. The newest few keep their pixels; older ones stay in
   * the transcript as placeholders. Mirrors the client's own frame cap.
   * Returns the messages whose pixels were dropped so the caller can
   * persist exactly those. */
  private *pruneScreenFrames(t: ThreadState, keep = 4): Generator<[number, Message]> {
    let seen = 0;
    for (let i = t.messages.length - 1; i >= 0 && seen < t.messages.length; i--) {
      const m = t.messages[i];
      if (m.kind !== "screen" || !m.png || m.shown) continue;
      seen += 1;
      if (seen > keep) yield [i, { ...m, png: undefined }];
    }
  }

  /** Fork the conversation: a new user message that replaces `sourceId`
   * (same parent, new text) and becomes the active leaf. */
  branchMessage(threadId: string, sourceId: string, text: string, pasted?: Message["pasted"], doneBefore: string[] = [], beforeCommit?: () => void): Message | null {
    const t = this.thread(threadId);
    const source = this.row(threadId, sourceId);
    if (!source) return null;
    const full: Message = {
      id: newId(),
      at: Date.now(),
      role: "user",
      kind: "text",
      text,
      parentId: source.parentId ?? null,
      replyToId: source.replyToId,
      pasted,
      ...(source.peerPicks && { peerPicks: moveMentionPicks(source.peerPicks, source.text ?? "", text, []) }),
      answersCard: source.answersCard,
      ...(doneBefore.length ? { doneBefore } : {}),
    };
    this.beforeWrite(threadId);
    this.persistThread(threadId, [{ kind: "row", value: full }, { kind: "head", value: full.id }], () => mdb.withMessageTransaction(() => {
      mdb.insertMessage(threadId, full);
      mdb.setActiveLeaf(threadId, full.id);
      beforeCommit?.();
    }));
    this.threads.push(threadId, full);
    t.activeLeafId = full.id;
    if (pathPlaces(t.messages, isCompactionRow).length) this.activePath(threadId);
    this.emit({ type: "message", threadId, message: full, branched: true });
    return full;
  }

  private branchLeaf(t: ThreadState, messageId: string): string | null {
    const rows = t.messages;
    let at = rows.findLastIndex((m) => m.id === messageId);
    if (at < 0) return null;
    if (rows[at + 1]?.parentId !== messageId && rows[0]?.parentId !== messageId && !pathPlaces(rows, strays).some(i => rows[i]!.parentId === messageId)) return messageId;
    // each row's newest child
    const below = new Int32Array(rows.length).fill(-1);
    parentPlaces(rows).forEach((parent, child) => {
      if (parent >= 0 && (below[parent] === -1 || rows[child]!.at >= rows[below[parent]!]!.at)) below[parent] = child;
    });
    while (below[at] !== -1) at = below[at]!;
    return rows[at]!.id;
  }

  branchPath(threadId: string, messageId: string): Message[] {
    const t = this.thread(threadId);
    return mutableWorkerPath(walkPath(t.messages, this.branchLeaf(t, messageId)));
  }

  /** Point the visible conversation at the branch containing `messageId`,
   * descending to that branch's most recently active leaf. */
  setActiveLeaf(threadId: string, messageId: string): string | null {
    const t = this.thread(threadId);
    const cur = this.branchLeaf(t, messageId);
    if (!cur) return null;
    this.beforeWrite(threadId);
    this.persistThread(threadId, [{ kind: "head", value: cur }], () => mdb.setActiveLeaf(threadId, cur));
    t.activeLeafId = cur;
    const path = this.activePath(threadId);
    const saved = latestSummary(path);
    const read = saved && rowCompaction(saved);
    if (saved && read?.status === "valid" && !isFallbackSummary(read.value.summary)) {
      const covered = rowPlace(path, read.value.coveredThroughId);
      if (covered !== undefined) {
        // The selected sibling can be well above the last request included by native replay.
        const plan = planCompaction({ messages: path, contextWindow: read.value.contextWindow });
        const summary = summaryWithValues(read.value.summary, covered, plan.needed ? plan.typedLines : typedValueLines(path));
        if (summary && summary !== read.value.summary) this.patchRow(threadId, saved.id, { compaction: { ...read.value, summary } });
      }
    }
    this.emit({ type: "thread", threadId, activeLeafId: cur });
    return cur;
  }

  patchMessage(threadId: string, messageId: string, patch: Partial<Message>): Message | null {
    if (!this.threads.has(threadId)) return this.patchRow(threadId, messageId, patch);
    const t = this.thread(threadId);
    const idx = t.messages.findLastIndex((m) => m.id === messageId);
    if (idx === -1) return null;
    // Same scrub as appendMessage: a patch is a durable write too, and the
    // hydrate that GET /api/bots serves reads the patched record, not the
    // frame the UI already saw.
    const row = t.messages[idx]!;
    const next = ownToolText(redactBotAuthored({ ...row, ...patch, card: patch.card ?? row.card }));
    this.beforeWrite(threadId);
    this.persistThread(threadId, [{ kind: "row", value: next }], () => mdb.updateMessage(threadId, next));
    mdb.afterMessageCommit(() => {
      this.threads.put(threadId, idx, next);
      if (next.comm?.mailKey && next.comm?.peer === "reply") this.indexMail(threadId, next);
      this.emit({ type: "message.patch", threadId, message: next });
    });
    return next;
  }

  /** A waiting answer and its question change together, including on the other PCs. */
  patchTogether(threadId: string, messages: Message[]): void {
    const rows = messages.map(row => ownToolText(redactBotAuthored(row)));
    this.beforeWrite(threadId);
    this.persistThread(threadId, rows.map(value => ({ kind: "row", value })), () => mdb.withMessageTransaction(() => {
      for (const row of rows) mdb.updateMessage(threadId, row);
    }));
    const changes: StoreChange[] = rows.map(message => ({ type: "message.patch", threadId, message }));
    this.updateSyncCache(threadId, changes, undefined);
    for (const change of changes) this.emit(change);
  }

  /** patchMessage for a thread that may not be loaded: reads and writes the one row by key and loads nothing. */
  patchRow(threadId: string, messageId: string, patch: Partial<Message>): Message | null {
    if (this.threads.has(threadId)) return this.patchMessage(threadId, messageId, patch);
    const row = mdb.readMessage(threadId, messageId);
    if (!row) return null;
    const next = redactBotAuthored({ ...row, ...patch, card: patch.card ?? row.card });
    this.beforeWrite(threadId);
    this.persistThread(threadId, [{ kind: "row", value: next }], () => mdb.updateMessage(threadId, next));
    if (next.comm?.mailKey && next.comm?.peer === "reply") this.indexMail(threadId, next);
    this.emit({ type: "message.patch", threadId, message: next });
    return next;
  }

  private indexMail(threadId: string, row: Message): void {
    const bot = this.botByThread(threadId);
    const task = bot && this.taskByThread(bot.id, threadId);
    if (task && indexMailRow(task, row)) this.saveBots();
  }

  bot(id: string) {
    return this.bots.find((b) => b.id === id) ?? null;
  }

  botByThread(threadId: string) {
    return this.bots.find((b) => b.threadId === threadId || b.tasks?.some((t) => t.threadId === threadId)) ?? null;
  }

  /** The bots that run turns on a thread: its room's members or its chat's bot; none once the room or chat is deleted. */
  threadBots(threadId: string): BotRecord[] {
    const group = this.groupByThread(threadId);
    if (group) return group.memberIds.flatMap((id) => this.bot(id) ?? []);
    const bot = this.botByThread(threadId);
    return bot ? [bot] : [];
  }

  conversationForBot(botId: string, threadId: string) {
    const bot = this.bot(botId);
    if (!bot) return null;
    if (this.taskByThread(botId, threadId)) return { bot, group: undefined };
    const group = this.groupByThread(threadId);
    return group?.memberIds.includes(botId) ? { bot, group } : null;
  }

  createBot(
    profile: Partial<
      Pick<BotRecord, "name" | "title" | "description" | "color" | "mascotExpression" | "mascotStyle" | "modelSelection" | "section" | "computer" | "cwd" | "autoApprove">
    > = {},
    opts: {
      /** @deprecated no-op: a new bot's chat starts empty. */
      seedMessages?: boolean;
      job?: string;
      /** Test seam for the packaged-Windows first-run computer default. */
      host?: { platform?: string; packaged?: boolean };
      /** A bot lost with bots.json comes back under its old id. */
      id?: string;
    } = {},
  ): BotRecord {
    const name = profile.name?.trim() || pickBotName(this.bots.map((b) => b.name));
    const job = opts.job?.trim();
    const section = sectionKey(profile.section);
    const computer = profile.computer ?? defaultComputerForNewBot(opts.host);
    const bot: BotRecord = {
      id: opts.id ?? newId(),
      threadId: newId(),
      name,
      title: profile.title ?? (job ? titleFromMessage(job) : ""),
      description: profile.description ?? job ?? "",
      notifications: true,
      color: profile.color ?? "white",
      mascotStyle: profile.mascotStyle ?? nextWinkAvatar(this.bots),
      ...(profile.mascotExpression ? { mascotExpression: profile.mascotExpression } : {}),
      unread: false,
      modelSelection: profile.modelSelection ?? this.defaultSelection(),
      resumeCursors: {},
      createdAt: Math.max(Date.now(), ...this.bots.map((b) => (b.createdAt ?? 0) + 1)),
      ...(computer ? { computer } : {}),
    };
    if (profile.cwd) bot.cwd = profile.cwd;
    if (profile.autoApprove) bot.autoApprove = true;
    if (section) bot.section = section;
    bot.tasks = [{ threadId: bot.threadId, title: UNTITLED_TASK, createdAt: bot.createdAt, resumeCursors: {} }];
    this.replaceBots([bot, ...this.bots], bot.tasks[0]);
    this.emit({ type: "bot", botId: bot.id });
    return bot;
  }

  /** Takes `id` out of every room it can leave. */
  leaveRooms(id: string): void {
    for (const group of this.groups) {
      const patch: Partial<Pick<GroupRecord, "memberIds" | "busyBotId">> = {};
      if (group.busyBotId === id) patch.busyBotId = null;
      if (group.memberIds.includes(id)) {
        // a member edit can't change a DM's pair or empty a room, so those keep the id
        if (!group.dm && group.memberIds.length > 1) patch.memberIds = group.memberIds.filter((memberId) => memberId !== id);
        else this.repairRoomTaskPacketOwners(group);
      }
      if (Object.keys(patch).length) this.patchGroup(group.id, patch);
    }
  }

  deleteBot(id: string): boolean {
    const bot = this.bot(id);
    if (!bot) return false;
    this.replaceBots(this.bots.filter((b) => b.id !== id));
    this.leaveRooms(id);
    // every task's transcript goes with the bot, not just the open one
    for (const threadId of new Set([bot.threadId, ...(bot.tasks ?? []).map((t) => t.threadId)])) {
      this.deleteThreadRecord(threadId);
    }
    // the bot's workspace (files + memory) goes with it — same rule as its
    // transcripts: deleting a bot deletes what it knew
    try {
      removeWorkspace(id);
    } catch {}
    this.emit({ type: "bot.deleted", botId: id });
    return true;
  }

  /** False unless `ids` names every bot exactly once. */
  reorderBots(ids: string[]): boolean {
    const byId = new Map(this.bots.map((bot) => [bot.id, bot]));
    if (ids.length !== byId.size || new Set(ids).size !== ids.length || !ids.every((id) => byId.has(id))) {
      return false;
    }
    this.replaceBots(ids.map((id) => byId.get(id)!));
    this.emit({ type: "bots.order", botIds: ids });
    return true;
  }

  /** False unless `ids` names every group exactly once. */
  reorderGroups(ids: string[]): boolean {
    const byId = new Map(this.groups.map((group) => [group.id, group]));
    if (ids.length !== byId.size || new Set(ids).size !== ids.length || !ids.every((id) => byId.has(id))) {
      return false;
    }
    this.saveGroups(ids.map((id) => byId.get(id)!));
    this.emit({ type: "groups.order", groupIds: ids });
    return true;
  }

  patchBot(id: string, patch: Partial<BotRecord>, opts: { soon?: boolean } = {}): BotRecord | null {
    const bot = this.bot(id);
    if (!bot) return null;
    patch = this.readPatch(bot, patch);
    // Settings Clear is cwd: null. Drop the remembered auto-folder too or
    // the next unpinned task still lands there. Negation uses
    // forgetProjectCwd and leaves an explicit pin alone. The stamp keeps
    // earlier chat lines from re-remembering the folder on a later turn.
    const clearingCwd = Object.prototype.hasOwnProperty.call(patch, "cwd") && patch.cwd == null;
    saveChanges([bot], () => {
      if (patch.unread === false || patch.readAt !== undefined) delete bot.unreadFromId;
      if (patch.unread !== undefined || patch.readAt !== undefined) delete bot.unreadAfterId;
      if (patch.readAt !== undefined) delete bot.readThrough;
      else if (patch.unread === false) {
        bot.readAt = Date.now();
        bot.readThrough = this.activeLeaf(bot.threadId);
      }
      Object.assign(bot, patch);
      if (clearingCwd) {
        delete bot.cwd;
        delete bot.lastProjectCwd;
        const at = Date.now();
        bot.projectFolderClearedAt = at;
        bot.projectFolderClearedThrough = Object.fromEntries(this.tasks(id).flatMap(({ threadId }) => {
          const last = this.lastTypedId(threadId);
          return last ? [[threadId, { id: last, at }]] : [];
        }));
      }
      if (opts.soon) this.saveBotsSoon();
      else if (Object.keys(patch).every((field) => field === "unread" || field === "notice" || field === "readAt")) this.saveList(BOTS_FILE, true);
      else this.saveBots();
    }, () => this.blocked.has(BOTS_FILE));
    this.emit({ type: "bot", botId: id });
    return bot;
  }

  /** The one way runtime state changes. Sets `activity` and derives `busy`
   * from it, so a reader that only knows busy sees the same truth. */
  setActivity(botId: string, activity: BotActivity, activeThreadId?: ThreadId): BotRecord | null {
    const bot = this.bot(botId);
    if (!bot) return null;
    const previousThreadId = bot.busy ? bot.activeThreadId ?? bot.threadId : undefined;
    const busy = ACTIVITY_BUSY.has(activity);
    const nextThreadId = busy ? activeThreadId ?? bot.activeThreadId : undefined;
    const settled = !busy && bot.pendingModelSelection !== undefined;
    if (
      !settled &&
      bot.activity === activity &&
      Boolean(bot.busy) === busy &&
      bot.activeThreadId === nextThreadId
    ) return bot;
    bot.activity = activity;
    bot.busy = busy;
    // Every next turn checks busy before it reads modelSelection.
    applyPendingModel(bot);
    if (nextThreadId) bot.activeThreadId = nextThreadId;
    else delete bot.activeThreadId;
    if (previousThreadId && (!busy || previousThreadId !== (nextThreadId ?? bot.threadId))) {
      // The turn's summary and repair checks still use the chat after it goes idle.
      if (!this.busyThreads().has(previousThreadId)) this.threads.get(previousThreadId);
      this.threads.trim();
    }
    this.saveBotsSoon();
    this.emit({ type: "bot", botId });
    return bot;
  }

  /** Elect one Chief of Staff in its section (or clear one section) as one persisted change.
   * The changed records are returned so the server can update every open
   * window, including the bot that just handed the role over. */
  setChiefOfStaff(id: string | null, section?: string | null): BotRecord[] | null {
    const selected = id ? this.bot(id) : null;
    if (id && !selected) return null;
    const targetSection = sectionKey(selected?.section ?? section);
    const changed: BotRecord[] = [];
    saveChanges(this.bots, () => {
      for (const bot of this.bots) {
        if (sectionKey(bot.section) !== targetSection) continue;
        const next = bot.id === id;
        if (Boolean(bot.chiefOfStaff) === next && !(next && bot.hidden)) continue;
        if (next) {
          bot.chiefOfStaff = true;
          // A section's main contact must stay reachable in the sidebar.
          bot.hidden = false;
        } else {
          bot.chiefOfStaff = false;
        }
        changed.push(bot);
      }
      if (changed.length) this.saveBots();
    });
    for (const bot of changed) this.emit({ type: "bot", botId: bot.id });
    return changed;
  }

  discardRefusedSession(botId: string, threadId: string, instanceId: string) {
    const task = this.taskByThread(botId, threadId);
    if (!task) return;
    task.refusedInstance = instanceId;
    if (task.resumeSeed?.instanceId === instanceId) delete task.resumeSeed;
    this.setResumeCursor(botId, instanceId, undefined, threadId);
  }

  setResumeCursor(botId: string, instanceId: string, cursor: unknown, threadId?: string) {
    const bot = this.bot(botId);
    if (!bot) return;
    // the cursor belongs to the task that produced it, not to the bot
    const task = threadId ? this.taskByThread(botId, threadId) : this.activeTask(botId);
    saveChanges([bot.resumeCursors, ...(task ? [task.resumeCursors] : [])], () => {
      if (task) {
        if (cursor === undefined) delete task.resumeCursors[instanceId];
        else task.resumeCursors[instanceId] = cursor;
      }
      // The legacy mirror follows the task visible in chat, never a detached
      // routine task working in the background.
      if (!threadId || bot.threadId === threadId) {
        if (cursor === undefined) delete bot.resumeCursors[instanceId];
        else bot.resumeCursors[instanceId] = cursor;
      }
      this.saveBotsSoon();
    });
    this.emit({ type: "bot", botId });
  }

  clearAccountSessions(instanceId: string) {
    const changed = clearAccountSessions(this.bots, instanceId);
    if (changed.length) this.saveBots();
    for (const botId of changed) this.emit({ type: "bot", botId });
  }

  /** The system text a resumed session holds: what it started with, plus
   * every change a reminder already brought it. Undefined when unknown. */
  sessionSystem(instanceId: string, cursor: ResumeSeed["cursor"]): string | undefined {
    return readSessionSystem(instanceId, cursor);
  }

  recordSessionSystem(instanceId: string, cursor: ResumeSeed["cursor"], text: string) {
    if (cursor === undefined || this.sessionSystem(instanceId, cursor) === text) return;
    writeSessionSystem(instanceId, cursor, text);
  }

  /** Mark the user send that recycled the provider session so later
   * turns count only tools that landed in the new native session. Also
   * drops `lastInput` — that number described the session we just threw
   * away. */
  markProviderSessionBound(botId: string, threadId: string, messageId: string) {
    const task = this.taskByThread(botId, threadId);
    if (!task || !messageId) return;
    const lastInput = task.usage?.lastInput;
    if (task.providerSessionBoundId === messageId && lastInput === undefined) return;
    saveChanges([task], () => {
      task.providerSessionBoundId = messageId;
      if (task.usage && lastInput !== undefined) {
        const next = { ...task.usage };
        delete next.lastInput;
        task.usage = next;
      }
      this.saveBotsSoon();
    });
    this.emit({ type: "bot", botId });
  }

  /** Drop provider-native session ids for this task so the next turn
   * injects Orbit's prepared transcript instead of `--resume`ing a fat
   * CLI session. Other tasks on the same bot keep their cursors. */
  clearResumeCursors(botId: string, threadId?: string) {
    const bot = this.bot(botId);
    if (!bot) return;
    const task = threadId ? this.taskByThread(botId, threadId) : this.activeTask(botId);
    const mirrorsBot = !threadId || bot.threadId === threadId;
    const taskEmpty = !task || Object.keys(task.resumeCursors).length === 0;
    const botEmpty = !mirrorsBot || Object.keys(bot.resumeCursors).length === 0;
    if (taskEmpty && botEmpty) return;
    saveChanges([bot, ...(task ? [task] : [])], () => {
      if (task) {
        task.resumeCursors = {};
        delete task.resumeSeed;
      }
      if (mirrorsBot) bot.resumeCursors = {};
      this.saveBotsSoon();
    });
    this.emit({ type: "bot", botId });
  }

  /** A bot's working folder changed: unpin every task's folder and drop
   * the resume state that would resurrect an old-rooted CLI session on
   * that thread. CLI sessions persist their creation root, so re-pinning
   * without recycling would lie (Orbit says the new root, the CLI works
   * in the old one). The next turn re-pins from the new bot.cwd (the pin
   * wins in resolveProjectFolder) on a FRESH session. Scoped strictly to
   * this bot's threads — rooms keep their own rules, other bots untouched.
   * The caller compares old vs new first; same value never reaches here. */
  resetTasksForCwdChange(botId: string): void {
    const bot = this.bot(botId);
    if (!bot) return;
    let touched = false;
    saveChanges([bot, ...(bot.tasks ?? [])], () => {
      for (const task of bot.tasks ?? []) {
        if (task.cwd !== undefined) {
          task.cwd = undefined;
          touched = true;
        }
        if (Object.keys(task.resumeCursors).length !== 0) {
          task.resumeCursors = {};
          touched = true;
        }
        if (task.resumeSeed !== undefined) {
          delete task.resumeSeed;
          touched = true;
        }
      }
      if (Object.keys(bot.resumeCursors).length !== 0) {
        bot.resumeCursors = {};
        touched = true;
      }
      if (touched) this.saveBots();
    });
    if (!touched) return;
    this.emit({ type: "bot", botId });
  }

  markResumeSeeded(botId: string, threadId: string, seed: ResumeSeed) {
    const task = this.taskByThread(botId, threadId);
    if (!task) return;
    const current = task.resumeSeed;
    if (!task.refusedInstance && current && current.instanceId === seed.instanceId && current.cursor === seed.cursor && current.compactionId === seed.compactionId &&
      current.nativeReplay === seed.nativeReplay && current.handoff === seed.handoff) return;
    delete task.refusedInstance;
    task.resumeSeed = { ...seed };
    this.saveBotsSoon();
  }

  /** Keep a settled turn's prompt sizes under the session it ran on. A cursor
   * the record does not name is a new session, so its first report is where
   * that session started. The window belongs to the model, not the session. */
  recordNativePrompt(
    botId: string,
    threadId: string,
    instanceId: string,
    prompt: { first: number; last: number },
    contextWindow?: number,
  ) {
    const task = this.taskByThread(botId, threadId);
    const cursor = task?.resumeCursors[instanceId];
    if (!task || cursor === undefined) return undefined;
    const same = task.nativePrompt?.cursor === cursor ? task.nativePrompt : undefined;
    const window = contextWindow && task.lastModel ? { model: task.lastModel, tokens: contextWindow } : task.nativePrompt?.window;
    saveChanges([task], () => {
      task.nativePrompt = { cursor, first: same?.first ?? prompt.first, last: prompt.last, growth: prompt.last - (same?.last ?? prompt.first), window };
      this.saveBotsSoon();
    });
    return task.nativePrompt;
  }

  markShortened(botId: string, threadId: string, instanceId: string, cursor: string) {
    const task = this.taskByThread(botId, threadId);
    if (!task) return;
    saveChanges([task], () => {
      task.shortened = { ...task.shortened, [instanceId]: cursor };
      this.saveBotsSoon();
    });
  }

  clearShortened(botId: string, threadId: string, instanceId: string, cursor: string) {
    const marks = this.taskByThread(botId, threadId)?.shortened;
    if (!marks || marks[instanceId] !== cursor) return;
    saveChanges([marks], () => {
      delete marks[instanceId];
      this.saveBotsSoon();
    });
  }

  /** What a resumed session holds: its system text and the marks it was told since. Undefined when unknown. */
  toldSession(botId: string, threadId: string, instanceId: string, cursor: ResumeSeed["cursor"]): { system: string; told: string[] } | undefined {
    const system = cursor === undefined ? undefined : this.sessionSystem(instanceId, cursor);
    const told = this.taskByThread(botId, threadId)?.told?.[instanceId];
    return system === undefined ? undefined : { system, told: told && told.cursor === cursor ? told.marks : [] };
  }

  clearTold(botId: string, threadId: string, instanceId: string, cursor: string) {
    const told = this.taskByThread(botId, threadId)?.told;
    if (told?.[instanceId]?.cursor !== cursor) return;
    saveChanges([told], () => {
      delete told[instanceId];
      this.saveBotsSoon();
    });
  }

  markTold(botId: string, threadId: string, instanceId: string, cursor: ResumeSeed["cursor"], marks: readonly string[]) {
    const task = this.taskByThread(botId, threadId);
    if (!task) return;
    const before = task.told?.[instanceId];
    saveChanges([task], () => {
      task.told = { ...task.told, [instanceId]: { cursor, marks: [...new Set([...(before && before.cursor === cursor ? before.marks : []), ...marks])] } };
      this.saveBotsSoon();
    });
  }

  /** Repoint saved bot selections and task continuity from a retired model id. */
  renameModel(instanceIds: string[], from: string, to: string, options: { resetSession?: boolean } = {}) {
    // trashed records move too, so a restore never brings back a retired id
    const trashed = new Set(this.trash.entries.map((entry) => entry.record));
    const bots = [...this.bots, ...trashed];
    const records = bots.flatMap(b => [
      b.modelSelection, ...(b.pendingModelSelection ? [b.pendingModelSelection] : []), b.resumeCursors,
      ...(b.tasks ?? []).flatMap(task => [task, task.resumeCursors]),
    ]);
    const moved = new Set<BotRecord>();
    saveChanges(records, () => {
      for (const b of bots) {
        if (b.modelSelection && instanceIds.includes(b.modelSelection.instanceId) && b.modelSelection.model === from) {
          b.modelSelection.model = to;
          moved.add(b);
        }
        if (b.pendingModelSelection && instanceIds.includes(b.pendingModelSelection.instanceId) && b.pendingModelSelection.model === from) {
          b.pendingModelSelection.model = to;
          moved.add(b);
        }
        for (const task of b.tasks ?? []) {
          if (task.lastInstanceId === undefined || !instanceIds.includes(task.lastInstanceId) || task.lastModel !== from) continue;
          task.lastModel = to;
          moved.add(b);
          if (options.resetSession) {
            const cursor = task.resumeCursors[task.lastInstanceId];
            delete task.resumeCursors[task.lastInstanceId];
            if (task.resumeSeed?.instanceId === task.lastInstanceId && (cursor === undefined || task.resumeSeed.cursor === cursor)) delete task.resumeSeed;
            delete task.nativePrompt;
            if (b.threadId === task.threadId) delete b.resumeCursors[task.lastInstanceId];
            delete task.providerSessionBoundId;
          }
        }
      }
      if ([...moved].some((b) => !trashed.has(b))) this.saveBots();
      if ([...moved].some((b) => trashed.has(b))) this.trash.save();
    });
  }

  holdPaneNotes(botId: string, threadId: string, ids: readonly string[]) {
    const task = this.taskByThread(botId, threadId);
    if (!task || !ids.length) return;
    const pending = new Set(task.paneNotesPendingIds);
    const before = pending.size;
    for (const id of ids) pending.add(id);
    if (pending.size === before) return;
    saveChanges([task], () => {
      task.paneNotesPendingIds = [...pending];
      task.paneNotesDeliveredId ??= null;
      this.saveBotsSoon();
    });
  }

  markPaneNotesDelivered(botId: string, threadId: string, noteId: string | undefined, accepted: readonly string[] = []) {
    const task = this.taskByThread(botId, threadId);
    if (!task) return;
    let next = noteId ?? task.paneNotesDeliveredId ?? null;
    saveChanges([task], () => {
      if (accepted.length && task.paneNotesPendingIds) {
        const sent = new Set(accepted);
        const remaining = task.paneNotesPendingIds.filter((id) => !sent.has(id));
        if (remaining.length) task.paneNotesPendingIds = remaining;
        else delete task.paneNotesPendingIds;
      } else if (task.paneNotesDeliveredId === next && !task.paneNotesSkippedId) return;
      // A newer steer may already have advanced the watermark, even for peer-only mail.
      if (accepted.length && noteId && task.paneNotesDeliveredId && task.paneNotesDeliveredId !== noteId) {
        next = this.findLastOnPath(threadId, (row) => row.id === noteId || row.id === task.paneNotesDeliveredId)?.id ?? task.paneNotesDeliveredId;
      }
      task.paneNotesDeliveredId = next;
      delete task.paneNotesSkippedId;
      this.saveBotsSoon();
    });
  }

  markReactionsDelivered(botId: string, threadId: string, keys: string[]) {
    const task = this.taskByThread(botId, threadId);
    const same = task?.reactionsDelivered?.length === keys.length && keys.every((key, i) => task.reactionsDelivered?.[i] === key);
    if (!task || same) return;
    saveChanges([task], () => {
      task.reactionsDelivered = keys;
      this.saveBotsSoon();
    });
  }

  /** Marks a steer carried, added once the model took it in; keeps what a later dispatch recorded. */
  addReactionsDelivered(botId: string, threadId: string, keys: string[]) {
    if (!keys.length) return;
    const delivered = this.taskByThread(botId, threadId)?.reactionsDelivered ?? [];
    this.markReactionsDelivered(botId, threadId, [...new Set([...delivered, ...keys])]);
  }

  markPaneNotesSkipped(botId: string, threadId: string, noteId: string) {
    const task = this.taskByThread(botId, threadId);
    if (!task || task.paneNotesSkippedId === noteId) return;
    saveChanges([task], () => {
      task.paneNotesSkippedId = noteId;
      this.saveBots();
    });
  }

  /** Record which instance just took a turn on this task. Called at
   * dispatch, not at cursor time — transcript-replay engines never
   * produce a cursor, and they still count as having run last. */
  markTaskDispatched(botId: string, threadId: string, instanceId: string, model: string) {
    const task = this.taskByThread(botId, threadId);
    if (!task || (task.lastInstanceId === instanceId && task.lastModel === model)) return;
    saveChanges([task], () => {
      task.lastInstanceId = instanceId;
      task.lastModel = model;
      this.saveBotsSoon();
    });
  }

  /** Bank one settled turn onto its task. Called once per turn.completed;
   * the running per-driver token indicator is deliberately not used here
   * because its meaning differs by driver. */
  addTaskUsage(
    botId: string,
    threadId: string,
    turn: { input?: number; output?: number; cachedInput?: number; costUsd: number | null },
  ): TaskUsage | null {
    const task = this.taskByThread(botId, threadId);
    if (!task) return null;
    const prev: TaskUsage = { input: 0, output: 0, costUsd: null, turns: 0, ...task.usage };
    const cost = typeof turn.costUsd === "number" && Number.isFinite(turn.costUsd) ? turn.costUsd : null;
    const prevCost = typeof prev.costUsd === "number" ? prev.costUsd : null;
    // providers occasionally report NaN or a negative on a partial turn —
    // never let that poison a running tally
    const clean = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0);
    // the cached share exists on a record only once a driver has reported
    // it — a driver that never does leaves the record shaped as before
    const cachedKnown = typeof prev.cachedInput === "number" || typeof turn.cachedInput === "number";
    const prevInput = clean(prev.input);
    const turnInput = clean(turn.input);
    const nextCachedInput = Math.min(clean(prev.cachedInput), prevInput)
      + Math.min(clean(turn.cachedInput), turnInput);
    const lastInput = turnInput > 0 ? turnInput : prev.lastInput;
    saveChanges([task], () => {
      task.usage = {
        input: prevInput + turnInput,
        output: prev.output + clean(turn.output),
        ...(cachedKnown ? { cachedInput: nextCachedInput } : {}),
        ...(lastInput !== undefined ? { lastInput } : {}),
        costUsd: cost === null ? prevCost : (prevCost ?? 0) + cost,
        turns: prev.turns + 1,
      };
      this.saveBotsSoon();
    });
    this.emit({ type: "bot", botId });
    return task.usage!;
  }

  /** The folder a task's turn runs in. Pins on first call from the bot's
   * current folder — unless the task already has a session (a thread from
   * before folders existed), which pins to the default so the folder can't
   * move under it. Returns the pinned value: a path, or null for default. */
  pinTaskCwd(botId: string, threadId: string, fallbackCwd?: string, opts: { none?: boolean } = {}): string | null {
    const bot = this.bot(botId);
    const task = bot ? this.taskByThread(botId, threadId) : undefined;
    if (!bot || !task) return null;
    if (opts.none) {
      if (task.cwd !== null) {
        saveChanges([task], () => {
          task.cwd = null;
          this.saveBotsSoon();
        });
        this.emit({ type: "bot", botId });
      }
      return null;
    }
    if (task.cwd === undefined) {
      saveChanges([task], () => {
        task.cwd = Object.keys(task.resumeCursors).length === 0 ? (bot.cwd ?? fallbackCwd ?? null) : null;
        this.saveBotsSoon();
      });
      this.emit({ type: "bot", botId });
    }
    return task.cwd ?? null;
  }

  /** Remember the project this bot last resolved from chat. Does not set
   * `cwd` (that remains the explicit pin) and does not remount this task.
   * Clients see it as `rememberedProjectCwd` — next-task only. */
  rememberProjectCwd(botId: string, cwd: string): void {
    const bot = this.bot(botId);
    if (!bot || !cwd || bot.lastProjectCwd === cwd) return;
    saveChanges([bot], () => {
      bot.lastProjectCwd = cwd;
      this.saveBotsSoon();
    });
  }

  rememberRepos(botId: string, repos: string[]): void {
    const bot = this.bot(botId);
    if (!bot) return;
    saveChanges([bot], () => {
      bot.knownRepos = repos;
      this.saveBotsSoon();
    });
  }

  /** Drop a remembered project so a ruled-out folder does not stick. */
  forgetProjectCwd(botId: string): void {
    const bot = this.bot(botId);
    if (!bot?.lastProjectCwd) return;
    saveChanges([bot], () => {
      delete bot.lastProjectCwd;
      this.saveBotsSoon();
    });
  }

  /** The folder a room's member turns run in. Pins on the first turn that
   * dispatches, from the room's `cwd` at that moment. Pinned, not read
   * live, for the same reason tasks pin (see pinTaskCwd): engines key
   * their sessions and files to the folder a thread starts in, and a room
   * lives on ONE thread forever — so changing the room's folder applies to
   * future rooms, never under a room that already started working
   * somewhere. Returns the pinned value: a path, or null = each member's
   * own default. */
  pinGroupCwd(groupId: string, threadId?: string): string | null {
    const group = this.group(groupId);
    if (!group) return null;
    const task = threadId ? this.groupTaskByThread(groupId, threadId) : this.activeGroupTask(groupId);
    // Direct-message channels retain the original single-thread contract.
    if (!task) {
      if (!group.dm) return null;
      if (group.pinnedCwd === undefined) {
        saveChanges([group], () => {
          group.pinnedCwd = group.cwd ?? null;
          this.saveGroups();
        });
        this.emit({ type: "group", groupId: group.id });
      }
      return group.pinnedCwd ?? null;
    }
    if (task.pinnedCwd === undefined) {
      saveChanges([group, task], () => {
        task.pinnedCwd = group.cwd ?? null;
        if (group.threadId === task.threadId) group.pinnedCwd = task.pinnedCwd;
        this.saveGroups();
      });
      this.emit({ type: "group", groupId: group.id });
    }
    return task.pinnedCwd ?? null;
  }

  // ── tasks ─────────────────────────────────────────────────────────────
  /** The first thing the human asked in a thread — a task's natural name. */
  private firstUserLine(threadId: string): string | null {
    const group = this.groupByThread(threadId);
    const text = (!group || group.hosted) && mdb.storedHead(threadId) !== undefined
      ? mdb.firstUserText(threadId)
      : mdb.firstRoomQuestion(threadId) ?? this.messagesFor(threadId).find((m) => m.role === "user" && m.kind === "text" && m.text?.trim())?.text;
    return text ? titleFromMessage(text) : null;
  }

  tasks(botId: string): TaskRecord[] {
    return this.bot(botId)?.tasks ?? [];
  }

  activeTask(botId: string): TaskRecord | undefined {
    const bot = this.bot(botId);
    return bot?.tasks?.find((t) => t.threadId === bot.threadId);
  }

  taskByThread(botId: string, threadId: string): TaskRecord | undefined {
    return this.bot(botId)?.tasks?.find((t) => t.threadId === threadId);
  }

  /** Resolve the thread that was in flight when this process died. 1:1 tasks
   * stay on the bot record; room turns live on the channel thread. */
  private crashRecoveryTarget(botId: string, threadId: string | null): { threadId: string; turnsAtWrite: number } | null {
    if (threadId) {
      const task = this.taskByThread(botId, threadId);
      if (task) return { threadId: task.threadId, turnsAtWrite: task.usage?.turns ?? 0 };
      // read nothing here: the count only seeds a thread with no record, where it was always 0
      if (this.conversationForBot(botId, threadId)) return { threadId, turnsAtWrite: 0 };
      return null;
    }
    const task = this.activeTask(botId);
    return task ? { threadId: task.threadId, turnsAtWrite: task.usage?.turns ?? 0 } : null;
  }

  private repairRoomTaskPacketOwner(group: GroupRecord, threadId: string): TaskResumePacket | null {
    if (!this.taskPackets.has(threadId)) {
      try {
        this.taskPackets.set(threadId, this.readTaskRecord(threadId));
      } catch (error) {
        // writes nothing: the next read of this thread runs the repair again
        console.error(`task state: owner repair for ${threadId} waits for its record to read`, error);
        return null;
      }
    }
    const packet = this.taskPackets.get(threadId);
    if (!packet) return null;
    if (group.memberIds.includes(packet.botId) && this.bot(packet.botId)) return packet;
    if (this.ownerUnread(packet)) return null;
    const botId = group.memberIds.find((memberId) => Boolean(this.bot(memberId)));
    if (!botId) {
      this.taskPackets.set(threadId, null);
      try {
        deleteTaskResumePacket(threadId);
      } catch {}
      this.emit({ type: "task.packet", threadId });
      return null;
    }
    let saved: TaskResumePacket;
    try {
      saved = this.savePacket({ ...packet, botId });
    } catch {
      return null;
    }
    this.emit({ type: "task.packet", threadId });
    return saved;
  }

  /** The bot list did not load, so the record's bot may only be missing until the next start. */
  private ownerUnread(packet: TaskResumePacket): boolean {
    return this.botsFile === "unreadable" && !this.bot(packet.botId);
  }

  private repairRoomTaskPacketOwners(group: GroupRecord): void {
    if (group.dm) return;
    for (const threadId of new Set([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)])) {
      this.repairRoomTaskPacketOwner(group, threadId);
    }
  }

  /** The disk read of a record; one that failed throws again without a read for a few seconds. */
  private readTaskRecord(threadId: string): TaskResumePacket | null {
    return this.failedTaskReads.read(threadId, () => readTaskResumePacket(threadId));
  }

  taskPacket(threadId: string): TaskResumePacket | null {
    const crash = this.crashMarks.get(threadId);
    if (crash) {
      this.crashMarks.delete(threadId);
      try {
        this.markCrash(crash.botId, threadId, crash.turnsAtWrite);
      } catch (error) {
        this.crashMarks.set(threadId, crash);
        throw error;
      }
    }
    if (!this.taskPackets.has(threadId)) {
      // an unknown thread may be a trashed bot's, so its null is not cached past a restore
      if (!this.botByThread(threadId) && !this.groupByThread(threadId)) return null;
      this.taskPackets.set(threadId, this.readTaskRecord(threadId));
    }
    const packet = this.taskPackets.get(threadId);
    if (!packet) return null;
    if (this.conversationForBot(packet.botId, threadId)) return structuredClone(packet);
    const group = this.groupByThread(threadId);
    const repaired = group && !group.dm ? this.repairRoomTaskPacketOwner(group, threadId) : null;
    return repaired ? structuredClone(repaired) : null;
  }

  /** Open asks the bot's other owner chats hold, newest copy of each, minus the ones this chat already has; none for or from a room or routine thread in notOwner. */
  otherChatAsks(botId: string, threadId: string, notOwner: ReadonlySet<string>): TaskAsk[] {
    const bot = this.bot(botId);
    if (!bot || notOwner.has(threadId)) return [];
    const own = this.taskPacket(threadId)?.asks ?? [];
    const threads = new Set([bot.threadId, ...(bot.tasks ?? []).map((task) => task.threadId)]);
    threads.delete(threadId);
    // a chat whose record will not read sits out this turn's nudge
    const records = [...threads].filter((id) => !notOwner.has(id)).map((id) => viewTaskState(id, (thread) => this.taskPacket(thread))).filter((record) => record !== undefined);
    return latestTaskAsks(records, (ask) => ask.ask).filter((ask) => isOpenAsk(ask) && !own.some((mine) => mine.at === ask.at && mine.ask === ask.ask && sameTaskAsk(mine, ask)));
  }

  /** The question cards open on the path up to `leaf` of a chat not loaded, oldest first; undefined for a loaded one, and while older rows are still being noted after an update. */
  openCards(threadId: string, leaf: string | null | undefined): Message[] | undefined {
    if (this.threads.has(threadId) || leaf === undefined) return undefined;
    const asking = maybeAsking([threadId]);
    return asking && (leaf && asking.length ? openAskCards(threadId, leaf) : []);
  }

  /** The bot's question cards still open in its other chats and its groups, each with the chat it stands in; undefined while older rows are still being noted after an update. */
  otherChatCards(botId: string, threadId: string): OpenCard[] | undefined {
    const bot = this.bot(botId);
    if (!bot) return [];
    const groups = this.groups.filter((group) => group.memberIds.includes(botId));
    const threads = new Set([bot, ...groups].flatMap((chat) => [chat.threadId, ...(chat.tasks ?? []).map((task) => task.threadId)]));
    threads.delete(threadId);
    const asking = maybeAsking(threads);
    if (!asking) return undefined;
    const cards: OpenCard[] = [];
    for (const id of asking) {
      const head = this.threads.has(id) ? this.thread(id).activeLeafId : this.diskHead(id);
      if (!head) continue;
      const open = openAskCards(id, head);
      if (!open) return undefined;
      const group = this.groupByThread(id)?.name;
      const title = [bot, ...groups].flatMap((chat) => chat.tasks?.find((task) => task.threadId === id)?.title ?? [])[0];
      for (const card of open) if ((card.from?.botId ?? botId) === botId) cards.push({ threadId: id, card, group, title });
    }
    return cards;
  }

  /** `staged` is a send's write: readers have the record at once, and settleTaskPacket pays its fsync after the dispatch. `seen` holds the asks of queued records this one replaced and the closed asks its update trimmed. */
  writeTaskPacket(packet: TaskResumePacket, opts: { staged?: boolean } = {}, seen: readonly TaskAsk[] = []): TaskResumePacket | null {
    if (!this.conversationForBot(packet.botId, packet.threadId)) return null;
    const held = this.botsFile === "unreadable" ? this.taskPackets.get(packet.threadId) ?? this.readTaskRecord(packet.threadId) : null;
    if (held && this.ownerUnread(held)) return null;
    const saved = this.savePacket(packet, opts, seen);
    this.emit({ type: "task.packet", threadId: packet.threadId });
    const receipt = structuredClone(saved);
    if (opts.staged) this.stagedPackets.set(receipt, saved);
    return receipt;
  }

  /** The sender is about to get its receipt: until the turn begins, the record on disk offers Continue should this process end. */
  oweTurn(threadId: string, lineId: string, botId: string): void {
    const owed = this.owed.get(threadId) ?? { lines: new Map<string, string>(), marked: false, cut: false, prior: this.taskPackets.get(threadId) ?? null };
    owed.lines.set(lineId, botId);
    owed.cut ||= owed.lines.size > 1;
    this.owed.set(threadId, owed);
  }

  /** The next bot of a group gets the owed line ready. */
  passOwedTurn(threadId: string, lineId: string | undefined, botId: string): void {
    const owed = this.owed.get(threadId);
    const packet = this.taskPackets.get(threadId);
    if (!owed || !lineId || !owed.lines.has(lineId) || !packet || (owed.marked && owed.lines.get(lineId) === botId)) return;
    const previous = owed.lines.get(lineId)!;
    owed.lines.set(lineId, botId);
    try {
      this.savePacket(packet, { staged: true });
    } catch (error) {
      owed.lines.set(lineId, previous);
      throw error;
    }
  }

  /** The sender took this line back, or stopped it: an older unfinished one is offered again. */
  withdrawOwedTurn(botId: string, sendId: string, stopped = false): void {
    for (const [threadId, owed] of this.owed) {
      const { lines, prior } = owed;
      const lineId = [...lines].find(([id, owner]) => {
        const row = owner === botId ? this.row(threadId, id) : undefined;
        return row && [row.sendId, row.queueId].includes(sendId);
      })?.[0];
      if (!lineId) continue;
      if (!stopped) this.patchRow(threadId, lineId, { takenBack: true });
      // the mark changes the open list, so a packet read before it would undo that
      const packet = this.taskPackets.get(threadId);
      if (!packet) continue;
      const older = isRecoveringPacket(prior);
      if (older) owed.withdrawn = { ...prior!, asks: packet.asks, lastAskId: packet.lastAskId, checkedAt: packet.checkedAt };
      // left unsettled, the next line's prompt would name it as unfinished
      else owed.withdrawn = packet.instructionId === lineId ? { ...packet, settledInstructionId: lineId } : packet;
      this.endOwedTurn(threadId, lineId);
      if (older) this.emit({ type: "task.packet", threadId });
    }
  }

  endOwedTurn(threadId: string, lineId?: string): void {
    const owed = this.owed.get(threadId);
    if (!owed || (lineId && !owed.lines.delete(lineId))) return;
    if (!lineId) owed.lines.clear();
    const packet = owed.withdrawn ?? this.taskPackets.get(threadId);
    try {
      if ((owed.marked || owed.withdrawn) && packet) this.savePacket(packet);
    } catch (error) {
      if (!lineId || owed.withdrawn) throw error;
      console.error("task state: owed turn not cleared", error);
    }
    if (!owed.lines.size) this.owed.delete(threadId);
  }

  owedTurns(): Array<{ threadId: string; botId: string; lineId: string }> {
    return [...this.owed].flatMap(([threadId, { lines }]) => [...lines].map(([lineId, botId]) => ({ threadId, botId, lineId })));
  }

  // every packet write comes through here, so an ask a write drops is logged, never lost silently
  private savePacket(packet: TaskResumePacket, opts: { staged?: boolean; settle?: boolean } = {}, seen: readonly TaskAsk[] = []): TaskResumePacket {
    const before = this.taskPackets.has(packet.threadId) ? this.taskPackets.get(packet.threadId) : this.readTaskRecord(packet.threadId);
    const owed = this.owed.get(packet.threadId);
    const lines = [...owed?.lines ?? []].map(([lineId, botId]) => ({ botId, lineId }));
    const marked = lines.length > 0 && (opts.settle ? owed?.marked === true : packet.flushReason === "progress");
    const kept: TaskResumePacket = marked ? { ...packet, botId: lines[0]!.botId, flushReason: "crash" } : packet;
    if (owed?.cut && !opts.settle && packet.flushReason === "progress") saveCutOffBots(kept, lines);
    // a turn that goes on after a restart updates the record: the bots it was cut off with stay named
    const cutOff = before && before.updatedAt !== packet.updatedAt && before.instructionId === packet.instructionId && packet.flushReason !== "stop" && [before, packet].every(isRecoveringPacket) ? cutOffBots(before) : [];
    if (cutOff.length) saveCutOffBots(packet, cutOff);
    const written = opts.settle ? settleTaskResumePacket(packet.threadId) ?? packet : opts.staged ? stageTaskResumePacket(kept) : writeTaskResumePacket(kept);
    if (owed && !opts.settle) {
      owed.marked = marked;
      delete owed.withdrawn;
      if (!lines.length) this.owed.delete(packet.threadId);
    }
    const saved = marked ? { ...written, botId: packet.botId, flushReason: packet.flushReason } : written;
    this.taskPackets.set(packet.threadId, saved);
    logDroppedAsks(saved, before?.asks, seen, packet.asks);
    this.logDoneWork(before, packet, seen);
    return saved;
  }

  // closes, parks, finished notes and skipped steps go to the bot's done log, never a joined room's; the owner's words ride only when he typed them
  private logDoneWork(before: TaskResumePacket | null | undefined, packet: TaskResumePacket, seen: readonly TaskAsk[]): void {
    try {
      const said = () => {
        const message = packet.instructionId ? this.row(packet.threadId, packet.instructionId) : undefined;
        // a pasted block or an attached file's tag is not the owner's words
        return message && typedByHost(message) ? typedText(message.text ?? "").trim() || undefined : undefined;
      };
      const writer = packet.updatedBy === "bot" ? this.bot(packet.botId)?.name ?? packet.botId : "Wink";
      const lines = doneLines(before, packet, seen, { writer, said });
      if (lines.length && !roomTaskThreads().has(packet.threadId)) appendDoneLog(packet.botId, lines);
    } catch (error) {
      console.error("task state: done log failed", error);
    }
  }

  settleTaskPacket(threadId: string, receipt?: TaskResumePacket | null): void {
    const staged = this.taskPackets.get(threadId);
    if (receipt !== undefined && (!receipt || this.stagedPackets.get(receipt) !== staged)) return;
    try {
      if (staged) this.savePacket(staged, { settle: true });
    } catch (error) {
      console.error("task state: settle failed", error);
    }
  }

  /** A fresh context on the same bot: new thread, new session, same
   * persona/tools/computer. Becomes the active task. */
  createTask(botId: string, title?: string, activate = true, notesFrom?: TaskRecord["notesFrom"], claim?: (threadId: string) => void): TaskRecord | null {
    const bot = this.bot(botId);
    if (!bot) return null;
    const task: TaskRecord = {
      threadId: newId(),
      title: title?.trim() || UNTITLED_TASK,
      createdAt: Date.now(),
      resumeCursors: {},
      ...(notesFrom ? { notesFrom } : activate ? {} : { detached: true as const }),
    };
    saveChanges([bot], () => {
      bot.tasks = [task, ...(bot.tasks ?? [])];
      if (activate) {
        bot.threadId = task.threadId;
        bot.resumeCursors = {}; // legacy mirror follows the active task
      }
      // saving the title tells other PCs of the chat, unless its owner holds it by then
      claim?.(task.threadId);
      this.persistTask(task);
      this.saveBots();
    });
    this.emit({ type: "bot", botId });
    return task;
  }

  /** Take a task's transcript from another device. Provider sessions are
   * per device, so the next turn replays the transcript instead. `follow`
   * makes it the active task when it is newer or the active one is empty, which
   * is then dropped; the caller vouches no turn is starting. */
  adoptSyncedTask(
    botId: string,
    task: Pick<TaskRecord, "threadId" | "title" | "createdAt">,
    messages: Message[],
    activeLeafId: string | null,
    follow = false,
  ): TaskRecord | null {
    const bot = this.bot(botId);
    if (!bot) return null;
    const { threadId } = task;
    if (messages.length) this.importOldFile(threadId);
    const newest = (list: Message[], floor: number) => list.reduce((max, m) => Math.max(max, m.at), floor);
    const current = bot.threadId;
    const empty = this.messagesFor(current).length === 0 && !this.oldFileWaits(current);
    const followed = follow && !bot.busy && current !== threadId
      && (empty || newest(messages, -Infinity) > newest(this.messagesFor(current), this.activeTask(botId)?.createdAt ?? 0));
    const t = this.thread(threadId);
    const receipts = new Map(t.messages.filter(message => message.mailbox).map(message => [message.id, message.mailbox]));
    messages = messages.map(message => receipts.has(message.id) ? { ...message, mailbox: receipts.get(message.id) } : message);
    messages = syncedRows(messages, t.messages);
    const before = new Map(t.messages.map((m) => [m.id, JSON.stringify(m)]));
    mdb.replaceThread(threadId, messages, activeLeafId);
    this.threads.reset(threadId, messages);
    t.activeLeafId = activeLeafId ?? messages.at(-1)?.id ?? null;
    let record = this.taskByThread(botId, threadId);
    saveChanges([bot, ...(record ? [record] : [])], () => {
      if (record) {
        record.title = task.title;
        record.resumeCursors = {};
        delete record.lastInstanceId;
        delete record.providerSessionBoundId;
        delete record.resumeSeed;
      } else {
        record = { threadId, title: task.title, createdAt: task.createdAt, resumeCursors: {} };
        const tasks = [...(bot.tasks ?? [])];
        const at = tasks.findIndex((candidate) => candidate.createdAt < task.createdAt);
        tasks.splice(at < 0 ? tasks.length : at, 0, record);
        bot.tasks = tasks;
      }
      rebuildMailIndex(record, messages);
      if (followed) bot.threadId = threadId;
      if (bot.threadId === threadId) bot.resumeCursors = {};
      if (followed && empty) this.dropEmptyTask(bot, current);
      this.saveBots();
    });
    for (const message of messages) {
      const prior = before.get(message.id);
      if (prior === undefined) this.emit({ type: "message", threadId, message, imported: true });
      else if (prior !== JSON.stringify(message)) this.emit({ type: "message.patch", threadId, message });
    }
    if (t.activeLeafId) this.emit({ type: "thread", threadId, activeLeafId: t.activeLeafId });
    this.emit(followed ? { type: "bot", botId, switched: true } : { type: "bot", botId });
    return record!;
  }

  /** Whether a page of synced changes moves the active path under a resumable session; row ids when the sync worker must tell. */
  syncPathChange(botId: string, threadId: string, changes: SyncChange[]): boolean | string[] {
    const task = this.taskByThread(botId, threadId);
    const bot = this.bot(botId);
    const resumable = task && (Object.keys(task.resumeCursors ?? {}).length || task.lastInstanceId || task.providerSessionBoundId || task.resumeSeed
      || (bot?.threadId === threadId && Object.keys(bot.resumeCursors ?? {}).length));
    return resumable ? mdb.withMessageTransaction((db) => syncPathChanged(db, threadId, changes)) : false;
  }

  commitSyncImport(write: (db: DatabaseSync) => () => void): void {
    const publish = (work: () => void) => this.applySyncImport(work);
    publish(() => mdb.withMessageTransaction((db) => {
      const show = write(db);
      mdb.afterMessageCommit(() => publish(show));
    }, publish));
  }

  saveBeside(threadId: string, rows: Message[]): void {
    this.commitSyncImport((db) => {
      const { events } = this.writeSyncPage(threadId, rows.map(value => ({ cursor: 0, kind: "row", rowId: value.id, value, conflict: false })), db);
      return () => {
        this.updateSyncCache(threadId, events, undefined);
        for (const event of events) if (event.type === "message") {
          this.indexMail(threadId, event.message);
          this.emit({ ...event, beside: true });
        }
      };
    });
  }

  writeSyncPage(threadId: string, changes: SyncChange[], db: DatabaseSync, undo?: Array<string | Message>) {
    const events: StoreChange[] = [];
    const questions = new Map<string, { message: Message }>();
    let metadata: Pick<TaskRecord, "title" | "createdAt"> | undefined;
    let leaf: string | null | undefined;
    const moved = new Set<string>();
    for (const change of changes) {
      if (change.kind === "metadata") {
        // SAFETY: The sync engine validates metadata before adding a change page.
        metadata = change.value as Pick<TaskRecord, "title" | "createdAt">;
      } else if (change.kind === "row") {
        // SAFETY: The sync engine validates each row before adding a change page.
        const copy = structuredClone(change.value as Message);
        const stored = mdb.readMessage(threadId, copy.id);
        // A reaction from an older PC can still carry a withdrawn answer.
        if (change.conflict && !change.choicesMerged && stored?.card?.askUser && copy.card?.askUser && copy.reactions && !stored.card.answered && copy.card.answered) {
          copy.card = { ...copy.card, answered: stored.card.answered };
        }
        const message = syncedRow(copy, stored);
        if (!mdb.applySyncedRows(threadId, [message], undefined, db)) continue;
        undo?.push(stored ?? message.id);
        if (stored && (stored.parentId ?? null) !== (message.parentId ?? null)) moved.add(message.id);
        const question = questions.get(message.id);
        if (question) {
          question.message = message;
          continue;
        }
        const event: StoreChange = stored ? { type: "message.patch", threadId, message, imported: true } : { type: "message", threadId, message, imported: true };
        if (message.card?.askUser) questions.set(message.id, event);
        events.push(event);
      } else if (change.kind === "head") {
        // SAFETY: The sync engine accepts only a string or null for branch heads.
        leaf = change.value as string | null;
        mdb.applySyncedRows(threadId, [], leaf, db);
        if (leaf) events.push({ type: "thread", threadId, activeLeafId: leaf });
      }
    }
    // an open group's window is put right at the end, and may not hold that row
    const end = this.groupByThread(threadId) && (leaf === undefined && moved.size ? mdb.storedHead(threadId) : leaf);
    const row = end && !events.some((event) => "message" in event && event.message.id === end) && mdb.readMessage(threadId, end);
    if (row) events.unshift({ type: "message.patch", threadId, message: row, imported: true });
    if (end) events.push({ type: "thread", threadId, activeLeafId: end });
    const last = events.findLast((event) => event.type === "thread");
    const page = events.filter((event) => event.type !== "thread" || event === last);
    if (!moved.size) return { events: page, metadata, leaf };
    // New rows first and the end last: in between, a window would drop lines that are on their way.
    const patched = new Map(page.flatMap((event) => event.type === "message.patch" ? [[event.message.id, event] as const] : []));
    for (const [id, event] of patched) if (moved.has(id)) event.moved = true;
    // a row's parent goes before it
    const parents = new Map(page.flatMap((event) => "message" in event ? [[event.message.id, event.message.parentId] as const] : []));
    const down = new Set<StoreChange>();
    for (const id of patched.keys()) {
      const line = new Set<string>();
      for (let at: string | null | undefined = id; at && !line.has(at) && !(patched.has(at) && down.has(patched.get(at)!)); at = parents.get(at)) line.add(at);
      for (const row of [...line].reverse()) if (patched.has(row)) down.add(patched.get(row)!);
    }
    return { events: [...page.filter((event) => event.type === "message"), ...down, ...last ? [last] : []], metadata, leaf };
  }

  /** Keep the previous view until the last page, including for a reader that arrives during the restore. */
  async restoreThread(threadId: string, write: (page: (rows: SyncChange[]) => void, publish: () => void) => Promise<void>): Promise<void> {
    this.restoring.add(threadId);
    const undo: Array<Array<string | Message>> = [];
    const page = (rows: SyncChange[]) => {
      const before: Array<string | Message> = [];
      mdb.withMessageTransaction((db) => this.writeSyncPage(threadId, rows, db, before));
      if (before.length) undo.push(before);
    };
    const publish = () => {
      undo.length = 0;
      this.threads.delete(threadId);
      this.foundOnDisk.delete(threadId);
    };
    try {
      if (!this.threads.has(threadId) && !mdb.storedHead(threadId)) this.threads.set(threadId, { messages: [], activeLeafId: null }, 0);
      await write(page, publish);
    } catch (error) {
      // Only undo this restore's rows. Other chats can commit between its pages.
      for (const before of undo.reverse()) {
        mdb.withMessageTransaction((db) => {
          const remove = db.prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?");
          for (const row of before) {
            if (typeof row === "string") remove.run(threadId, row);
            else mdb.applySyncedRows(threadId, [row], undefined, db);
          }
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      throw error;
    } finally {
      this.restoring.delete(threadId);
    }
  }

  applySyncChanges(botId: string, threadId: string, changes: SyncChange[], pathChanged?: boolean, restoredMail?: string[]): void {
    const bot = this.bot(botId);
    if (!bot || !changes.length) return;
    this.commitSyncImport((db) => {
      if (changes.some((change) => change.kind === "delete")) {
        this.deleteSyncedRows(threadId);
        return () => this.removeSyncedTask(botId, threadId, true);
      }
      // Loading after the write would fill in missing parents and replace a null head.
      const loadFirst = this.foundOnDisk.has(threadId) && changes.some((change) =>
        change.kind === "head" ? change.value === null : change.kind === "row" && (change.value as Message).parentId === undefined);
      const prior = loadFirst ? this.readState(threadId) : undefined;
      const moved = Boolean(pathChanged ?? this.syncPathChange(botId, threadId, changes));
      const { events, metadata, leaf } = this.writeSyncPage(threadId, changes, db);
      const task = this.taskByThread(botId, threadId);
      const mail = events.flatMap((event) => "message" in event
        && (event.message.comm?.mailKey || task?.mailUnread?.includes(event.message.id)) ? [event.message.id] : []);
      const update = { metadata, moved, mail, restoredMail };
      const pending = moved || mail.length || metadata || !task
        ? db.prepare("INSERT INTO pending_sync_tasks(bot, thread, update_json) VALUES (?, ?, ?)").run(botId, threadId, JSON.stringify(update)).lastInsertRowid
        : undefined;
      return () => {
        if (prior && !this.threads.has(threadId)) {
          this.threads.set(threadId, prior.state, prior.chars);
          this.foundOnDisk.delete(threadId);
        }
        this.updateSyncCache(threadId, events, leaf);
        this.saveSyncTask(bot, threadId, update, pending);
        this.emitPage(events);
        this.emit({ type: "bot", botId }, threadId);
      };
    });
  }

  private saveSyncTask(bot: BotRecord, threadId: string, update: SyncTaskUpdate, pending?: number | bigint, recovering = false): void {
    let task = this.taskByThread(bot.id, threadId);
    if (task && pending === undefined && bot.tasks?.every((item, i, tasks) => !i || tasks[i - 1]!.createdAt >= item.createdAt)) {
      this.flushSaves();
      return;
    }
    saveChanges([bot, ...(task ? [task] : [])], () => {
      if (!task) {
        task = { threadId, title: UNTITLED_TASK, createdAt: 0, resumeCursors: {} };
        bot.tasks = [...(bot.tasks ?? []), task];
      }
      if (update.metadata) {
        task.title = update.metadata.title;
        task.createdAt = update.metadata.createdAt;
      }
      if (update.restoredMail) task.mailUnread = update.restoredMail;
      for (const id of update.mail) {
        const row = mdb.readMessage(threadId, id);
        if (row) indexMailRow(task, row);
      }
      if (update.moved) {
        task.resumeCursors = {};
        delete task.lastInstanceId;
        delete task.providerSessionBoundId;
        delete task.resumeSeed;
        if (bot.threadId === threadId) bot.resumeCursors = {};
      }
      bot.tasks = bot.tasks?.toSorted((a, b) => b.createdAt - a.createdAt);
    });
    if (pending !== undefined) this.recoveredTasks.push(Number(pending));
    if (recovering) return;
    try {
      this.saveBots();
    } catch (error) {
      // The page is in the chat already, so it shows now and the list follows with the next save.
      this.botsSave.failed(error);
    }
  }

  private updateSyncCache(threadId: string, events: StoreChange[], leaf: string | null | undefined): void {
    const cached = this.threads.peek(threadId);
    if (!cached) return;
    const wanted = new Set(events.flatMap((event) => event.type === "message.patch" ? [event.message.id] : []));
    const places = new Map<string, number>();
    let unread = cached.messages.length;
    for (const event of events) {
      if (!("message" in event)) continue;
      const { message } = event;
      if (event.type === "message.patch") {
        while (unread > 0 && !places.has(message.id)) {
          const row = cached.messages[--unread]!;
          if (wanted.has(row.id)) places.set(row.id, unread);
        }
      }
      const at = places.get(message.id);
      if (at === undefined) {
        places.set(message.id, cached.messages.length);
        this.threads.push(threadId, message);
      } else this.threads.put(threadId, at, message);
    }
    if (leaf !== undefined) cached.activeLeafId = leaf;
  }

  private dropEmptyTask(bot: BotRecord, threadId: string) {
    const dropped = mdb.withMessageTransaction((db) => {
      if (db.prepare("SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1").get(threadId)) return false;
      this.deleteSyncedRows(threadId);
      return true;
    });
    if (!dropped) return;
    bot.tasks = bot.tasks!.filter((candidate) => candidate.threadId !== threadId);
    this.forgetThreadRecord(threadId);
  }

  /** A send can still carry the first empty task's id while its replacement is on the way to the window. */
  followedThread(bot: BotRecord, threadId: string): string {
    const next = this.followed.get(bot);
    return next?.first === threadId && next.threadId === bot.threadId ? next.threadId : threadId;
  }

  /** Show an idle bot's task with the newest message; `skip` threads never win.
   * An empty task it leaves is dropped, like a followed import. */
  followNewestTask(botId: string, skip: ReadonlySet<string> = new Set()): boolean {
    const bot = this.bot(botId);
    if (!bot?.tasks || bot.tasks.length < 2 || bot.busy) return false;
    const current = bot.threadId;
    let newest: { threadId: string; at: number } | null = null;
    for (const task of bot.tasks) {
      if (skip.has(task.threadId)) continue;
      const at = mdb.lastMessageAt(task.threadId);
      if (at !== null && (!newest || at > newest.at)) newest = { threadId: task.threadId, at };
    }
    if (!newest || newest.threadId === current) return false;
    const task = this.taskByThread(botId, newest.threadId)!;
    const first = this.taskByThread(botId, current)?.createdAt === bot.createdAt;
    saveChanges([bot], () => {
      bot.threadId = task.threadId;
      bot.resumeCursors = { ...task.resumeCursors };
      if (!skip.has(current) && mdb.lastMessageAt(current) === null && !this.oldFileWaits(current)) {
        this.dropEmptyTask(bot, current);
      }
      this.saveBots();
    });
    const followed = this.followed.get(bot);
    if (this.importingSync && followed?.threadId === current) followed.threadId = task.threadId;
    if (first && this.importingSync && !this.taskByThread(botId, current)) this.followed.set(bot, { first: current, threadId: task.threadId });
    this.emit({ type: "bot", botId, switched: true }, task.threadId);
    return true;
  }

  switchTask(botId: string, threadId: string, emit = true): BotRecord | null {
    const bot = this.bot(botId);
    const task = bot?.tasks?.find((t) => t.threadId === threadId);
    if (!bot || !task) return null;
    const switched = bot.threadId !== threadId;
    saveChanges([bot], () => {
      bot.threadId = task.threadId;
      bot.resumeCursors = { ...task.resumeCursors };
      this.saveBots();
    });
    if (switched) this.followed.delete(bot);
    if (emit) this.emit({ type: "bot", botId });
    return bot;
  }

  renameTask(botId: string, threadId: string, title: string): TaskRecord | null {
    const task = this.bot(botId)?.tasks?.find((t) => t.threadId === threadId);
    if (!task) return null;
    saveChanges([task], () => {
      task.title = title.trim().slice(0, 80) || UNTITLED_TASK;
      this.persistTask(task);
      this.saveBots();
    });
    this.emit({ type: "bot", botId });
    return task;
  }

  /** Name a task after its first message, once. */
  titleTaskFromFirstMessage(botId: string, text: string, threadId?: string) {
    const task = threadId ? this.taskByThread(botId, threadId) : this.activeTask(botId);
    if (!task || task.title !== UNTITLED_TASK) return;
    saveChanges([task], () => {
      task.title = titleFromMessage(text);
      this.persistTask(task);
      this.saveBotsSoon();
    });
    this.emit({ type: "bot", botId });
  }

  private saveTaskRemoval() {
    if (this.coalesce) this.botsSave.publish();
    else this.botsSave.now();
  }

  /** Delete a task and its transcript. A bot always keeps one. */
  deleteTask(botId: string, threadId: string): BotRecord | null {
    const bot = this.bot(botId);
    if (!bot || !bot.tasks || bot.tasks.length < 2) return null;
    if (!bot.tasks.some((t) => t.threadId === threadId)) return null;
    this.dropTask(bot, threadId);
    this.deleteThreadRecord(threadId);
    this.emit({ type: "bot", botId });
    return bot;
  }

  private dropTask(bot: BotRecord, threadId: string) {
    const tasks = bot.tasks!.filter((t) => t.threadId !== threadId);
    if (!tasks.length) tasks.push({ threadId: newId(), title: UNTITLED_TASK, createdAt: Date.now(), resumeCursors: {} });
    saveChanges([bot], () => {
      bot.tasks = tasks;
      if (bot.threadId === threadId) {
        bot.threadId = tasks[0]!.threadId;
        bot.resumeCursors = { ...tasks[0]!.resumeCursors };
      }
      this.saveTaskRemoval();
    });
  }

  /** Drop a task another device deleted; a bot left with none gets a fresh one. */
  removeSyncedTask(botId: string, threadId: string, rowsDeleted = false): boolean {
    const bot = this.bot(botId);
    if (!bot?.tasks?.some((t) => t.threadId === threadId)) return false;
    const switched = bot.threadId === threadId;
    this.dropTask(bot, threadId);
    if (rowsDeleted) this.forgetThreadRecord(threadId);
    else this.deleteThreadRecord(threadId);
    this.emit(switched ? { type: "bot", botId, switched: true } : { type: "bot", botId });
    return true;
  }

  /** First-run seed: one bot so the app never opens empty — it gets a
   * random friendly name like every other bot. */
  seedIfEmpty() {
    if (this.bots.length) return;
    this.createBot();
  }
}
