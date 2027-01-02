import { saveField } from "../../shared/saved-field";
import { pauseReading } from "@/lib/tts/reading";
import { serverWords } from "@/lib/server-error-text";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type SetStateAction } from "react";
import { createPortal, flushSync } from "react-dom";
import { ArrowUp, Mic, Paperclip, Phone, Square, TerminalSquare, User, Users, X } from "lucide-react";
import { sameFaces, useStore, useStoreSelect, visibleMessages, type Bot, type Group, type Message, api } from "@/state/store";
import { CARD_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { folderFilePath, folderRowDrop, projectFolder } from "@/lib/folder-row-drop";
import {
  botDraftId,
  claimRoomHolds,
  draftRevision,
  forgetFailedComposerSend,
  carriesPicture,
  draftPicks,
  getRoomHolds,
  groupDraftId,
  keepMentionPicks,
  keepPrivateQuestion,
  markDraftEdited,
  mentionPicks,
  mentionPlaces,
  noteMentionPick,
  openingPicks,
  privateQuestion,
  recoverFailedComposerSend,
  replyDraft,
  restoreComposerDraft,
  settleRoomSend,
  rememberFailedComposerSend,
  setDraftAttachments,
  rememberQueuedDraft,
  returnSendsToComposer,
  setMentionPicks,
  changeRoomHolds,
  roomHoldGone,
  endRoomHolds,
  restoredSendId,
  takeQueuedDraft,
  takeRestoredSendId,
  unsentChips,
  updateDraftAttachment,
  useComposerDraft,
  endEdit,
  sendEdit,
  startEdit,
  useEdits,
  useFailedComposerSends,
  type ComposerSendSnapshot,
  type DraftQuestion,
  type FailedComposerSend,
  type PersistedRoomHold,
} from "@/lib/drafts";
import { BotAvatar, RoomBotAvatar } from "./Avatar";
import { BotModelLine } from "./BotModelLine";
import { CallGear } from "./CallSettings";
import { DismissButton } from "./DismissButton";
import { ComposerAttachments, pathForFile } from "./ComposerAttachments";
import { FileDropOverlay } from "./FileDropOverlay";
import {
  appendPastedText,
  composeMessage,
  draftPastes,
  fileAttachment,
  fitsOneSend,
  imageSupportForTargets,
  imageSupportNotice,
  intakeFiles,
  isLongPaste,
  movePasteAnchors,
  noteInput,
  notePaste,
  pasteAttachment,
  pastesOf,
  rereadEmptyImages,
  sentPastes,
  shrinksImage,
  uploadAttachment,
  visibleComposerNotice,
  type Attachment,
  type ComposerThreadNotice,
  type PasteAttachment,
  type UploadAttachment,
} from "@/lib/composer-attachments";
import {
  dropUpload,
  forgetUpload,
  onUploadJobs,
  queueUpload,
  retryUpload,
  uploadJobs,
  type UploadDone,
} from "@/lib/big-upload";
import { sendPicture, uploadedFile } from "@/lib/chip-upload";
import { dropWaitingFiles, filesOf, keepWaitingFiles, needsUpload, waitingText } from "@/lib/waiting-files";
import { forgetTrayMedia } from "@/lib/tray-media";
import { shrunkPicture } from "@/lib/shrink-image";
import { patchStartFlow, questionLine, questionsHere, startQuestion, useLanded, useStartFlow, wroteHere, type PhotoAsk } from "@/lib/start-flow";
import { normalizeState } from "@/lib/mascot";
import { groupComposerHint, groupQuestionAsker, groupRoutingPeople, roomRespondersForComposer } from "@/lib/group-routing";
import { isAppMakerSend, picksPiece, typedPick } from "../../shared/app-maker";
import { pickedList } from "../../shared/chat-options";
import { EVERYONE_MENTION, lineOpensTo, mentionsAnyone, roomResponders, type RoomRule } from "../../shared/room-routing";
import { PendingApprovalActions, PendingApprovalPanel, pendingApprovals } from "./PendingApproval";
import type { OwnerAskPin } from "./OwnerAsk";
import { BoxQuestion, foldQuestion, HiddenQuestionDot, openQuestion, PendingQuestionPanel, useQuestionHidden } from "./PendingQuestion";
import { DockCard } from "./DockCard";
import { Fold } from "./Fold";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import {
  composerBusyChrome,
  composerBusySendAction,
  composerSendSourceText,
  modelForNextSend,
  peelNextBusyRoomSend,
  rearmRoomFlushHold,
  roomLineTaker,
} from "@/lib/composer-busy";
import { composerIsBusy, groupBusy, waitingAccepted, withAcceptedMessages } from "@/lib/send-accept";
import { composerEnterIntent, isComposerEnterKey, isHangul, modUsedAfter } from "@/lib/composer-enter";
import { shortcutLetter } from "@/lib/shortcuts";
import { holdToSendAfter } from "@/lib/send-hold";
import { fitComposerHeight, followCaret } from "@/lib/composer-dock";
import { composerNeedsTap, focusComposerIfAllowed, focusComposerOnActivation, focusComposerOnSend } from "@/lib/focus-composer";
import { dropRoomFile, holdRoomFiles, roomChip, roomFile, startRoomSend, useRoomSending } from "@/lib/room-drafts";
import { changeJoinedSend, filesProblem, isRoomPicture, roomHostSeats, roomMentionPeople, roomPeople, roomTeamBots, roomTextProblem, type JoinedView, type RoomProblem } from "@/lib/team-rooms";
import { holdReload } from "@/lib/reload-hold";
import { hapticTick } from "@/lib/phone-swipe";
import { rankByName } from "@/lib/palette-rank";
import { roomMentionChoices, type MentionChoice } from "@/lib/room-mentions";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { warmCallAudio } from "@/lib/live-call/warm-audio";
import { dismissCallNote } from "@/lib/live-call/active";
import { useRainbowBox } from "@/lib/rainbow-box";
import { lazyView } from "@/lib/stale-build";
import { RainbowRing } from "./RainbowRing";
import { ARRIVAL_GLOW_ANIMATION, prefersReducedMotion } from "@/lib/arrival-glow";
import { dictationRefused } from "@/lib/desktop";
import { useI18n } from "@/lib/i18n";
import { useChatPreview } from "@/lib/chat-preview";
import { chatMovedOn, isAskUserCard, openQuestions, pinnedQuestion, questionJumpId } from "@/lib/open-question";
import { usePresence } from "@/lib/use-presence";
import { EASE_STANDARD, MOTION_FAST_MS, MOTION_LARGE_MS } from "@/lib/motion";
import { useBackLayer } from "@/lib/use-back-layer";
import { useCatchingUp } from "@/lib/use-catching-up";
import type { RoomAway } from "@/lib/group-jobs";
import { useThreadMessage } from "@/lib/message-pages";
import { ReplyQuote } from "./ReplyQuote";
import { ConfirmDialog } from "./ConfirmDialog";
import { Bubble, versionProps } from "./ChatBubble";
import { AttachedImageGallery } from "./AttachmentPreview";
import { RoomFileRows, roomPictures } from "./TeamRoomRow";
import { MessageMenu, type MessageMenuRequest } from "./MessageMenu";
import { trackButton, trackFeature } from "@/lib/usage-stats";

import { LOCAL_TAG, unwrapPastes } from "../../shared/room-routing";

// Lazy: every chat has this box, only the start page's own loads its words.
const StartMenu = lazyView(() => import("./StartMenu"));
const StartPhotoWord = lazyView(() => import("./StartPhotoWord"));

/** The active @mention query at the caret: the text between an `@` that
 * starts a word and the caret. null = no mention being typed. */
function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const upto = text.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(upto[at - 1])) return null; // user@host, not a tag
  const query = upto.slice(at + 1);
  if (query.includes("@") || /^\s/.test(query) || query.includes("\n")) return null;
  return { start: at, query };
}

// six rows fit whole; where more wait, half a row in view says so
function fitMentionRows(list: HTMLElement) {
  const rows = [...list.children] as HTMLElement[];
  const border = list.offsetHeight - list.clientHeight;
  const room = list.getBoundingClientRect().bottom - (window.visualViewport?.offsetTop ?? 0) - border - 8;
  const upTo = (row: HTMLElement, share: number) => row.offsetTop + row.offsetHeight * share;
  const cut = rows.length > 6 || upTo(rows.at(-1)!, 1) > room ? rows.slice(1, 7).filter((row) => upTo(row, 0.5) <= room).at(-1) : undefined;
  list.style.maxHeight = cut ? `${upTo(cut, 0.5) + border}px` : "";
}

export type RoomPerson = { id: string; name: string; owner?: string };

export type RoomBotStatus = { id: string; text: string; failed?: boolean };

/** A people room: same box, but its sends upload through the room route. `onStop` backs the box's Stop. `chain` counts a live bot handoff. `readOnly.bots` only answer this sender; `rule` is who a plain line wakes; an older host has no `canShare`. */
export type ComposerRoom = { name: string; guests?: boolean; base: string; draftId: string; oldDraftId?: string; people?: readonly RoomPerson[]; bots?: readonly RoomPerson[]; offline?: boolean; outbox?: JoinedView["outbox"]; status?: readonly RoomBotStatus[]; onStop?: () => void; chain?: number; readOnly?: { host: string; rule: RoomRule; bots: readonly string[]; canShare: boolean } };
/** One empty list, so a bot chat's editText keeps its identity and a running dictation stays on. */
const NO_PEOPLE: readonly RoomPerson[] = [];


const roomPicture = (id: string) => {
  const file = roomFile(id);
  return file && { file, picture: isRoomPicture(file) };
};

const saveUpload = (draftId: string, chipId: string) => (result: UploadDone, uploadId?: string) =>
  updateDraftAttachment(draftId, chipId, (a) => (a.kind === "upload" ? uploadedFile(chipId, result, uploadId, a.picture) : a));

interface ComposerDraftSnapshot extends ComposerSendSnapshot {
  reply: Message | null;
}

interface QueuedGroupSend {
  text: string;
  responder?: Group["defaultResponder"];
  replyToId?: string;
  at: number;
  draft: ComposerDraftSnapshot;
}

type TerminalSendPreview = {
  text: string;
  draft: ReturnType<typeof saveField<number>>;
  snapshot: TerminalBotSnapshot & { sessionId: string; generation: number; cwd: string };
};

type FileCheck = { gone?: boolean; warned?: boolean; visit: number };
const draftFiles = new Map<string, Map<string, FileCheck>>();
let visit = 0;
if (typeof window !== "undefined") window.addEventListener("focus", () => visit++);

function composerDraftStore() {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function roomHoldFromQueued(entry: QueuedGroupSend): PersistedRoomHold {
  return {
    text: entry.draft.text,
    responder: entry.responder,
    requestText: entry.draft.requestText,
    sendId: entry.draft.sendId,
    pasted: entry.draft.pasted,
    threadId: entry.draft.threadId,
    revision: entry.draft.revision,
    replyToId: entry.replyToId,
    mentionIds: entry.draft.mentionIds,
    mentionAt: entry.draft.mentionAt,
    picks: entry.draft.picks,
    questionId: entry.draft.questionId,
    attachments: entry.draft.attachments,
    at: entry.at,
  };
}

function queuedFromRoomHold(hold: PersistedRoomHold, draftId: string): QueuedGroupSend {
  return {
    text: hold.requestText,
    responder: hold.responder,
    replyToId: hold.replyToId,
    at: hold.at ?? Date.now(),
    draft: {
      draftId,
      revision: hold.revision,
      sendId: hold.sendId,
      pasted: hold.pasted,
      text: hold.text,
      requestText: hold.requestText,
      attachments: hold.attachments,
      reply: null,
      replyToId: hold.replyToId,
      threadId: hold.threadId,
      mentionIds: hold.mentionIds,
      mentionAt: hold.mentionAt,
      picks: hold.picks,
      questionId: hold.questionId,
    },
  };
}

const NO_OWNER_ASKS: readonly OwnerAskPin[] = [];
// cards that showed over an empty box: only those does the next message answer
const seenBeforeTyping = new Set<string>();

/** A finger gets 44px on a 32px button, on its free sides: 2px toward a neighbour and none toward the draft, since Chromium gives a tap between text and area to the nearer one. */
const TOUCH_44 = "pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:-inset-x-0.5 pointer-coarse:after:top-0 pointer-coarse:after:-bottom-3";

/** Renders the editable message composer and its pending attachments. */
export function Composer({
  bot,
  group,
  room,
  members,
  onEditLast,
  onSend,
  replyTo,
  onClearReply,
  onConsumeReply,
  onRestoreReply,
  composerRef,
  mentionRef,
  questionRef,
  meters,
  locked = false,
  needsPlan,
  focusBlocked = false,
  call,
  onCall,
  callButton,
  callBot,
  heldSlot,
  away,
  ownerAsks = NO_OWNER_ASKS,
}: {
  bot?: Bot;
  group?: Group;
  room?: ComposerRoom;
  members?: Bot[];
  onEditLast?: () => void;
  /** Fired on the user's own send (or retry): the view re-anchors to latest. */
  onSend?: () => void;
  replyTo?: Message | null;
  onClearReply?: () => void;
  onConsumeReply?: () => void;
  onRestoreReply?: (message: Message, threadId: string) => void;
  composerRef?: { current: HTMLTextAreaElement | null };
  mentionRef?: { current: ((peer: { id: string; name: string }) => void) | null };
  /** Opens a waiting question's card here, wherever its line is in the chat. */
  questionRef?: { current: ((id: string) => void) | null };
  /** The usage bar, right over the box in every state. */
  meters?: ReactNode;
  /** New rooms keep the composer inert until their setup is saved or skipped. */
  locked?: boolean;
  /** Set while no AI can answer: Send leaves the words in the box and calls this with them, to say why or to ask for an AI. */
  needsPlan?: (text?: string) => void;
  focusBlocked?: boolean;
  /** A live call's controls and caption, placed in the frame's grid. */
  call?: (box: { closing: boolean }) => ReactNode;
  /** Starts a call from the empty box's Send spot; absent where calls can't work. */
  onCall?: () => void;
  callButton?: ReactNode;
  /** Who a room's call button calls; a bot chat calls its own bot. */
  callBot?: Bot;
  /** The room transcript's tail, where Ctrl+Enter holds show as 1:1 queued bubbles. */
  heldSlot?: HTMLElement | null;
  /** A shared group's bots whose PC is off. */
  away?: RoomAway;
  /** Teammates' questions that wait for my yes. */
  ownerAsks?: readonly OwnerAskPin[];
}) {
  const { t } = useI18n();
  const { state, dispatch } = useStore(["acceptedSends", "routines", "instances", "config", "composerFocusBotId", "hasConnected", "connected"]);
  const bots = useStoreSelect((store) => store.bots, sameFaces);
  const preview = useChatPreview();
  const phone = useIsPhone();
  const nativeSizing = phone && window.CSS?.supports?.("field-sizing", "content") === true;
  const { capabilities } = useDesktopCapabilities();
  const rainbow = useRainbowBox();
  const caller = bot ?? callBot;
  // Unified target: a 1:1 bot thread or a room. In a room the @ picker
  // offers members plus @everyone; explicit mentions override the room's
  // configured default responder.
  const threadId = group?.threadId ?? bot?.threadId ?? room?.base ?? "";
  const savedReply = !room && threadId && !replyTo ? replyDraft(threadId) : undefined;
  const quote = useThreadMessage(threadId, savedReply, replyTo ?? undefined);
  const acceptedSends = state.acceptedSends[threadId];
  const busy = composerIsBusy(group ? groupBusy(group) : Boolean(bot?.busy), acceptedSends);
  const chain = group?.botChain || room?.chain;
  // room Stop also ends a handoff no host bot is working on
  const stoppable = busy || Boolean(room?.onStop) || Boolean(group?.botChain) || Boolean(group?.stoppable);
  // a room steers into its working member's turn
  const steerBot = group ? members?.find((member) => member.id === group.busyBotId) : bot;
  const takesLines = (worker?: Bot) => Boolean(worker) && state.instances.find((i) => i.instanceId === worker!.modelSelection.instanceId)?.capabilities?.queueing === true;
  const canSteer = takesLines(steerBot);
  const routingPeople = group?.hosted ? groupRoutingPeople(group) : undefined;
  const teammateBots = group?.hosted ? roomTeamBots(group) : undefined;
  const groupMessages = useMemo(() => (group ? withAcceptedMessages(group.messages, acceptedSends) : undefined), [group, acceptedSends]);
  const openAsker = group && groupQuestionAsker({ messages: groupMessages! }, members ?? []);
  // only a line one working member alone would answer joins its turn
  const roomSteers = (message: string, reply: Message | null, picked?: readonly string[], mentionAt = mentionPlaces(draftId)) => {
    const taker = group?.busyBotId ? roomLineTaker(message, members ?? [], group.busyBotId, reply ?? pickedList(groupMessages!, message, Boolean(picked?.length)), picked, routingPeople, teammateBots, openAsker?.id, group.replying, mentionAt) : undefined;
    return takesLines(taker) ? taker : undefined;
  };
  // the VISIBLE branch only — an approval left on a branch you edited away
  // from must not keep blocking the composer
  const threadMessages = group ? groupMessages! : bot ? visibleMessages(bot) : [];
  const repliedTo = (id?: string) => (id && threadMessages.find((message) => message.id === id)) || null;
  // A bot's open ask_user question pins above the composer but never locks
  // it; a pending approval shows first and the pin waits behind it.
  const chatMessages = group ? groupMessages! : (bot?.messages ?? []);
  const { pageHead, hasMore, earlierRequests } = group ?? bot ?? {};
  const pageLines = group ? undefined : bot?.pageLines;
  const activeLeafId = group ? undefined : bot?.activeLeafId;
  const chat = useMemo(() => ({ messages: chatMessages, routines: state.routines, earlierRequests, pageHead, pageLines, activeLeafId, hasMore }), [chatMessages, state.routines, earlierRequests, pageHead, pageLines, activeLeafId, hasMore]);
  const approvals = useMemo(() => pendingApprovals(threadMessages, chat), [threadMessages, chat]);
  const approval = approvals[0];
  // a line on its way has its question already: the next one is an ordinary line
  const startFlow = useStartFlow(threadId);
  const landed = useLanded(threadId);
  const waiting = useMemo(() => {
    if (!pinnedQuestion(chat, threadMessages)) return [];
    const { here } = questionsHere(startFlow, landed, openQuestions(chat), threadMessages);
    return here.filter(ask => !acceptedSends?.some(send => send.answersCard === ask.id));
  }, [chat, threadMessages, acceptedSends, startFlow, landed]);
  const pinned = waiting.at(-1) ?? null;
  const asks = approval ? NO_OWNER_ASKS : pinned ? ownerAsks.filter((ask) => !ask.onSend) : ownerAsks;
  const inStartCard = landed ? undefined : startQuestion(startFlow, waiting, threadMessages);
  const questions = [...(inStartCard ? [] : waiting), ...asks.map((ask) => ask.message)];
  const newest = asks.at(-1)?.message ?? (inStartCard ? undefined : pinned);
  // the row's arrows show another open question until it is answered or dismissed; a swiped-away one gives way to a newer arrival
  const [questionPick, setQuestionPick] = useState<{ id: string; newest: string; typed?: true } | null>(null);
  const pickHidden = useQuestionHidden(questionPick?.id ?? "");
  const question = ((!pickHidden || questionPick?.newest === newest?.id) && questions.find((open) => open.id === questionPick?.id)) || newest;
  const ownerAsk = asks.find((ask) => ask.message === question);
  const boxQuestion = startFlow && bot && !group && !room && !locked && !ownerAsk && questions.length === 1 && !question?.card?.options?.length && picksPiece(threadMessages) ? question : undefined;
  const questionIndex = question ? questions.indexOf(question) : -1;
  const jumpId = question && !ownerAsk ? questionJumpId(threadMessages, question, pinned, Boolean(group ? group.hasMore : bot?.hasMore)) : null;
  const questionMovedOn = useMemo(() => question ? chatMovedOn(chatMessages, question) : false, [chatMessages, question]);
  const dismissQuestion = () => {
    if (!question) return;
    if (group) dispatch({ type: "dismissGroupCard", groupId: group.id, messageId: question.id });
    else if (bot) dispatch({ type: "dismissCard", botId: bot.id, messageId: question.id });
  };
  const questionAsker = question
    ? group
      ? (members?.find((member) => member.id === question.from?.botId)?.name ?? question.from?.name ?? t("chrome.aBot"))
      : (bot?.name ?? question.from?.name ?? t("chrome.aBot"))
    : "";
  const approvalBot = group
    ? members?.find((member) => member.id === (approval?.message.from?.botId ?? approval?.message.card?.askerId)) ??
      members?.find((member) => member.id === group.busyBotId)
    : bot;
  // Per-thread draft: switching bots unmounts this component, so both the
  // text and its attachment chips have to outlive it (see lib/drafts).
  const draftId = room
    ? room.draftId
    : group
    ? groupDraftId(group)
    : botDraftId(bot?.id ?? "", bot?.threadId ?? "");
  // Only leaving the current chat clears its notice. A swipe preview can come and go beside it.
  useEffect(() => preview ? undefined : dismissCallNote, [draftId, preview]);
  const peopleRoom = Boolean(room);
  const roomSending = useRoomSending(peopleRoom ? draftId : "");
  const [text, setText, stored, setAttachments] = useComposerDraft(
    draftId,
    room ? room.oldDraftId : group ? group.id : bot ? `bot:${bot.id}` : undefined,
    Boolean(room),
  );
  const attachments = useMemo(() => peopleRoom ? stored.map(roomChip) : stored, [stored, peopleRoom]);
  const failedSends = useFailedComposerSends(draftId, group?.messages ?? bot?.messages);
  const textRef = useRef(text);
  textRef.current = text;
  const hostName = state.config?.profile?.name;
  const people = useMemo(
    () => room?.people ?? (group?.hosted ? roomMentionPeople(roomPeople(group), roomHostSeats(group)?.length ? hostName || t("teamRoom.host") : undefined) : NO_PEOPLE),
    [room?.people, group, hostName, t],
  );
  const roomChoices = useMemo(
    () => group || room ? roomMentionChoices(members ?? [], room?.bots ?? teammateBots ?? [], people) : undefined,
    [group, room, members, teammateBots, people],
  );
  const editText = useCallback(
    (next: string, pick?: { id: string; at: number; name: string }, caret?: number) => {
      markDraftEdited(draftId);
      keepMentionPicks(draftId, next, roomChoices ?? bots, caret);
      if (pick) noteMentionPick(draftId, pick.id, pick.at, next, pick.name);
      const before = textRef.current;
      textRef.current = next;
      setText(next, caret);
      // only a moved anchor rewrites the stored chips, never every keystroke
      const moved = movePasteAnchors(attachmentsRef.current, before, next);
      if (moved === attachmentsRef.current) return;
      attachmentsRef.current = moved;
      setAttachments(moved);
    },
    [draftId, setText, setAttachments, roomChoices, bots],
  );
  const editAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      markDraftEdited(draftId);
      setAttachments(next);
    },
    [draftId, setAttachments],
  );
  const restoreDraft = useCallback(
    (sent: ComposerDraftSnapshot) => {
      // Shared recovery reaches a newly mounted view after navigation and
      // falls back to a separate retry item when a newer draft already exists.
      if (recoverFailedComposerSend(sent) === "restored" && sent.reply) {
        onRestoreReply?.(sent.reply, sent.threadId);
      }
    },
    [onRestoreReply],
  );
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  // an intake that attaches clears only a notice that showed before it started
  const noticeAt = useRef(0);
  const showNotice = useCallback((notice: string | null) => {
    noticeAt.current = performance.now();
    setAttachmentNotice(notice);
  }, []);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const pendingPicks = useMemo(() => new Set<Set<string>>(), [draftId]);
  // an upload's reload hold ends right after this, so the chip must be in storage by then
  const addAttachments = useCallback(
    (next: Attachment[], uploads: { id: string; file: File }[] = [], startedAt = 0, later?: Set<string>) => {
      if (startedAt > noticeAt.current) setAttachmentNotice(null);
      if (next.length) trackFeature("attach.add", { n: next.length });
      for (const earlier of pendingPicks) {
        if (earlier === later) break;
        for (const chip of next) earlier.add(chip.id);
      }
      flushSync(() => editAttachments((prev) => {
        const at = later?.size ? prev.findIndex((chip) => later.has(chip.id)) : -1;
        return at < 0 ? [...prev, ...next] : [...prev.slice(0, at), ...next, ...prev.slice(at)];
      }));
      for (const upload of uploads) {
        const chip = next.find((a) => a.id === upload.id);
        if (chip?.kind === "upload") queueUpload(upload.id, upload.file, undefined, saveUpload(draftId, upload.id), chip.shrink, sendPicture(upload.file, chip));
      }
    },
    [draftId, editAttachments, pendingPicks],
  );
  const removeAttachment = useCallback(
    (id: string) => {
      const removed = attachmentsRef.current.find((a) => a.id === id);
      if (peopleRoom) {
        if (roomSending) return;
        dropRoomFile(id);
      // a finished file may already be in a sent message, so only unfinished uploads are cancelled
      } else if (removed?.kind === "upload") dropUpload(id, removed.uploadId);
      else if (removed?.kind === "file" && uploadJobs().get(id)?.phase === "uploading") dropUpload(id);
      forgetTrayMedia(id);
      editAttachments((prev) => prev.filter((a) => a.id !== id));
      focusComposerOnSend(inputRef.current);
    },
    [editAttachments, peopleRoom, roomSending],
  );
  // Uploads outlive this component. A finished one becomes a plain file chip;
  // an upload chip with no job is from before a reload.
  const jobs = useSyncExternalStore(onUploadJobs, uploadJobs, uploadJobs);
  const linkDown = state.hasConnected && !state.connected;
  useEffect(() => {
    if (preview) return;
    for (const a of attachments) if ((a.kind === "file" || a.kind === "image") && jobs.get(a.id)?.phase === "done") forgetUpload(a.id);
    const changed = attachments.filter((a) => {
      const job = a.kind === "upload" ? jobs.get(a.id) : undefined;
      return job && a.kind === "upload" && (job.phase === "done" || (job.uploadId && job.uploadId !== a.uploadId));
    });
    if (!changed.length) return;
    setAttachments((prev) =>
      prev.map((a) => {
        const job = a.kind === "upload" ? jobs.get(a.id) : undefined;
        if (a.kind !== "upload" || !job) return a;
        if (job.phase === "done" && job.result) return uploadedFile(a.id, job.result, job.uploadId, a.picture);
        return job.uploadId ? { ...a, uploadId: job.uploadId } : a;
      }),
    );
    for (const a of changed) if (jobs.get(a.id)?.phase === "done") forgetUpload(a.id);
  }, [attachments, jobs, setAttachments, preview]);
  const shownAttachments = useMemo(
    () =>
      attachments.map((a): Attachment => {
        if (a.kind !== "upload") return a;
        if (peopleRoom) return { ...a, state: !roomFile(a.id) ? "repick" : linkDown ? "waiting" : "uploading" };
        const job = jobs.get(a.id);
        if (!job) return { ...a, state: "repick" };
        const state = job.phase === "failed" ? "failed" : linkDown ? "waiting" : job.phase === "resuming" ? "resuming" : "uploading";
        return { ...a, sent: job.sent, state };
      }),
    [attachments, jobs, peopleRoom, linkDown],
  );
  // why an upload is stuck or failed goes in the notice above the box, not only on its small chip
  const uploadProblems = attachments
    .flatMap((a) => {
      const job = a.kind === "upload" ? jobs.get(a.id) : undefined;
      const key = job?.phase !== "resuming" ? job?.error : linkDown || job.refused ? undefined : "composer.uploadStuck";
      return key && a.kind === "upload" ? [t(key, { name: a.name })] : [];
    })
    .join(" ");
  const shownProblems = useRef("");
  useEffect(() => {
    const last = shownProblems.current;
    shownProblems.current = uploadProblems;
    if (uploadProblems) showNotice(uploadProblems);
    else if (last) setAttachmentNotice((notice) => (notice === last ? null : notice));
  }, [uploadProblems, showNotice]);
  const repickInput = useRef<HTMLInputElement>(null);
  const repickTarget = useRef<string | null>(null);
  const repick = (file: File | undefined) => {
    const target = attachmentsRef.current.find((a) => a.id === repickTarget.current);
    repickTarget.current = null;
    if (!file || target?.kind !== "upload") return;
    if (room) {
      const [next] = holdRoomFiles([file], target.id);
      editAttachments((prev) => prev.map((a) => (a.id === target.id ? next : a)));
      return;
    }
    // the saved session answers with its finished file or its offset
    if (file.name === target.name && file.size === target.size && file.lastModified === target.lastModified) {
      queueUpload(target.id, file, target.uploadId, saveUpload(draftId, target.id), target.shrink, sendPicture(file, target));
      return;
    }
    dropUpload(target.id, target.uploadId);
    const next = uploadAttachment(file, Boolean(target.shrink) && shrinksImage(file));
    editAttachments((prev) => prev.map((a) => (a.id === target.id ? next : a)));
    queueUpload(next.id, file, undefined, saveUpload(draftId, next.id), next.shrink);
  };
  // A value set from code never reaches the textarea's native undo stack, so
  // Ctrl+Z right after a long paste or "Display in chat box" restores this
  // snapshot instead. `restore` touches only the chip the edit moved, so one
  // added in between (an image paste, say) survives the undo.
  const pasteUndo = useRef<{ text: string; shown: string; restore: (prev: Attachment[]) => Attachment[] } | null>(null);
  const displayPasteInChatBox = useCallback(
    /** Moves one pasted attachment into the editable draft and restores focus. */
    function displayPasteInChatBox(attachment: PasteAttachment) {
      const at = attachment.at !== undefined && attachment.at < text.length ? attachment.at : undefined;
      const nextText = at === undefined ? appendPastedText(text, attachment.text) : `${text.slice(0, at)}${attachment.text}${text.slice(at)}`;
      const caretAt = at === undefined ? nextText.length : at + attachment.text.length;
      const index = attachments.findIndex((a) => a.id === attachment.id);
      pasteUndo.current = {
        text,
        shown: nextText,
        restore: (prev) => [...prev.slice(0, index), attachment, ...prev.slice(index)],
      };
      markDraftEdited(draftId);
      notePaste(draftId, attachment.text);
      keepMentionPicks(draftId, nextText, [], caretAt);
      textRef.current = nextText;
      setText(nextText);
      // a paste anchored at the same spot but listed later stays after this one
      setAttachments((prev) => prev.flatMap((a, i) => {
        if (a.id === attachment.id) return [];
        if (at === undefined || a.kind !== "paste" || a.at === undefined || a.at < at || (a.at === at && i < index)) return [a];
        return [{ ...a, at: a.at + attachment.text.length }];
      }));
      setCaret(caretAt);
      setDismissedAt(null);
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(caretAt, caretAt);
      });
    },
    [text, attachments, draftId, setText, setAttachments],
  );
  const undoPasteDisplay = () => {
    const undo = pasteUndo.current;
    pasteUndo.current = null;
    if (!undo || text !== undo.shown) return false;
    pastesOf(draftId).undo = true;
    editText(undo.text);
    editAttachments(undo.restore);
    setCaret(undo.text.length);
    return true;
  };
  const [recording, setRecording] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [terminalSendPreview, setTerminalSendPreview] = useState<TerminalSendPreview | null>(null);
  const sendPreview = usePresence(terminalSendPreview);
  const callSlot = usePresence(call, MOTION_LARGE_MS);
  const [terminalSendBusy, setTerminalSendBusy] = useState(false);
  const [terminalSendError, setTerminalSendError] = useState<string | null>(null);
  const [caret, setCaret] = useState(0);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null); // Esc'd or pressed away from this @ until the next edit
  const [glowKey, setGlowKey] = useState(0);
  const pendingCaret = useRef<number | null>(null);
  const [stoppingBotId, setStoppingBotId] = useState<string | null>(null);
  const stopping = !group && Boolean(bot) && stoppingBotId === bot?.id;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const framePress = useRef(true);
  const frameControl = "button, a, input, textarea, select, label, [role='button'], [role='link'], [role='option'], [contenteditable], [tabindex], [data-attachment-tray] [title]";
  const setComposerRef = useCallback(
    (element: HTMLTextAreaElement | null) => {
      inputRef.current = element;
      if (composerRef) composerRef.current = element;
    },
    [composerRef],
  );
  // A remounted box holds its restored draft with the caret at 0, and focusing keeps that selection.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || document.activeElement === input) return;
    input.setSelectionRange(input.value.length, input.value.length);
    setCaret(input.value.length);
  }, [draftId]);
  useLayoutEffect(() => {
    const at = pendingCaret.current;
    if (at === null) return;
    pendingCaret.current = null;
    inputRef.current?.setSelectionRange(at, at);
  }, [text]);
  useEffect(() => {
    setGlowKey(0);
  }, [draftId]);
  // IME composition: native isComposing can stay true after Hangul
  // commits, which used to make Enter insert a newline instead of send.
  const composingRef = useRef(false);
  const botId = bot?.id;
  const folder = projectFolder(bot, threadId);
  const [overChat, setOverChat] = useState(false);
  const focusIfVisible = useCallback((ownButton = false) => {
    const input = inputRef.current;
    if (focusBlocked || !input || input.readOnly || input.closest('[inert], [hidden], [aria-hidden="true"]')) return;
    if (document.hidden || input.checkVisibility?.({ visibilityProperty: true }) === false || input.closest("main")?.querySelector("[data-chat-find]")) return;
    focusComposerIfAllowed(document, { composer: input, ownButton });
  }, [focusBlocked]);
  const callDraft = useRef<string | null>(null);
  useLayoutEffect(() => {
    const ended = !call && callDraft.current === draftId;
    callDraft.current = call ? draftId : null;
    if (!ended || preview || locked) return;
    const active = document.activeElement;
    if (active === document.body || active?.matches("[data-call-end]")) focusIfVisible();
  }, [call, draftId, focusIfVisible, locked, preview]);
  useEffect(() => {
    const main = inputRef.current?.closest("main");
    if (!main || !botId || group || locked || preview) return;
    return folderRowDrop(main, botId, setOverChat, ({ path, entry }) => {
      const file = folderFilePath(folder, path);
      if (!attachmentsRef.current.some(item => item.kind === "file" && item.path === file)) {
        addAttachments([fileAttachment(entry.name, file, entry.size ?? 0)]);
      }
      return true;
    }, focusIfVisible);
  }, [botId, group, locked, preview, folder, addAttachments, focusIfVisible]);
  const selection = bot?.modelSelection;
  const prewarmKey = JSON.stringify([botId, threadId, selection?.instanceId, selection?.model, selection?.effort, folder]);
  const prepared = useRef<string | null>(null);
  const requestBotPrewarm = useCallback(() => {
    if (busy) {
      prepared.current = null;
      return;
    }
    if (!botId || prepared.current === prewarmKey) return;
    prepared.current = prewarmKey;
    void api(`/api/bots/${botId}/prewarm`, { method: "POST" }).catch(() => {});
  }, [botId, busy, prewarmKey]);

  useEffect(() => {
    if (document.activeElement === inputRef.current) requestBotPrewarm();
  }, [requestBotPrewarm]);

  // An Enter or Escape still down from a correction must not send this box's draft too, or drop its reply.
  const keyedHere = useRef(new Set<string>());
  const modUsed = useRef(false);
  const compositionEndedAtRef = useRef(0);
  const compositionHangulRef = useRef(false);
  // what was typed before the mic went on — partials append after it
  const baseText = useRef("");
  const applySpeech = useEffectEvent((words: string) => editText(words));

  useLayoutEffect(() => {
    if (preview || !bot || focusBlocked || state.composerFocusBotId !== bot.id) return;
    const active = document.activeElement;
    if (active instanceof Element && active.closest('[role="dialog"][aria-modal="true"]')) return;
    const input = inputRef.current;
    if (!input || input.disabled) return;
    if (!composerNeedsTap()) input.focus();
    requestBotPrewarm();
    dispatch({ type: "composerFocused", botId: bot.id });
  }, [bot, dispatch, focusBlocked, locked, requestBotPrewarm, state.composerFocusBotId, preview]);

  useEffect(() => {
    if (peopleRoom && !preview) focusComposerOnActivation({ composer: inputRef.current });
  }, [peopleRoom, preview]);

  // A refused send can restore the quote long after the user moved to another field.
  useEffect(() => {
    if (preview || !replyTo || focusBlocked || document.activeElement !== document.body) return;
    focusComposerIfAllowed(document, { composer: inputRef.current });
  }, [focusBlocked, locked, replyTo, preview]);

  // Image paste is offered unless a known responder refuses it. A missing
  // instance is still hydrating, so keep the image and validate before send.
  const imageTargetsSupport = (message: string, after: boolean, reply: Message | null, picked?: readonly string[], mentionAt = mentionPlaces(draftId)) => {
    if (room) return "supported";
    const rule = openAsker ? { kind: "member" as const, botId: openAsker.id } : group?.defaultResponder;
    const steered = busy && !after ? roomSteers(message, reply, picked, mentionAt) : undefined;
    const responders = group
      ? steered
        ? [steered]
        : roomRespondersForComposer(message, members ?? [], { defaultResponder: rule ?? group.defaultResponder }, reply, picked, routingPeople, teammateBots, mentionAt)
      : bot
        ? [{ modelSelection: modelForNextSend(bot, { busy, canSteer: canSteer && !after }) }]
        : [];
    return imageSupportForTargets(state.instances, responders);
  };
  // Older pickers omitted the broadcast ID. An explicit empty list distinguishes a typed tag.
  const groupPicks = (value: string) => {
    if (!group) return bot ? mentionPicks(draftId) : undefined;
    return mentionPicks(draftId) ?? (value.toLowerCase().includes(`@${EVERYONE_MENTION.name}`) ? [] : undefined);
  };
  const picks = groupPicks(text);
  const imageSupport = imageTargetsSupport(text, false, replyTo ?? null, picks);
  // the host's bots this line wakes, told before Send that they can only answer
  const readOnlyBots = room?.readOnly && text.trim()
    ? roomResponders(text, room.bots ?? [], room.readOnly.rule, replyTo, mentionPicks(draftId), room.people, mentionPlaces(draftId)).filter((roomBot) => room.readOnly!.bots.includes(roomBot.id))
    : [];
  const engineSupportsImages = imageSupport !== "unsupported";
  // `draft` marks a refusal of the box's own picture, sent with `after`
  const [imageNotice, setImageNotice] = useState<(ComposerThreadNotice & { draft?: { after: boolean } }) | null>(null);
  const refused = imageNotice?.draft;
  const draftRefusalGone = refused !== undefined &&
    (!carriesPicture("", attachments) || imageTargetsSupport(text, refused.after, replyTo ?? null, picks) === "supported");
  const shownImageNotice = draftRefusalGone ? null : visibleComposerNotice(imageNotice, threadId);
  const catchingUp = useCatchingUp(!preview && (bot || group) ? threadId : null);
  const showImageSupportNotice = (support: ReturnType<typeof imageTargetsSupport>, draft?: { after: boolean }) => {
    const text = imageSupportNotice(support, {
      unsupported: t("composer.imageUnsupported"),
      loading: t("composer.imageLoading"),
    });
    if (text && threadId) setImageNotice({ threadId, text, draft });
  };
  useEffect(() => {
    setImageNotice(null);
  }, [draftId]);
  useLayoutEffect(() => {
    if (draftRefusalGone) setImageNotice(null);
  }, [draftRefusalGone]);

  // ── @mention picker (tag another bot; the agent reaches it via ask_bot) ──
  const mention = mentionQueryAt(text, caret);
  const candidates = useMemo(() => {
    if (!mention || mention.start === dismissedAt) return [];
    const pool: MentionChoice[] = roomChoices ?? bots
      .filter((member) => member.id !== bot?.id && !member.hidden)
      .map((member) => ({ id: member.id, name: member.name, bot: member }));
    const q = mention.query.trim().toLowerCase();
    // "@Scout " — the full name plus a space — is a COMPLETED tag, not a
    // search: keep the picker closed so Enter sends instead of re-picking
    if (mention.query.endsWith(" ") && pool.some((b) => b.name.toLowerCase() === q)) return [];
    return rankByName(pool, q).map((peer) => {
      const owner = peer.agent?.owner && people.find((person) => person.id === peer.agent?.owner);
      return owner ? { ...peer, label: t("teamRoom.botOwner", { name: peer.name, owner: owner.name }) } : peer;
    });
  }, [mention, dismissedAt, bots, bot?.id, roomChoices, people, t]);
  const pickerOpen = candidates.length > 0;
  const written = mention?.query.trim().toLowerCase();
  const highlight = Math.max(0, candidates.findIndex((peer) => (highlightId ? peer.id === highlightId : peer.name.toLowerCase() === written)));
  useBackLayer(!preview && pickerOpen, () => setDismissedAt(mention?.start ?? null));
  const pickerRef = useRef<HTMLDivElement>(null);
  const mentionStart = mention?.start ?? null;
  // words that go on after a tag end it, so the next tag gets the bots ready again
  const tagging = Boolean(group && !group.dm && !preview && !locked && mention && mention.query.length <= 24);
  useEffect(() => {
    if (tagging) void api(`/api/groups/${group!.id}/prewarm`, { method: "POST" }).catch(() => {});
  }, [tagging, group?.id]);
  useEffect(() => {
    if (!pickerOpen) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (event.target instanceof Node && !pickerRef.current?.contains(event.target)) setDismissedAt(mentionStart);
    };
    document.addEventListener("pointerdown", closeOnOutsidePress);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePress);
  }, [pickerOpen, mentionStart]);

  const handMarked = useRef<string | null>(null);
  const markByHand = (id: string) => {
    handMarked.current = id;
    setHighlightId(id);
  };
  const keepMarkInView = () => {
    const list = pickerRef.current!;
    const top = list.scrollTop - 1;
    const bottom = top + list.clientHeight + 2;
    const rows = [...list.children] as HTMLElement[];
    const whole = rows.filter((row) => row.offsetTop >= top && row.offsetTop + row.offsetHeight <= bottom);
    if (!whole.length || whole.includes(rows[highlight])) return;
    markByHand((rows[highlight].offsetTop < top ? whole[0] : whole.at(-1)!).dataset.listPress!);
  };
  useEffect(() => {
    handMarked.current = null;
    setHighlightId(null);
  }, [mention?.start, mention?.query]);
  useEffect(() => {
    if (!pickerOpen) handMarked.current = null;
    else if (candidates[highlight].id !== handMarked.current) pickerRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [pickerOpen, highlight, written]);
  useLayoutEffect(() => {
    const list = pickerRef.current;
    if (!list) return;
    fitMentionRows(list);
    const refit = () => {
      fitMentionRows(list);
      keepMarkInView();
    };
    window.visualViewport?.addEventListener("resize", refit);
    return () => window.visualViewport?.removeEventListener("resize", refit);
  });

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (nativeSizing) el.style.height = "";
    else fitComposerHeight(el, parseFloat(getComputedStyle(el).lineHeight) || 24);
  }, [text, nativeSizing]);

  useEffect(() => (inputRef.current ? followCaret(inputRef.current) : undefined), []);

  const applyMention = useCallback(
    (peer: { id: string; name: string }, replaceFrom: number, replaceTo: number, highlight = false) => {
      const current = composerSendSourceText(inputRef.current?.value, textRef.current);
      const before = current.slice(0, replaceFrom);
      const after = current.slice(replaceTo);
      const prefix = before && !/\s$/.test(before) ? " " : "";
      const suffix = after.startsWith(" ") ? "" : " ";
      const at = replaceFrom + prefix.length;
      const next = `${before}${prefix}@${peer.name}${suffix}${after}`;
      const newCaret = at + peer.name.length + 2;
      editText(next, { id: peer.id, at, name: peer.name }, next.length - after.length);
      pendingCaret.current = newCaret;
      setCaret(newCaret);
      // picking completes this tag — close the popup so the next Enter sends
      setDismissedAt(at);
      inputRef.current?.focus();
      if (highlight && !prefersReducedMotion()) setGlowKey((n) => n + 1);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(newCaret, newCaret);
      });
    },
    [editText],
  );

  const pickMention = (peer: MentionChoice) => {
    if (!mention) return;
    applyMention(peer, mention.start, caret);
  };

  useLayoutEffect(() => {
    if (!mentionRef) return;
    mentionRef.current = (peer) => {
      if (locked) return;
      const input = inputRef.current;
      const current = composerSendSourceText(input?.value, textRef.current);
      const start = input ? Math.min(input.selectionStart ?? current.length, current.length) : current.length;
      const end = input ? Math.min(input.selectionEnd ?? start, current.length) : start;
      applyMention(peer, start, end, true);
    };
    return () => {
      mentionRef.current = null;
    };
  }, [mentionRef, locked, applyMention]);

  useLayoutEffect(() => {
    if (!questionRef) return;
    questionRef.current = (id) => {
      openQuestion(id);
      if (newest) setQuestionPick({ id, newest: newest.id });
    };
    return () => {
      questionRef.current = null;
    };
  }, [questionRef, newest?.id]);

  // Rooms hold client-side lines while a member speaks and flush them FIFO
  // once the room settles. 1:1 mid-turn sends still POST (the harness
  // queue), but stay off the transcript until drain — the chips here are
  // the pending rows so they cannot become the active leaf mid-turn.
  // Persist the full FIFO (not one draft slot) so unmount cannot drop
  // the later queued lines after a mid-queue peel.
  const [queued, setQueued] = useState<QueuedGroupSend[]>(() =>
    getRoomHolds(composerDraftStore(), draftId).map((hold) => queuedFromRoomHold(hold, draftId)),
  );
  const queuedRef = useRef<QueuedGroupSend[]>(queued);
  const holdsRoom = Boolean(group) && !preview;
  useEffect(() => (holdsRoom ? claimRoomHolds(draftId) : undefined), [holdsRoom, draftId]);
  const roomFlushLock = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const commitQueued = useCallback((next: QueuedGroupSend[]) => {
    const store = composerDraftStore();
    const has = (entries: QueuedGroupSend[], sendId: string) => entries.some((entry) => entry.draft.sendId === sendId);
    const before = queuedRef.current;
    queuedRef.current = next;
    setQueued(next);
    // only this window's own change: another window's lines stay, and one it took back stays gone
    const saved = changeRoomHolds(store, draftId, (stored) => [
      ...stored.filter((hold) => has(next, hold.sendId) || !has(before, hold.sendId)),
      ...next.filter((entry) => !has(before, entry.draft.sendId)).map(roomHoldFromQueued),
    ]);
    if (!saved) endRoomHolds(draftId, before.map((entry) => entry.draft.sendId).filter((sendId) => !has(next, sendId)));
    return saved;
  }, [draftId]);
  const dropQueued = useCallback((sendId: string) => {
    commitQueued(queuedRef.current.filter((entry) => entry.draft.sendId !== sendId));
  }, [commitQueued]);
  const stopRoom = (groupId: string) => {
    // held lines would otherwise flush the moment the room settles
    const store = composerDraftStore();
    const held = queuedRef.current.filter(({ draft }) => !roomHoldGone(store, draftId, draft.sendId));
    for (const hold of getRoomHolds(store, draftId)) {
      if (!held.some(({ draft }) => draft.sendId === hold.sendId)) held.push(queuedFromRoomHold(hold, draftId));
    }
    queuedRef.current = held;
    commitQueued([]);
    returnSendsToComposer(draftId, threadId, held.sort((a, b) => a.at - b.at).map((entry) => entry.draft));
    dispatch({ type: "interruptGroup", groupId });
  };
  const [queuedMenu, setQueuedMenu] = useState<MessageMenuRequest | null>(null);
  const outbox = preview ? [] : room?.outbox?.filter((line) => !line.failed) ?? [];
  const edits = useEdits(room?.base ?? "", outbox.map((line) => ({ ...line, role: "user", id: line.sendId })));
  const waitingLines = holdsRoom || (room && !preview) ? waitingAccepted(acceptedSends).filter((entry) => !outbox.some((line) => line.sendId === entry.sendId)) : [];
  const queuedActions = (entry: QueuedGroupSend, working = roomSteers(entry.text, repliedTo(entry.replyToId), entry.draft.mentionIds, entry.draft.mentionAt)) => ({
    cancel: () => {
      dropQueued(entry.draft.sendId);
      if (needsUpload(entry.draft.attachments)) dropWaitingFiles(entry.draft.attachments);
    },
    sendNow: group && working ? () => {
      // the hold may have flushed while its menu was open
      if (!queuedRef.current.some((held) => held.draft.sendId === entry.draft.sendId)) return;
      dropQueued(entry.draft.sendId);
      dispatch({
        type: "sendGroup",
        groupId: group.id,
        text: entry.text,
        joiningBotId: working.id,
        sendId: entry.draft.sendId,
        replyToId: entry.replyToId,
        threadId: entry.draft.threadId,
        mentionIds: entry.draft.mentionIds,
        mentionAt: entry.draft.mentionAt,
        questionId: entry.draft.questionId,
        actedAt: entry.at,
        waited: true,
        keep: { draftId: entry.draft.draftId, text: entry.draft.text, pasted: entry.draft.pasted, picks: entry.draft.picks, ...filesOf(entry.draft) },
        onError: () => restoreDraft(entry.draft),
      });
    } : undefined,
  });
  // a chip on its own is a message: the send control has to appear for it
  const fileInput = useRef<HTMLInputElement>(null);
  const photoAsk = useRef<PhotoAsk>(undefined);
  const photoLine = startFlow?.line === "point" && window.ogb?.platform !== "win32" && (startFlow.sign ?? "send") === "send";
  // out of reach is no failure: the photo waits and goes with its line
  const lost = (a: UploadAttachment) => {
    const job = jobs.get(a.id);
    return !job || (job.phase === "failed" && !job.unreachable);
  };
  const hasPhoto = attachments.some((a) => a.kind === "image" || (a.kind !== "paste" && a.type?.startsWith("image/") && !(a.kind === "upload" && lost(a))));
  useEffect(() => {
    if (photoLine && !preview) patchStartFlow(threadId, { sign: hasPhoto ? "send" : undefined });
  }, [photoLine, hasPhoto, preview, threadId, startFlow]);
  useEffect(() => {
    const pick = ({ detail }: CustomEvent<PhotoAsk & { threadId: string }>) => {
      const input = fileInput.current;
      if (!input || detail.threadId !== threadId) return;
      photoAsk.current = detail;
      input.oncancel = () => { photoAsk.current = undefined; };
      input.accept = "image/*";
      input.click();
      input.accept = "";
    };
    window.addEventListener("orbit:pick-photo", pick);
    return () => window.removeEventListener("orbit:pick-photo", pick);
  }, [threadId]);
  // held while the finger is down: a long press sends after this turn
  const sendPress = useRef<Animation | null>(null);
  const liftSend = () => {
    sendPress.current?.reverse();
    sendPress.current = null;
  };
  const showRoomProblem = (problem: RoomProblem | null) =>
    setImageNotice(problem ? { threadId, text: t(problem.key, problem.vars) } : null);
  const changeWaiting = async (sendId: string, text?: string) => {
    const edit = edits.get(sendId);
    const problem = text !== undefined && roomTextProblem(text);
    if (problem) return showRoomProblem(problem);
    const settle = edit && text !== undefined ? sendEdit(edit, text) : undefined;
    if (text !== undefined && !settle) return;
    const changed = await changeJoinedSend(threadId, sendId, text);
    settle?.(changed);
    if (changed && edit && text === undefined) endEdit(edit);
    if (!changed) showRoomProblem({ key: "teamRoom.sendFailed" });
  };
  // a picked file has no chip until its intake ends, so Send waits on the count
  const [preparing, setPreparing] = useState(0);
  const pickFiles = async (picked: readonly File[], { pasted, onAccepted }: { pasted?: boolean; onAccepted?: () => void } = {}) => {
    if (!picked.length || room?.offline) return;
    const startedAt = performance.now();
    const later = new Set<string>();
    pendingPicks.add(later);
    setPreparing((count) => count + 1);
    try {
      if (pasted) {
        const files = await rereadEmptyImages(picked, window.ogb?.readClipboardImage);
        if (files.length < picked.length) showNotice(t("composer.pasteImageFailed"));
        if (!files.length) return;
        picked = files;
      }
      if (room || group?.hosted) {
        const empty = picked.filter((file) => !file.size);
        picked = picked.filter((file) => file.size);
        const kept = attachmentsRef.current.flatMap((a) => (a.kind === "paste" ? [] : [{ name: a.name, size: a.size, type: a.kind === "image" ? a.mime : a.type ?? "" }]));
        const problem = filesProblem([...kept, ...picked]);
        showRoomProblem(problem ?? (empty.length ? { key: "teamRoom.emptyFile", vars: { name: empty.map((file) => file.name).join(", ") } } : null));
        if (problem || !picked.length) return;
      } else {
        // a folder from this PC's disk reads as an empty file without a type
        const empty = picked.filter((file) => !file.size && (file.type || !pathForFile(file)));
        picked = picked.filter((file) => !empty.includes(file));
        if (empty.length) showNotice(t("teamRoom.emptyFile", { name: empty.map((file) => file.name).join(", ") }));
        if (!picked.length) return;
      }
      onAccepted?.();
      if (room) return editAttachments((prev) => [...prev, ...holdRoomFiles(picked)]);
      const { attachments: added, uploads, copies, notice } = await intakeFiles(picked, {
        t,
        allowImages: engineSupportsImages,
        getPath: pathForFile,
        shrunkPath: shrunkPicture,
        keepFiles: Boolean(group?.hosted),
      });
      if (added.length) addAttachments(added, uploads, startedAt, later);
      // Keep file-specific failures beside the attachments. A successful
      // overlapping intake must not erase an earlier failure before it is read.
      if (notice) showNotice(notice);
      // one after another: a big picture is opened whole for its smaller copy
      let turn: Promise<string | undefined> = Promise.resolve(undefined);
      for (const { id, file, save } of copies) {
        const named = ({ preview }: UploadDone) => flushSync(() => setAttachments((prev) => prev.map((a) => (a.id === id && a.kind === "file" ? { ...a, copy: preview } : a))));
        queueUpload(id, file, undefined, named, false, async (signal) => {
          turn = turn.then(() => signal.aborted ? undefined : save(signal));
          return { path: "", name: file.name, size: file.size, type: file.type, preview: await turn };
        });
      }
    } finally {
      pendingPicks.delete(later);
      setPreparing((count) => count - 1);
    }
  };
  const idlePlaceholder = room
    ? t(room.guests ? "composer.roomGuests" : "composer.roomLead", { name: room.name })
    : group
    ? groupComposerHint(group, members ?? [], t)
    : t("composer.placeholder", { name: bot?.name ?? "" });
  const tooLongNotice = t("composer.tooLongToSend");
  const missingFileNotice = t("chat.fileLink.missing");
  const busyChrome = composerBusyChrome({ busy, canSteer: group ? Boolean(roomSteers(text, replyTo ?? null, picks)) : canSteer, idlePlaceholder, touch: window.matchMedia?.("(pointer: coarse)").matches });
  const hasContent = Boolean(text.trim()) || attachments.length > 0;
  const checks = useMemo(() => draftFiles.get(draftId) ?? new Map<string, FileCheck>(), [draftId]);
  const [recheck, setRecheck] = useState<Set<FileCheck>>();
  useLayoutEffect(() => {
    const fileGone = window.ogb?.fileGone;
    if (preview || !fileGone) return;
    const paths = new Set(attachments.flatMap((a) => a.kind === "file" && a.local ? [a.path] : a.kind === "upload" && a.localPath ? [a.localPath] : []));
    for (const path of checks.keys()) if (!paths.has(path)) checks.delete(path);
    const notice = () => setAttachmentNotice((last) =>
      [...checks.values()].some((file) => file.warned) ? missingFileNotice : last === missingFileNotice ? null : last);
    notice();
    if (!paths.size) return void draftFiles.delete(draftId);
    draftFiles.set(draftId, checks);
    const look = () => {
      for (const path of paths) {
        const last = checks.get(path);
        if (last?.visit === visit && !recheck?.has(last)) continue;
        const file = { ...last, visit };
        checks.set(path, file);
        void fileGone(path).then((gone) => {
          if (checks.get(path) !== file) return;
          file.gone = gone;
          if (!gone && file.warned) { file.warned = false; notice(); }
        }).catch(() => {});
      }
    };
    look();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [attachments, checks, draftId, missingFileNotice, preview, recheck]);
  const unsentFiles = attachments.filter((attachment) => attachment.kind === "upload");
  // while the PC is out of reach a line takes its files along and waits with them
  const goesAlong = (chip: UploadAttachment) => {
    const job = jobs.get(chip.id);
    return Boolean(job && (job.phase === "failed" ? job.unreachable : linkDown));
  };
  const uploading = preparing > 0 || (room
    ? roomSending || unsentFiles.some((attachment) => !roomFile(attachment.id))
    : !unsentFiles.every(goesAlong) || attachments.some((a) => a.kind === "file" && jobs.get(a.id)?.phase === "uploading"));
  // the question the words in the box were begun for: it stays theirs when another arrives, or when it closes
  const [answering, setAnswering] = useState<DraftQuestion | null>(null);
  const answerFor = (asked: DraftQuestion | null) => {
    setAnswering(asked);
    if (!group) keepPrivateQuestion(draftId, asked && (!room || asked.own) ? asked : undefined);
  };
  // a private answer never becomes the group's: its question comes back when the choice could not be sent
  const freeDraft = (id: string) => { if (answering?.id === id && !answering.own) answerFor(null); };
  const answeringHidden = useQuestionHidden(answering?.id ?? "");
  const answerable = question && isAskUserCard(question) && (ownerAsk ? !ownerAsk.head : group || startFlow && !question.card?.options?.length) ? question : null;
  const questionHidden = useQuestionHidden(question?.id ?? "");
  const shownQuestion = inStartCard ?? (!questionHidden && !ownerAsk ? question : undefined);
  const openedRevision = useMemo(() => draftRevision(draftId), [draftId]);
  useEffect(() => {
    const typedHere = draftRevision(draftId) !== openedRevision;
    const stepped = questionPick && !questionPick.typed && questionPick.id === answerable?.id;
    const begun: DraftQuestion | null = (questionPick || typedHere) && answerable && !questionHidden
      ? { id: answerable.id, options: answerable.card!.options, picked: stepped || undefined, own: ownerAsk?.onAnswer && answerable.from?.botId }
      : null;
    const saved = group ? undefined : privateQuestion(draftId);
    // a list nobody picked takes no words of one's own, so those go along with a step
    const goAlong = stepped && saved?.options?.length && !saved.picked;
    const asked = hasContent ? (saved && !goAlong ? saved : begun) : null;
    answerFor(asked);
    if (!hasContent && questionPick?.typed) setQuestionPick(null);
    if (asked && newest && !stepped && (asked.picked || !asked.options?.length)) setQuestionPick((pick) => pick?.id === asked.id ? pick : { id: asked.id, newest: newest.id, typed: true });
  }, [draftId, hasContent, questionPick?.id]);
  /** A question with choices takes only one of them, as the server reads a line, unless the person picked that question. */
  const answerTo = (line: string, picks?: readonly string[]) => {
    const options = answering?.options;
    const ideas = inStartCard?.id ?? (answeringHidden ? undefined : answering?.id);
    const typed = replyTo || !shownQuestion ? undefined : typedPick(line.trim(), [shownQuestion], () => threadMessages.toReversed());
    if (typed) return typed;
    if (ideas && !replyTo && (inStartCard?.card?.options?.includes(line.trim()) || picksPiece(threadMessages, { id: "", role: "user", kind: "text", at: 0, text: line, answersCard: ideas }))) return ideas;
    if (!answering || replyTo || (options?.length && !answering.picked && questionPick?.id !== answering.id && !options.includes(line.trim()))) return undefined;
    const bots = [...(members ?? []), ...(teammateBots ?? []), ...(room?.bots ?? [])];
    // a private answer may name others: only a line that opens with someone's name is theirs
    const forOthers = answering.own
      ? (lineOpensTo(line, [...bots, ...people], answering.own, openingPicks(draftId)) ?? answering.own) !== answering.own
      : answeringHidden || picks?.length || mentionsAnyone(line, bots);
    // a bot's question may have closed since; one this window has not loaded yet still counts
    const closed = bot && chatMessages.some((row) => row.id === answering.id) && !waiting.some((row) => row.id === answering.id);
    return forOthers || closed ? undefined : answering.id;
  };
  const ownerAskId = ownerAsk?.message.id;
  useEffect(() => {
    if (ownerAskId && !hasContent) seenBeforeTyping.add(ownerAskId);
  }, [ownerAskId, hasContent]);
  const messageSent = () => {
    setRecording(false);
    if (ownerAskId && seenBeforeTyping.has(ownerAskId)) ownerAsk?.onSend?.();
    dismissCallNote();
    onSend?.();
  };
  // The text leaves the box at send like a bot chat; file chips stay as the upload's sign until the room accepts it.
  const sendRoom = async (target: ComposerRoom) => {
    const source = composerSendSourceText(inputRef.current?.value, text);
    const liveText = source.trim();
    const held = attachments;
    const sent = held.filter((attachment) => attachment.kind === "upload");
    const files = sent.flatMap((attachment) => roomFile(attachment.id) ?? []);
    if (!liveText && !files.length) return;
    const sentReply = replyTo ?? null;
    const picks = mentionPicks(draftId);
    const mentionAt = mentionPlaces(draftId);
    const offset = source.indexOf(liveText);
    const saved = draftPicks(draftId)?.map((pick) => pick.at === null ? pick : { ...pick, at: pick.at - offset });
    const asked = answerTo(liveText, picks);
    const own = ownerAsks.find((ask) => ask.message.id === asked)?.onAnswer;
    if (asked && answering?.own && !own) return showRoomProblem({ key: "serverErrors.questionSettled" });
    if (own) {
      if (held.length) return showRoomProblem({ key: "errors.request" });
      hapticTick();
      messageSent();
      if (inputRef.current) inputRef.current.value = "";
      restoreComposerDraft(draftId, { text: "", attachments: [] });
      const taken = await own(liveText).catch(() => undefined);
      if (taken) return;
      answerFor(answering);
      settleRoomSend(draftId, liveText, new Set(), true, picks, undefined, [], mentionAt, saved);
      showRoomProblem({ key: taken === false ? "serverErrors.questionSettled" : "errors.request" });
      return;
    }
    const questionId = asked;
    const replyToId = sentReply?.roomEntryId ?? sentReply?.id ?? replyDraft(target.base);
    const request = startRoomSend(draftId, target.base, liveText, files, sent.map((chip) => chip.id), replyToId, picks, (line) => {
      let waits = false;
      const waiting = sent.map((chip) => (roomPicture(chip.id)?.picture ? { ...chip, picture: "image" as const } : chip));
      dispatch({ type: "sendRoom", threadId: target.base, text: liveText, replyToId, mentionIds: picks, mentionAt, questionId, ...line, keep: { draftId, text: liveText, picks: saved, attachments: waiting }, onWaits: () => { waits = true; } });
      return waits;
    }, questionId, mentionAt, saved);
    if (!request) return;
    setMentionPicks(draftId, undefined);
    if (mentionsAnyone(liveText, target.bots ?? [])) trackFeature("mention.use");
    hapticTick();
    messageSent();
    onConsumeReply?.();
    restoreComposerDraft(draftId, { text: "", attachments: held });
    const failed = await request;
    showRoomProblem(failed);
    if (failed) {
      if (sentReply) onRestoreReply?.(sentReply, target.base);
      return;
    }
    for (const attachment of sent) dropRoomFile(attachment.id);
  };
  const terminalBridge = typeof window === "undefined" ? undefined : window.ogb?.terminal;
  const canSendToTerminal = Boolean(
    bot && !group && terminalBridge?.readBot && terminalBridge?.sendBot,
  );
  const retryFailedSend = (failed: FailedComposerSend) => {
    if (locked) return;
    const result = trackButton("retry", failed.sendId);
    if (carriesPicture(failed.requestText, failed.attachments)) {
      const support = imageTargetsSupport(failed.text, Boolean(failed.after), repliedTo(failed.replyToId), failed.mentionIds, failed.mentionAt);
      if (support !== "supported") {
        result("error");
        showImageSupportNotice(support);
        return;
      }
    }
    forgetFailedComposerSend(draftId, failed.id, true);
    const line = { requestText: failed.requestText, attachments: failed.attachments ?? [] };
    const took = failed.attachments ? {} : { attached: failed.attached };
    const retry = {
      sendId: failed.sendId,
      text: failed.requestText,
      replyToId: failed.replyToId,
      threadId: failed.threadId,
      after: failed.after,
      mentionIds: failed.mentionIds,
      mentionAt: failed.mentionAt,
      keep: { draftId, text: failed.text, pasted: failed.pasted, picks: failed.picks, shownQuestion: failed.shownQuestion, ...filesOf(line), ...took },
      onError: () => {
        result("error");
        if (failed.questionId) return restoreDraft({ ...failed, draftId, revision: draftRevision(draftId), requestText: line.requestText, attachments: line.attachments, reply: null });
        rememberFailedComposerSend(draftId, {
          sendId: failed.sendId,
          text: failed.text,
          requestText: line.requestText,
          pasted: failed.pasted,
          replyToId: failed.replyToId,
          threadId: failed.threadId,
          after: failed.after,
          mentionIds: failed.mentionIds,
          mentionAt: failed.mentionAt,
          picks: failed.picks,
          questionId: failed.questionId,
          shownQuestion: failed.shownQuestion,
          ...unsentChips(line.attachments),
          ...took,
        });
      },
    };
    if (group) {
      dispatch({ type: "sendGroup", groupId: group.id, ...retry, questionId: failed.questionId });
    } else if (bot) {
      dispatch({ type: "send", botId: bot.id, ...retry, cardId: failed.questionId,
        onAccepted: () => result("ok"), onRejected: (stopped) => result(stopped ? "cancelled" : "error"),
      });
    }
    if (!failed.questionId) wroteHere(threadId, failed.sendId);
    messageSent();
  };
  const send = (requestedAfter = false) => {
    // a turn waiting on an approval takes the line after it, not mid-decision
    const after = requestedAfter || Boolean(approval);
    const action = composerBusySendAction({
      locked,
      isRoom: Boolean(group),
      busy,
      after,
      heldCount: queuedRef.current.length,
    });
    if (action === "block" || uploading || room?.offline) return;
    if (needsPlan) {
      needsPlan(hasContent ? composerSendSourceText(inputRef.current?.value, text) : undefined);
      return;
    }
    if (room) {
      void sendRoom(room);
      return;
    }
    const liveText = composerSendSourceText(inputRef.current?.value, text);
    const mentionIds = groupPicks(liveText);
    const refused = (notice?: string) => {
      const retry = restoredSendId(draftId);
      trackButton(retry ? "retry" : "send", retry ?? draftId, "error");
      if (notice) showNotice(notice);
    };
    const missing = [...checks.values()].filter((file) => file.gone);
    if (missing.length) {
      for (const file of missing) file.warned = true;
      setRecheck(new Set(missing));
      return refused(missingFileNotice);
    }
    if (carriesPicture("", attachments)) {
      const support = imageTargetsSupport(liveText, after, replyTo ?? null, mentionIds);
      if (support !== "supported") {
        refused();
        showImageSupportNotice(support, { after });
        return;
      }
    }
    const t = unsentFiles.length ? waitingText(liveText, attachments) : composeMessage(liveText, attachments);
    if (!t) return;
    if (!fitsOneSend(t)) return refused(tooLongNotice);
    const roomTooLong = group?.hosted ? roomTextProblem(unwrapPastes(t.replace(LOCAL_TAG, ""))) : null;
    if (roomTooLong) {
      refused();
      showRoomProblem(roomTooLong);
      return;
    }
    hapticTick();
    const restored = restoredSendId(draftId);
    const replyToId = replyTo?.id ?? replyDraft(threadId);
    const questionId = answerTo(liveText, mentionIds);
    const sentDraft: ComposerDraftSnapshot = {
      draftId,
      revision: draftRevision(draftId),
      sendId: restored ?? crypto.randomUUID(),
      text: liveText,
      requestText: t,
      pasted: sentPastes(draftPastes.get(draftId), t),
      attachments: [...attachments],
      reply: replyTo ?? null,
      replyToId,
      threadId,
      after,
      mentionIds,
      mentionAt: mentionPlaces(draftId),
      picks: draftPicks(draftId),
      questionId: group || questionId === shownQuestion?.id ? questionId : undefined,
      shownQuestion: group ? undefined : shownQuestion?.id ?? "",
    };
    const result = trackButton(restored ? "retry" : "send", sentDraft.sendId);
    if (group && mentionsAnyone(t, [...(members ?? []), ...(teammateBots ?? [])])) trackFeature("mention.use");
    // a line leaves the box only once it is kept or on its way
    let kept = true;
    const onNoRoom = () => {
      kept = false;
      result("error");
    };
    if (action === "enqueue" && group) {
      const pending = { text: t, responder: group.defaultResponder, replyToId, at: Date.now(), draft: sentDraft };
      const before = queuedRef.current;
      if (!commitQueued([...before, pending]) && composerDraftStore()) {
        commitQueued(before);
        return onNoRoom();
      }
      if (needsUpload(sentDraft.attachments)) void keepWaitingFiles(sentDraft.attachments);
      result("ok");
    } else if (group) {
      dispatch({
        type: "sendGroup",
        groupId: group.id,
        text: t,
        catchingUp,
        responder: group.defaultResponder,
        joiningBotId: busy ? roomSteers(t, replyTo ?? null, mentionIds)?.id : undefined,
        sendId: sentDraft.sendId,
        replyToId,
        threadId,
        mentionIds: sentDraft.mentionIds,
        mentionAt: sentDraft.mentionAt,
        questionId: sentDraft.questionId,
        keep: { draftId, text: liveText, pasted: sentDraft.pasted, picks: sentDraft.picks, ...filesOf(sentDraft), onNoRoom },
        onError: () => { result("error"); return restoreDraft(sentDraft); },
      });
    } else if (bot) {
      rememberQueuedDraft(sentDraft.sendId, sentDraft);
      dispatch({
        type: "send",
        botId: bot.id,
        text: t,
        catchingUp,
        sendId: sentDraft.sendId,
        mentionIds,
        mentionAt: sentDraft.mentionAt,
        replyToId,
        cardId: sentDraft.questionId,
        threadId,
        after,
        onAccepted: () => result("ok"), onRejected: (stopped) => result(stopped ? "cancelled" : "error"),
        keep: { draftId, text: liveText, pasted: sentDraft.pasted, picks: sentDraft.picks, shownQuestion: sentDraft.shownQuestion, ...filesOf(sentDraft), onNoRoom },
        onError: () => { result("error"); return restoreDraft(sentDraft); },
      });
      if (!kept) takeQueuedDraft(sentDraft.sendId);
    }
    if (!kept) return;
    if (!sentDraft.questionId) wroteHere(threadId, sentDraft.sendId);
    setAttachmentNotice(null);
    takeRestoredSendId(draftId);
    setMentionPicks(draftId, undefined);
    if (inputRef.current) inputRef.current.value = "";
    setText("");
    for (const a of attachmentsRef.current) forgetTrayMedia(a.id);
    setAttachments([]);
    onConsumeReply?.();
    messageSent();
  };
  const sendTyped = useRef<(typed: string) => void>(undefined);
  sendTyped.current = (typed) => { if (composerSendSourceText(inputRef.current?.value, text) === typed) send(); };
  useEffect(() => {
    const go = ({ detail }: WindowEventMap["orbit:send-typed"]) => { if (detail.threadId === threadId) sendTyped.current?.(detail.text); };
    window.addEventListener("orbit:send-typed", go);
    return () => window.removeEventListener("orbit:send-typed", go);
  }, [threadId]);
  const previewTerminalSend = async () => {
    if (locked || !bot || group || !canSendToTerminal || !terminalBridge?.readBot) return;
    const liveText = composerSendSourceText(inputRef.current?.value, text);
    if (!liveText.trim()) return;
    if (attachments.length) {
      setTerminalSendError(t("terminal.attachmentsNotSupported"));
      return;
    }
    setTerminalSendError(null);
    setTerminalSendBusy(true);
    const draft = saveField(() => draftRevision(draftId));
    try {
      const snapshot = await terminalBridge.readBot(bot.id);
      if (snapshot.state === "no-terminal" || !snapshot.sessionId || snapshot.generation === undefined || !snapshot.cwd) {
        setTerminalSendError(t("terminal.noActiveTerminal"));
        return;
      }
      setTerminalSendPreview({
        draft,
        text: liveText,
        snapshot: snapshot as TerminalSendPreview["snapshot"],
      });
    } catch (cause) {
      setTerminalSendError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTerminalSendBusy(false);
    }
  };
  const confirmTerminalSend = async () => {
    if (locked || !bot || !terminalSendPreview || terminalSendBusy || !canSendToTerminal || !terminalBridge?.sendBot) {
      if (locked || !canSendToTerminal) setTerminalSendPreview(null);
      return;
    }
    setTerminalSendBusy(true);
    setTerminalSendError(null);
    try {
      await terminalBridge.sendBot(bot.id, {
        sessionId: terminalSendPreview.snapshot.sessionId,
        generation: terminalSendPreview.snapshot.generation,
        text: terminalSendPreview.text,
      });
      setRecording(false);
      terminalSendPreview.draft.settle(() => {
        if (inputRef.current?.value !== terminalSendPreview.text) return;
        inputRef.current.value = "";
        setText("");
        for (const a of attachmentsRef.current) forgetTrayMedia(a.id);
        setAttachments([]);
      });
      setTerminalSendPreview(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (/stale|changed|generation/i.test(serverWords(cause))) {
        setTerminalSendError(t("terminal.staleTerminal"));
        setTerminalSendPreview(null);
      } else {
        setTerminalSendError(message);
      }
    } finally {
      setTerminalSendBusy(false);
    }
  };
  useEffect(() => {
    if (preview || !group) return;
    if (locked) return;
    if (busy) {
      roomFlushLock.current = false;
      return;
    }
    if (roomFlushLock.current || queued.length === 0) return;
    const { next, rest } = peelNextBusyRoomSend(queued);
    if (!next) return;
    const store = composerDraftStore();
    if (roomHoldGone(store, draftId, next.draft.sendId)) return void commitQueued(rest);
    if (carriesPicture(next.text, next.draft.attachments)) {
      const support = imageTargetsSupport(next.draft.text, false, repliedTo(next.replyToId), next.draft.mentionIds, next.draft.mentionAt);
      if (support !== "supported") {
        showImageSupportNotice(support, { after: false });
        commitQueued(rest);
        restoreDraft(next.draft);
        return;
      }
    }
    const flushNext = () => {
      if (!mountedRef.current) return;
      roomFlushLock.current = false;
      commitQueued(rearmRoomFlushHold(queuedRef.current));
    };
    roomFlushLock.current = true;
    commitQueued(rest);
    dispatch({
      type: "sendGroup",
      groupId: group.id,
      text: next.text,
      responder: next.responder,
      sendId: next.draft.sendId,
      replyToId: next.replyToId,
      threadId: next.draft.threadId,
      mentionIds: next.draft.mentionIds,
      mentionAt: next.draft.mentionAt,
      questionId: next.draft.questionId,
      actedAt: next.at,
      waited: true,
      keep: { draftId: next.draft.draftId, text: next.draft.text, pasted: next.draft.pasted, picks: next.draft.picks, ...filesOf(next.draft), onEnded: flushNext },
      onError: () => {
        restoreDraft(next.draft);
        flushNext();
      },
    });
  }, [busy, queued, group, members, state.instances, dispatch, restoreDraft, commitQueued, locked, preview]);

  // native dictation: partials stream into the input while the Swift
  // helper runs; the final transcript stays in the box, ready to edit/send
  useEffect(() => {
    if (!recording) return;
    if (locked) {
      setRecording(false);
      return;
    }
    const bridge = window.ogb;
    if (!bridge) {
      setRecording(false);
      return;
    }
    setSpeechError(null);
    const record = () => saveField(() => draftRevision(draftId));
    let spoken = record();
    let listening = true;
    const offTranscript = bridge.onSpeechTranscript(({ text }) => {
      if (!listening || text === undefined) return;
      spoken.settle(() => {
        const base = baseText.current;
        applySpeech(base ? `${base} ${text}` : text);
        spoken = record();
      });
    });
    const offEnd = bridge.onSpeechEnd(({ code, reason }) => {
      setRecording(false);
      if (code === 2) {
        setSpeechError(t("composer.dictationMacOnly"));
      } else if (code === 1) {
        setSpeechError(t(dictationRefused(reason) ? "composer.dictationPermission" : "errors.request"));
      }
    });
    void bridge.speechStart();
    return () => {
      listening = false;
      offTranscript();
      offEnd();
      void bridge.speechStop();
    };
  }, [recording, locked, draftId]);

  const toggleMic = () => {
    if (locked) return;
    if (!capabilities.dictation.available || !window.ogb) {
      setSpeechError(t("composer.dictationUnavailable"));
      return;
    }
    baseText.current = text.trim();
    if (!recording) pauseReading();
    if (!recording) trackFeature("voice.dictate");
    setRecording((r) => !r);
  };

  // Beside a call's End it gets tapped as the hang-up, so a call moves it to the far side.
  const callStop = stoppable && !locked && callSlot.mounted;
  const stopButton = (
    <button
      onClick={(e) => {
        // Stop mounts where Send was: the second click of a double tap on Send lands here.
        if (e.detail > 1) return;
        if (room?.onStop) room.onStop();
        else if (group) stopRoom(group.id);
        else if (bot && !stopping) {
          const botId = bot.id;
          setStoppingBotId(botId);
          dispatch({
            type: "interrupt",
            botId,
            onSettled: () => setStoppingBotId((current) => (current === botId ? null : current)),
          });
        }
      }}
      aria-label={t("composer.stopTurn")}
      aria-busy={stopping}
      data-orbit-composer-stop=""
      className={cn(
        TOUCH_44,
        // Past the gap lies the call line's blank edge; the sound pill has none to give, so beside it the browser parts the gap between two plain buttons.
        callStop ? "pointer-coarse:after:-right-2.5 in-[[data-orbit-composer-frame]:has([data-live-call-sound])]:pointer-coarse:static in-[[data-orbit-composer-frame]:has([data-live-call-sound])]:pointer-coarse:after:hidden" : "pointer-coarse:after:-left-2.5",
        "flex size-8 shrink-0 items-center justify-center rounded-full bg-ink text-app hover:opacity-80",
        stopping && "animate-pulse",
      )}
      title={t("composer.stop")}
    >
      <Square size={12} className="fill-current" />
    </button>
  );

  const addPhoto = Boolean(boxQuestion) && engineSupportsImages;

  return (
    <div data-composer-root="" className="pointer-events-none relative px-5 pb-3">
      {/* No fill or hairline on this wrapper — those were the black frame
          in the pill's top corners. The dock overlays the transcript. */}
      {speechError && (
        <div className="pointer-events-auto mb-2 w-full rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          {speechError}
        </div>
      )}
      {shownImageNotice && (
        <div role="alert" className="pointer-events-auto mb-2 flex w-full items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger">
          <span className="min-w-0 flex-1">{shownImageNotice}</span>
          <DismissButton onClick={() => setImageNotice(null)} />
        </div>
      )}
      {terminalSendError && (
        <div className="pointer-events-auto mb-2 flex w-full items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger">
          <span className="min-w-0 flex-1">{terminalSendError}</span>
          <DismissButton onClick={() => setTerminalSendError(null)} />
        </div>
      )}
      {/* a tall question, or one only a choice answers, lifts the cap to most of what the keyboard leaves;
          a folded question, to all but the header, a line of chat and the edge under the box.
          --bar is the usage bar's height, which takes nothing from the question */}
      <div data-composer-dock="" className="pointer-events-auto relative flex max-h-[calc(60dvh+var(--bar,0px))] w-full flex-col has-[[data-usage-meter]]:[--bar:28px] has-[[data-tall]]:max-h-[calc(85dvh+var(--bar,0px))] has-[[data-card-part]]:max-h-[calc(85dvh+var(--bar,0px))] max-md:has-[[data-question-row]]:not-has-[[data-question-body]]:max-h-[calc(100dvh-6.5rem)]">
        {pickerOpen && (
          <div
            ref={pickerRef}
            role="listbox"
            aria-label={t("composer.tagBot")}
            onScroll={keepMarkInView}
            className="absolute bottom-full left-2 z-20 mb-2 w-72 overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg"
          >
            {candidates.map((peer, i) => (
              <button
                key={peer.id}
                data-list-press={peer.id}
                role="option"
                aria-selected={i === highlight}
                onClick={() => pickMention(peer)}
                onMouseMove={() => markByHand(peer.id)}
                className={cn(
                  "flex w-full items-center gap-2.5 px-3 py-2 text-left",
                  i === highlight ? "bg-raised-hover" : "",
                  away?.ids.has(peer.id) && "[&>*:not(:last-child)]:opacity-60",
                )}
              >
                {peer.person ? (
                  <span className="flex size-6 items-center justify-center rounded-full bg-raised text-ink-secondary">
                    <User size={14} aria-hidden="true" />
                  </span>
                ) : peer.bot ? (
                  <BotAvatar
                    bot={peer.bot}
                    state={normalizeState(peer.bot.mascotExpression) ?? "happy"}
                    size={24}
                  />
                ) : peer.agent ? (
                  <RoomBotAvatar bot={peer.agent} state="happy" size={24} />
                ) : (
                  <span className="flex size-6 items-center justify-center rounded-full bg-raised text-ink-secondary">
                    <Users size={14} aria-hidden="true" />
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] font-medium text-ink">{peer.label ?? peer.name}</span>
                  {peer.bot && <BotModelLine bot={peer.bot} dot />}
                  {peer.agent?.model && <BotModelLine bot={peer.agent.model} dot />}
                </span>
                <span className="shrink-0 text-xs text-ink-secondary">{peer.person ? t("composer.person") : away?.ids.has(peer.id) ? t("chrome.deviceOffline") : peer.bot || peer.agent ? t("composer.agent") : t("composer.channel")}</span>
              </button>
            ))}
          </div>
        )}
        {/* Notices and reply/approval banners scroll here first, so a long
            list of them shrinks instead of pushing the send row off the
            screen; then the pictures in the box, down to a folded question. */}
        {/* an approval lifts the cap: under it the card's buttons sit below the fold */}
        <div data-composer-tray="" className="min-h-0 max-h-[35dvh] shrink-[9999] overflow-y-auto has-[[data-question-row]]:min-h-12 has-[[data-question-row]]:not-has-[[data-question-body]]:min-h-[55px] has-[[data-pending-approval]]:flex has-[[data-pending-approval]]:max-h-none has-[[data-pending-approval]]:flex-col max-md:max-h-[30dvh] has-[[data-tall]]:flex has-[[data-tall]]:max-h-none has-[[data-tall]]:flex-col">
        {group?.duo?.threadId === threadId && !group.hosted && !replyTo && group.messages.filter((m) => m.role === "user").length === 1 && (text ? (
          text.startsWith(t("startCard.another") + " - ") && <p role="status" className="mb-2 text-[13px] text-ink-secondary">{t("startCard.gameQuestion")}</p>
        ) : (
          <button type="button" data-another-game className={cn(CARD_BUTTON, "mb-2 border border-hairline bg-panel px-3 py-1.5 text-[13px] text-accent-text hover:bg-control")} onClick={() => {
            if (!textRef.current) editText(t("startCard.another") + " - ");
            inputRef.current?.focus();
          }}>{t("startCard.another")}</button>
        ))}
        {group?.waitingBotIds?.map((id) => (
          <p key={id} data-room-bot-wait role="status" className="mb-1.5 px-1 text-[12px] text-ink-secondary">
            {t("teamRoom.botBusy", { name: members?.find((member) => member.id === id)?.name ?? t("chrome.aBot") })}
          </p>
        ))}
        {away?.waits.map((bot) => (
          <p key={bot.id} data-room-bot-offline role="status" className="mb-1.5 px-1 text-[12px] text-ink-secondary">
            {t("teamRoom.botOffline", { bot: bot.name, name: bot.pc || t("teamRoom.host") })}
          </p>
        ))}
        {chain ? (
          <p data-bot-chain role="status" className="mb-1.5 px-1 text-[12px] text-ink-secondary">
            {t("teamRoom.botChain", { n: chain })}
          </p>
        ) : null}
        {room?.readOnly && readOnlyBots.length > 0 && (
          <p data-room-read-only role="status" className="mb-1.5 px-1 text-[12px] text-ink-secondary">
            {t("teamRoom.readOnlyHint", { name: readOnlyBots.map((roomBot) => roomBot.name).join(", ") })}
            {room.readOnly.canShare && ` ${t(readOnlyBots.length === 1 ? "teamRoom.readOnlyShareOne" : "teamRoom.readOnlyShareMany", { host: room.readOnly.host })}`}
          </p>
        )}
        {room?.status?.map((row) => (
          <p key={row.id} data-my-bot-turn role="status" className={cn("mb-1.5 px-1 text-[12px]", row.failed ? "text-danger" : "text-ink-secondary")}>
            {row.text}
          </p>
        ))}
        {catchingUp && !linkDown && (
          <p data-catching-up role="status" className="mb-1.5 px-1 text-[12px] text-ink-secondary">
            {t("composer.catchingUp")}
          </p>
        )}
        {failedSends.map((failed) => (
          <div
            key={failed.id}
            className="mb-2 flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] text-danger"
          >
            <span className="min-w-0 flex-1 truncate">
              {t("composer.notSent", { text: failed.text.trim() || t("composer.attachment") })}
            </span>
            <button
              type="button"
              onClick={() => {
                focusComposerOnSend(inputRef.current);
                retryFailedSend(failed);
              }}
              disabled={locked}
              className={cn(CARD_BUTTON, "shrink-0 px-2 py-1 font-medium hover:bg-danger/10")}
            >
              {t("composer.retry")}
            </button>
            <button
              type="button"
              onClick={() => {
                forgetFailedComposerSend(draftId, failed.id);
                focusComposerOnSend(inputRef.current);
              }}
              aria-label={t("composer.dismissFailed")}
              title={t("chat.dismiss")}
              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-danger/10"
            >
              <X size={13} strokeWidth={2.5} />
            </button>
          </div>
        ))}
        {heldSlot && createPortal([
          ...outbox.map((line) => ({ ...line, next: true, actions: { editable: true, cancel: () => void changeWaiting(line.sendId) } })),
          ...waitingLines.map((entry) => ({ sendId: entry.sendId, text: entry.text, at: entry.at ?? 0, next: true, actions: { sendNow: undefined, cancel: () => dispatch({ type: "cancelWaiting", threadId, sendId: entry.sendId }) } })),
          ...queued.map((entry) => ({ sendId: entry.draft.sendId, text: entry.text, at: entry.at, next: busy, actions: queuedActions(entry) })),
        ].map((entry, index) => {
          const message: Message = { id: entry.sendId, role: "user", kind: "text", text: entry.text, at: entry.at, placeholder: true };
          const files = "files" in entry && entry.files;
          const pictures = files && roomPictures(threadId, files);
          return (
            <div key={entry.sendId} className="contents" data-mid={entry.sendId}>
              <Bubble
                botId={steerBot?.id ?? ""}
                threadId={threadId}
                botName={steerBot?.name ?? ""}
                botFolder={undefined}
                hasMore={false}
                {...versionProps([message], message)}
                pinned={false}
                message={message}
                editing={edits.get(entry.sendId) ?? false}
                isLastBotText={false}
                sendsNext={entry.next && index === 0}
                roomFull={"full" in entry && entry.full}
                queuedFiles={files && <>{pictures && pictures.length > 0 && <AttachedImageGallery pictures={pictures} />}<RoomFileRows base={threadId} files={files} className={cn(entry.text && "mt-2")} /></>}
                queuedActions={entry.actions}
                onStartEdit={(message) => startEdit(threadId, message)}
                onCancelEdit={endEdit}
                onSubmitEdit={changeWaiting}
                onReply={() => {}}
                onMessageMenu={setQueuedMenu}
              />
            </div>
          );
        }), heldSlot)}
        {/* An approval sits on the composer so a waiting bot is impossible to miss. */}
        <DockCard open={Boolean(approval)} className="flex min-h-32 flex-col">
          {approval && (
            <div data-pending-approval className="mb-2 flex min-h-0 flex-col overflow-hidden rounded-2xl border border-accent/40 bg-card">
              <PendingApprovalPanel pending={approval} count={approvals.length} index={0} />
              <PendingApprovalActions
                pending={approval}
                threadId={threadId}
                bot={approvalBot}
                onCancelTurn={() => {
                  if (group) stopRoom(group.id);
                  else if (bot) dispatch({ type: "interrupt", botId: bot.id });
                }}
              />
            </div>
          )}
        </DockCard>
        <DockCard open={Boolean(question) && !boxQuestion} id={question?.id} className="has-[[data-tall]]:flex has-[[data-tall]]:min-h-0 has-[[data-tall]]:flex-col">
          {question && !boxQuestion && (
            <PendingQuestionPanel
              key={question.id}
              message={question}
              head={ownerAsk?.head}
              showDetails={!group && !ownerAsk && question.card?.details?.some(Boolean) && isAppMakerSend(questionLine(question, threadMessages) ?? {})}
              askerName={questionAsker}
              count={questions.length}
              index={questionIndex}
              onJump={jumpId ? () => dispatch({ type: "focusMessage", threadId, messageId: jumpId }) : ownerAsk?.onJump}
              onStep={(step, folded) => {
                const next = questions[questionIndex + step];
                if (!next || !newest) return;
                foldQuestion(next.id, folded);
                setQuestionPick({ id: next.id, newest: newest.id });
              }}
              typed={text}
              attached={attachments.length}
              replying={Boolean(replyTo)}
              movedOn={ownerAsk?.movedOn ?? questionMovedOn}
              onPick={(choice) => {
                freeDraft(question.id);
                if (ownerAsk) ownerAsk.onPick(choice);
                else if (group) dispatch({ type: "answerGroupCard", groupId: group.id, messageId: question.id, answer: choice });
                else if (bot) dispatch({ type: "answerCard", botId: bot.id, messageId: question.id, answer: choice });
              }}
              onDismiss={ownerAsk && !ownerAsk.onDismiss ? undefined : () => {
                freeDraft(question.id);
                (ownerAsk?.onDismiss ?? dismissQuestion)();
              }}
            />
          )}
        </DockCard>
        <div inert={locked}>
        {overChat && <div className="pointer-events-none"><FileDropOverlay label={t("composer.dropToAttach")} /></div>}
        {attachmentNotice && (
          <div className="mb-2 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
            <span className="min-w-0 flex-1">{attachmentNotice}</span>
            <button
              onClick={() => {
                for (const file of checks.values()) file.warned = false;
                showNotice(null);
                focusComposerOnSend(inputRef.current);
              }}
              aria-label={t("chat.dismiss")}
              className="shrink-0 rounded p-0.5"
            >
              <X size={12} />
            </button>
          </div>
        )}
        </div>
        </div>
        {meters}
        <div data-orbit-composer-host className="relative flex min-h-0 flex-col">
          {/* App-ground from the pill's bottom radius down, full-bleed.
              Bubbles may tuck into the pill; they must not paint under it. */}
          <div
            aria-hidden
            className="absolute -left-5 -right-5 top-[calc(100%-1.5rem)] h-[50vh] bg-app"
          />
        <div
          data-orbit-composer-frame
          data-rainbow={rainbow === "off" ? undefined : ""}
          className="relative grid min-h-0 cursor-text grid-cols-[auto_1fr_auto] grid-rows-[auto_max-content_auto] items-center gap-x-2 rounded-3xl bg-raised px-3 pb-2 pt-1"
          onPointerDownCapture={(e) => {
            framePress.current = e.button === 0 && !(e.target as Element).closest(frameControl);
            if (framePress.current && !inputRef.current?.disabled) e.preventDefault();
          }}
          onClick={(e) => {
            const input = inputRef.current;
            if (!framePress.current || e.defaultPrevented || !input || input.disabled || (e.target as Element).closest(`${frameControl}, [data-reply-quote]`)) return;
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
            setCaret(input.value.length);
          }}
        >
          {rainbow !== "off" && <RainbowRing theme={rainbow === "theme"} />}
          {glowKey > 0 && (
            <span
              key={glowKey}
              aria-hidden
              data-composer-glow=""
              className="arrival-glow pointer-events-none absolute inset-0 rounded-[inherit]"
              onAnimationEnd={(event) => {
                if (event.animationName === ARRIVAL_GLOW_ANIMATION) setGlowKey(0);
              }}
            />
          )}
          {question && <HiddenQuestionDot id={question.id} count={questions.length} />}
          {/* the grid row before the first, which a call's caption takes */}
          <div inert={locked} data-composer-pictures="" className="col-span-full row-end-1 flex min-h-0 min-w-0 flex-col-reverse self-stretch overflow-y-auto [--thumb:60px]">
          <div className={cn("w-full shrink-0 *:data-attachment-tray:mb-0.5 *:data-attachment-tray:mt-1", boxQuestion && "*:data-attachment-tray:px-1")}>
          <Fold open={Boolean(boxQuestion)} keep>
            {boxQuestion && (
              <BoxQuestion
                key={boxQuestion.id}
                message={boxQuestion}
                label={t("ask.asks", { name: questionAsker })}
                menu={bot && !preview && !bot.hidden && (
                  <StartMenu bot={bot} className={cn(TOUCH_44, "-ml-2 -mt-[7px] flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-[13px] text-ink-secondary hover:bg-control hover:text-ink", startFlow?.open && "invisible")} />
                )}
                movedOn={questionMovedOn || Boolean(replyTo)}
                onArrive={() => setGlowKey((n) => n + 1)}
                onDismiss={() => {
                  freeDraft(boxQuestion.id);
                  dismissQuestion();
                }}
              />
            )}
          </Fold>
          <ComposerAttachments
            disabled={locked || preview}
            items={shownAttachments}
            onAdd={addAttachments}
            onRemove={removeAttachment}
            onRetryUpload={retryUpload}
            onRepickUpload={(id) => {
              repickTarget.current = id;
              repickInput.current?.click();
            }}
            onDisplayInChatBox={displayPasteInChatBox}
            allowImages={engineSupportsImages}
            onNotice={showNotice}
            localFile={room ? roomPicture : undefined}
            onDropFiles={(files) => void holdReload(pickFiles(files, { onAccepted: focusIfVisible }))}
            dropLabel={room ? t("teamRoom.dropToAttach") : undefined}
            quote={(replyTo || savedReply) && <ReplyQuote message={quote} fallbackName={room ? replyTo?.author?.name : bot?.name} onClear={onClearReply && (() => {
              onClearReply();
              focusComposerOnSend(inputRef.current);
            })} />}
          />
          </div>
          </div>
          <input
            ref={fileInput}
            disabled={locked}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              void holdReload(pickFiles(Array.from(e.target.files ?? []), { onAccepted: () => focusIfVisible(true) }));
              if (photoAsk.current?.wanted() && e.target.files?.length && !text.trim()) setText(photoAsk.current.ask);
              photoAsk.current = undefined;
              // same file twice in a row still fires onChange
              e.target.value = "";
            }}
          />
          <input
            ref={repickInput}
            disabled={locked}
            type="file"
            className="hidden"
            onChange={(e) => {
              repick(e.target.files?.[0]);
              if (e.target.files?.length) focusIfVisible(true);
              e.target.value = "";
            }}
          />
          {((!locked && !room?.offline) || callStop) && (
            <div className="col-start-1 row-start-3 mt-1 flex items-center gap-1">
              {!locked && !room?.offline && <button
                type="button"
                onClick={() => addPhoto ? window.dispatchEvent(new CustomEvent("orbit:pick-photo", { detail: { threadId, ask: "", wanted: () => false } })) : fileInput.current?.click()}
                aria-label={addPhoto ? undefined : t("composer.attach")}
                title={addPhoto ? undefined : t("composer.attach")}
                className={cn(TOUCH_44, "pointer-coarse:after:-left-2.5 flex h-8 shrink-0 items-center justify-center text-ink-secondary hover:bg-control hover:text-ink", addPhoto ? cn(CARD_BUTTON, "-ml-0.5 gap-1.5 px-1.5 text-[13px]") : "w-8 rounded-full")}
              >
                <Paperclip size={addPhoto ? 15 : 17} />{addPhoto && <StartPhotoWord />}
              </button>}
              {callStop && stopButton}
            </div>
          )}
          {callSlot.mounted && callSlot.value?.({ closing: callSlot.closing })}
          <textarea
          ref={setComposerRef}
          data-orbit-composer=""
          rows={1}
          style={nativeSizing ? { fieldSizing: "content" } : undefined}
          value={text}
          onChange={(e) => {
            pasteUndo.current = null;
            const at = e.target.selectionStart ?? e.target.value.length;
            noteInput(pastesOf(draftId), e);
            // dropped text is left selected
            editText(e.target.value, undefined, e.target.selectionEnd ?? at);
            setCaret(at);
            setDismissedAt(null);
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              void holdReload(pickFiles(Array.from(e.clipboardData.files), { pasted: true }));
              return;
            }
            // a wall of text becomes a chip instead of burying the input
            const pasted = e.clipboardData.getData("text/plain");
            // A pasted-text chip reaches people as raw markup.
            if (room) return;
            if (!isLongPaste(pasted)) {
              if (pasted) notePaste(draftId, pasted, "");
              return;
            }
            e.preventDefault();
            // Preserve native paste replacement semantics: if text was
            // selected, the attachment replaces that selection.
            const start = e.currentTarget.selectionStart;
            const end = e.currentTarget.selectionEnd;
            const nextText = start === end ? text : `${text.slice(0, start)}${text.slice(end)}`;
            const added = pasteAttachment(pasted);
            if (text.slice(end).trim()) added.at = start;
            // too big to send inline or to keep in the saved draft, so it goes as a file
            if (!fitsOneSend(composeMessage(nextText, [...attachmentsRef.current, added])) || !setDraftAttachments(composerDraftStore(), draftId, [...attachmentsRef.current, added])) {
              if (start !== end) {
                editText(nextText, undefined, start);
                setCaret(start);
              }
              void holdReload(pickFiles([new File([pasted], "pasted.txt", { type: "text/plain" })]));
              return;
            }
            pasteUndo.current = { text, shown: nextText, restore: (prev) => prev.filter((a) => a.id !== added.id) };
            if (start !== end) {
              editText(nextText, undefined, start);
              setCaret(start);
            }
            editAttachments((prev) => [...prev, added]);
          }}
          onKeyUp={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onClick={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onCompositionStart={() => {
            composingRef.current = true;
            compositionEndedAtRef.current = 0;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            compositionEndedAtRef.current = Date.now();
            compositionHangulRef.current = isHangul(e.data);
          }}
          onBlur={() => {
            keyedHere.current.clear();
            modUsed.current = false;
            prepared.current = null;
            composingRef.current = false;
            compositionEndedAtRef.current = 0;
          }}
          onFocus={requestBotPrewarm}
          onKeyDown={(e) => {
            const key = isComposerEnterKey(e) ? "Enter" : e.key;
            modUsed.current = modUsedAfter(e, modUsed.current);
            if (!e.repeat) keyedHere.current.add(key);
            else if ((key === "Enter" || key === "Escape") && !keyedHere.current.has(key)) return e.preventDefault();
            if ((e.metaKey || e.ctrlKey) && shortcutLetter(e, "undo") && !e.shiftKey && !e.altKey && undoPasteDisplay()) {
              e.preventDefault();
              return;
            }
            if (pickerOpen) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const delta = e.key === "ArrowDown" ? 1 : -1;
                handMarked.current = null;
                setHighlightId(candidates[(highlight + delta + candidates.length) % candidates.length].id);
                return;
              }
              const ime = { composing: composingRef.current, justEnded: Date.now() - compositionEndedAtRef.current < 50, hangul: compositionHangulRef.current };
              if ((isComposerEnterKey(e) && (modUsed.current || (!e.ctrlKey && !e.metaKey)) && composerEnterIntent(e, ime) !== "none") || e.key === "Tab") {
                e.preventDefault();
                keyedHere.current.delete(key);
                pickMention(candidates[highlight]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedAt(mention?.start ?? null);
                return;
              }
            }
            // an empty composer + ArrowUp = edit your last message (like a chat app)
            if (e.key === "ArrowUp" && !hasContent && onEditLast) {
              e.preventDefault();
              onEditLast();
              return;
            }
            // Shift+Enter inserts a newline; plain Enter sends, except on touch
            const enter = composerEnterIntent(e, {
              composing: composingRef.current,
              justEnded: Date.now() - compositionEndedAtRef.current < 50,
              hangul: compositionHangulRef.current,
              touch: window.matchMedia?.("(pointer: coarse)").matches,
              modUsed: modUsed.current,
            });
            if (enter === "send" || enter === "send-after") {
              e.preventDefault();
              send(enter === "send-after");
            }
            if (e.key === "Escape" && recording) {
              e.preventDefault();
              e.stopPropagation();
              setRecording(false);
            } else if (e.key === "Escape" && (replyTo || savedReply) && onClearReply && !composingRef.current && !e.nativeEvent.isComposing && !e.defaultPrevented) {
              // stopPropagation keeps one press from also closing a window or document listener's panel
              e.preventDefault();
              e.stopPropagation();
              onClearReply();
            }
          }}
          disabled={locked}
          placeholder={
            locked
              ? t("composer.finishSetup")
              : recording
              ? t("composer.listening")
              : (pinned ?? question) && !(pinned ?? question)!.card?.options?.length
              ? t("ask.typeAnswer")
              : busyChrome.placeholder
          }
          aria-label={t("composer.messageAria", { name: group ? group.name : room ? room.name : (bot?.name ?? "") })}
            className="col-span-full row-start-2 max-h-[9rem] min-h-6 w-full resize-none overflow-y-auto self-center bg-transparent px-1 py-1 text-[15px] leading-6 text-ink placeholder:text-ink-secondary focus:outline-none max-md:text-[16px]"
          />
        <div className="col-start-3 row-start-3 mt-1 flex items-center gap-1">
          {stoppable && !locked && !callSlot.mounted && stopButton}
        {!locked && !stoppable && !hasContent && !callSlot.mounted && capabilities.dictation.available && (
          <button
            onClick={toggleMic}
            aria-label={recording ? t("composer.stopDictation") : t("composer.startDictation")}
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full",
              recording
                ? "animate-pulse bg-danger/20 text-danger"
                : "text-ink-secondary hover:bg-raised hover:text-ink",
            )}
            title={recording ? t("composer.stopDictationEsc") : t("composer.dictate")}
          >
            <Mic size={18} />
          </button>
        )}
        {hasContent && !locked && (
          <>
          {/* Hidden while sharing is on: the bot types into its own panes. */}
          {canSendToTerminal && bot?.shareTerminalWithChat === false && !busy && (
            <button
              type="button"
              onClick={() => void previewTerminalSend()}
              aria-label={t("terminal.sendToTerminal")}
              title={t("terminal.sendToTerminalTitle", { name: bot?.name ?? "" })}
              disabled={terminalSendBusy}
              className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"
            >
              <TerminalSquare size={16} />
            </button>
          )}
          <button
            onPointerDown={(event) => {
              if (event.pointerType === "touch" && event.isPrimary && !event.currentTarget.disabled && !prefersReducedMotion()) {
                sendPress.current = event.currentTarget.animate?.([{}, { scale: "0.97" }], { duration: MOTION_FAST_MS, easing: EASE_STANDARD, fill: "forwards" });
              }
            }}
            onPointerUp={liftSend}
            onPointerCancel={liftSend}
            {...holdToSendAfter((after) => {
              // half a second after the finger went down the person may be typing elsewhere
              if (!after || document.activeElement === document.body) focusComposerOnSend(inputRef.current);
              send(after);
            })}
            disabled={uploading || room?.offline}
            aria-label={t(busyChrome.sendAriaKey)}
            title={uploading ? t("composer.uploadWaiting") : t(busyChrome.sendTitleKey)}
            className={cn(TOUCH_44, "pointer-coarse:after:-right-2.5 flex size-8 shrink-0 select-none items-center justify-center rounded-full bg-accent text-accent-ink hover:brightness-110 [-webkit-touch-callout:none] disabled:opacity-40")}
          >
            <ArrowUp size={17} />
          </button>
          </>
          )}
          {(callButton || onCall) && caller && !hasContent && !locked && !callSlot.mounted && (callButton ?? (
            <>
              <CallGear bot={caller} room={!bot} className="max-md:-my-1" />
              <button
                type="button"
                onClick={onCall}
                onPointerEnter={(event) => { if (event.pointerType === "mouse") warmCallAudio(); }}
                onFocus={warmCallAudio}
                aria-label={t("composer.call", { name: caller.name })}
                title={t("composer.call", { name: caller.name })}
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink hover:brightness-110"
              >
                <Phone size={16} />
              </button>
            </>
          ))}
          </div>
        </div>
        </div>
      </div>
      {queuedMenu?.kind === "message" && (
        <MessageMenu
          x={queuedMenu.x} y={queuedMenu.y} opener={queuedMenu.opener} target={queuedMenu.target}
          onReply={() => {}} onPin={() => {}} onClose={() => setQueuedMenu(null)}
        />
      )}
      {sendPreview.value && (
        <ConfirmDialog
          closing={sendPreview.closing}
          title={t("terminal.sendToTerminalTitle", { name: bot?.name ?? "" })}
          body={
            <span className="block">
              <span className="block">{t("terminal.sendToTerminalHelp")}</span>
              <span className="mt-2 block text-[11px] text-ink-secondary">
                {sendPreview.value.snapshot.cwd} · session {sendPreview.value.snapshot.sessionId.slice(0, 8)} · generation {sendPreview.value.snapshot.generation}
              </span>
              <span className="mt-3 block max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-raised px-3 py-2 font-mono text-[12px] text-ink">
                {sendPreview.value.text}
              </span>
            </span>
          }
          confirmLabel={t("terminal.sendToTerminal")}
          danger={false}
          onConfirm={() => void confirmTerminalSend()}
          onCancel={() => {
            if (!terminalSendBusy) setTerminalSendPreview(null);
          }}
        />
      )}
    </div>
  );
}
