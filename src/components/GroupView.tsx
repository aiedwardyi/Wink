// A room: several bots + you in one shared thread. The sidebar and call view
// carry the personality; avatars inside the room stay still so a busy group
// does not become a wall of competing motion. Plain messages go to the room's
// default responder; @mentions override that routing.
import { ActivityChip, ErrorRow, NoteMessage, PinnedBanner, commPeer } from "./ChatView";
import { CodexAstraUpdateNotice } from "./EngineSetup";
import { ChatGuide } from "./ChatGuide";
import { askEndLine } from "../../shared/ask-end";
import { CODEX_ASTRA_FALLBACK, CODEX_ASTRA_UPDATE } from "../../shared/codex-astra";
import { CopyButton, FoldToggle, TimestampLabel, USER_FOLD_CLASS, userTextFolds } from "./ChatBubble";
import { AppErrorBanner } from "./AppErrorBanner";
import { ChatScene, sceneOf } from "./ChatScene";
import { DaySeparator } from "./DaySeparator";
import { JumpToLatest } from "./JumpToLatest";
import { PromptBanner } from "./PromptBanner";
import { VerdictCard } from "./VerdictCard";
import { VerifyCard } from "./VerifyCard";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, FolderOpen, Loader2, MessageSquareReply } from "lucide-react";
import { isVoiceLine, wasTyped } from "../../shared/live-call";
import { translationNames } from "../../shared/message-language";
import { friendHelloId, isVisitor } from "../../shared/visitors";
import { leftFolder } from "../../shared/group-folder";
import { fromTeammate } from "../../shared/room-routing";
import {
  api,
  useStore,
  useStreamSelect,
  useStoreDispatch,
  openNotificationTarget,
  type Bot,
  type Group,
  type GroupDefaultResponder,
  type Message,
} from "@/state/store";
import { roomRows } from "@/state/row-places";
import type { RoomJoin, TeamBot } from "@/state/store-types";
import { useOwnerAsks } from "./OwnerAsk";
import { PlayButton, PlayBar } from "./PlayBar";
import { readingFor } from "@/lib/tts/reading";
import { botFace, BotAvatar, RoomBotAvatar, roomBotFace } from "./Avatar";
import { buildPeopleRoster, type PeopleRosterIdentity } from "./WorkerRows";
import { CallWidgetSlot } from "./CallSlots";
import { DockedPresence, MessageBoundary, TurnPresence, replySlot, roomTurnDriver, useReplyDock, useReplyKeys, type ReplyDock } from "./TurnPresence";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { isArcadeSkin, isTerminalToolSkin, useSkin } from "@/lib/skins";
import { useOfflineJobs } from "@/lib/use-offline-jobs";
import { useHelperReceipts } from "@/lib/use-helper-receipts";
import { logLine } from "@/lib/terminal-skin";
import { DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { isAskUserCard, openQuestions, visibleRequests, pinnedQuestion, shownAnswer } from "@/lib/open-question";
import { isRinging } from "@/lib/routine-ring";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { shortcutLetter } from "@/lib/shortcuts";
import { DEFAULT_MAUS_COLOR, normalizeState } from "@/lib/mascot";
import { groupPresenceResponder, groupResponseHint } from "@/lib/group-routing";
import { mainRows, mainSpeakerId, worksInGroup } from "@/lib/group-speakers";
import { hostActivity, localActivity } from "@/lib/activity-pages";
import { helperJobs, roomAway, type GroupJobsInput } from "@/lib/group-jobs";
import { ChatMarkdown } from "./ChatMarkdown";
import { LinkedText } from "./LinkedText";
import { ChatOptionChips } from "./ChatOptionChips";
import { QuestionChoiceCard } from "./QuestionChoiceCard";
import { useCopyText } from "@/lib/clipboard";
import { keepGuestLink } from "@/lib/guest-link";
import { AskUserRecord } from "./AskUserRecord";
import { MemorySaveChip, MemorySaveRun } from "./MemorySaveChip";
import { PeerMessageBody, commLabel } from "./PeerMessage";
import { detectChatOptions, laterUserAnswer } from "@/lib/chat-options";
import { focusComposerOnActivation, shouldFocusComposerOnTranscriptClick } from "@/lib/focus-composer";
import { Composer } from "./Composer";
import { ContextCompactionDivider, TaskRecoveryCard } from "./TaskRecoveryCard";
import { roomRecoveryBusy, roomRecoveryPacket } from "@/lib/task-recovery";
import { ChatFindBar } from "./ChatFindBar";
import { ReconnectingCue } from "./ReconnectingCue";
import { showChannelCallControl } from "@/lib/friends-chrome";
import { ReplyQuote } from "./ReplyQuote";
import { ConnectorCard } from "./ConnectorCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { hasRoutineExecutionTask, RoutineRunCard } from "./RoutineRunCard";
import { WorkerRow, useWorkerRows, type ShownRun } from "./WorkerRows";
import { openPanes, rosterLabels, shownWorkers, workerRuns } from "@/lib/worker-runs";
import { heldWorkerRuns, paneWorkerRuns } from "@/lib/worker-runs-held";
import { AttachedImageGallery, ShownImage } from "./AttachmentPreview";
import { MediaViewerProvider } from "./MediaViewerProvider";
import { FileAttachmentRows } from "./FileAttachmentRow";
import { HostFileRows, RoomFileRows, RoomLineTranslation, RoomTranslateButton, RoomTranslationText, roomPictures } from "./TeamRoomRow";
import { GroupCallButton, GroupCallOverlay } from "./GroupCallView";
import { hasReactions, ReactionBar, ReactionChips } from "./Reactions";
import { MessageMenu, SelectionMenu, contextClickKind, endSelectMode, isTouchPrimary, messageMenuProps, type MessageMenuRequest } from "./MessageMenu";
import { ApprovalCard } from "./ApprovalCard";
import { RoomTitle } from "./RoomTitle";
import { RoomNotice } from "./RoomNotice";
import { RoomPicture } from "./RoomPicture";
import { ShowPaneButton } from "./ShowPaneButton";
import { GroupArchiveBar } from "./GroupArchiveBar";
import { GroupJoinLine, PersonLabel } from "./GroupPeople";
import { useGroupArchive } from "@/lib/group-archive";
import { joinsOutsideCards, placeJoins } from "@/lib/room-joins";
import { answerOwnerAsk, groupPictureBase, hostAskEnds, hostLines, hostRoomBase, reactionNames, roomJoins, roomLessons, roomNoticeText, roomOwnerAsks, roomPeople, roomPhotoBase, roomPictureUrl, roomSharedBots, roomTeamBots, setHostNotice } from "@/lib/team-rooms";
import { groupActivityRuns, itemMatchesFind, shownRunStep, type LinkedApproval } from "@/lib/activity-runs";
import { messageVisible, roomTranscriptRows } from "@/lib/room-transcript";
import { isShownMessage, withoutNotices } from "@/lib/shown-message";
import { roomRetry } from "@/lib/room-retry";
import { useTranslationAvailable } from "@/lib/room-translate";
import { ActivityRun } from "./ActivityRun";
import { FolderFix } from "./FolderFix";
import { CHAT_IMAGE } from "@/lib/chat-image";
import { CARD_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { councilRows } from "@/lib/council-rows";
import { catalogModelLabel } from "@/lib/model-chip";
import { councilView } from "../../shared/council";
import { CouncilCard } from "./CouncilCard";
import { Fold } from "./Fold";
import { copyNumbered, selectedText } from "@/lib/selected-text";
import { trackButton } from "@/lib/usage-stats";
import { useSearchFindSeed } from "@/lib/chat-find";
import { useFindCurrentId } from "@/lib/chat-find";
import { useFocusMessage } from "@/lib/focus-message";
import { createEarlierWindow, screenImageUrl, useEarlierPage, useForwardWindow, useJumpWindow, useOlderMessages, useThreadMessage, useTranscriptHead } from "@/lib/message-pages";
import { useOlderOnScroll } from "@/lib/use-older-on-scroll";
import { BOTTOM_FOLLOW_THRESHOLD, captureTranscriptScroll, FINGER_LEAVES_BOTTOM, holdFollowForTouch, isBottomFollowScroll, keyLeavesBottom, newestBelowView, onStopFollow, readerLeavesBottom, restoreTranscriptScroll, scrollToFollowBottom, shouldResumeBottomFollow, spaceAfterNewestRow, transcriptUnderfilled, underFinger, wheelLeavesBottom, type TranscriptScroll } from "@/lib/bottom-follow";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { holdUnderStrip, rememberReadingPlace } from "@/lib/hold-under-strip";
import { CHAT_PEEK_WINDOW_SIZE, ChatPeekPart, peekRows, useChatPeekRows, useChatPeekSettled, useChatPreview } from "@/lib/chat-preview";
import { useBackLayer } from "@/lib/use-back-layer";
import { lockAxis, type SwipeAxis } from "@/lib/swipe-motion";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { TRANSCRIPT_GAP, useComposerDockPad } from "@/lib/composer-dock";
import { roomSendOrder, turnPresenceWaiting, withAcceptedMessages, withStreamingMessage } from "@/lib/send-accept";
import { openGroupPeople, openGuestLink, picturedReplies, useGroupTab } from "@/lib/show-pane";
import { useI18n } from "@/lib/i18n";
import { useSavedField } from "@/lib/saved-field";
import { bulletinSaved, heldBulletin, holdBulletin } from "@/lib/room-bulletin";
import { useRoomTurnStage } from "@/lib/room-turn";
import { useLiveReplies, useLiveReply, useThreadTurn } from "@/lib/thread-stream";
import { workStart } from "@/lib/turn-origin";
import { liveReply } from "@/lib/turn-stage";
import { splitAttachedImages, TAPPED } from "@/lib/composer-attachments";
import { usePresence } from "@/lib/use-presence";
import {
  TRANSCRIPT_FIRST_SIZE,
  TRANSCRIPT_TAIL_SIZE,
  TRANSCRIPT_WINDOW_SIZE,
  focusWindow,
  followedWindow,
  resolveTranscriptWindow,
  tailWindowStart,
} from "@/lib/transcript-window";
import { useReplyDraft } from "@/lib/drafts";
import { useReplyFocus, useReplyTargetInView } from "@/lib/reply-focus";
import { lazyView } from "@/lib/stale-build";
import { useStartFlow } from "@/lib/start-flow";

const StartBar = lazyView(() => import("./StartBar"));

/** One activity row in a room: the 1:1 rows, plus the room's folder fix and a still comm avatar. */
export function RoomToolChip({
  message,
  notices,
  onRetry,
  group,
  readOnly,
  onMessageMenu,
}: {
  message: Message;
  notices?: LinkedApproval[];
  onRetry?: (callbacks?: { onError?: () => void }) => void;
  group?: Group;
  readOnly?: boolean;
  onMessageMenu?: (menu: MessageMenuRequest) => void;
}) {
  const { dispatch, state } = useStore();
  const { t } = useI18n();
  const [retried, setRetried] = useState(false);
  const tool = message.tool;
  if (!tool) return null;
  if (tool.name === "memory.save") return <MemorySaveChip summary={tool.spoken ?? ""} at={message.at} room />;
  const handleRetry = onRetry
    ? () => {
        if (retried) return;
        if (!tool.folder) trackButton("retry", message.id);
        setRetried(true);
        onRetry({ onError: () => setRetried(false) });
      }
    : undefined;
  if (tool.folder) return <FolderFix folder={tool.folder} botId={message.from?.botId} group={group} onRetry={handleRetry} />;
  const comm = message.comm;
  if (comm) {
    const peer = commPeer(state.bots, comm);
    const face = (
      <>
        <RoomBotAvatar bot={peer ?? { name: comm.withName, color: comm.withColor }} state="happy" size={16} animated={false} />
        <span className="min-w-0 max-w-[480px] truncate">{commLabel(message, t)}</span>
      </>
    );
    const chip = (
      <div className="flex justify-start">
        {comm.groupId ? (
          <button
            type="button"
            onClick={() => dispatch({ type: "select", id: comm.groupId })}
            title={t("chat.openConversation", { name: comm.withName })}
            className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-transparent px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink focus-visible:bg-control focus-visible:text-ink"
          >
            {face}
            <ChevronRight size={13} className="shrink-0" />
          </button>
        ) : (
          // a queued handoff has no pair room until it sends
          <div className="flex min-w-0 max-w-full items-center gap-2 border border-transparent px-3 py-1.5 text-[13px] text-ink-secondary">{face}</div>
        )}
      </div>
    );
    if (!message.text) return chip;
    const menuProps = group && onMessageMenu
      ? messageMenuProps({ threadId: group.threadId, message, copyText: message.text, user: false, pinned: false, canPin: false }, onMessageMenu)
      : {};
    return (
      <div {...menuProps} tabIndex={-1}>
        {chip}
        <PeerMessageBody text={message.text} />
        {group && <ReactionChips threadId={group.threadId} message={message} corner="left" className="static mt-1 ml-3 max-w-full translate-y-0" readOnly={!onMessageMenu} />}
      </div>
    );
  }
  if (tool.name === CODEX_ASTRA_UPDATE) return <CodexAstraUpdateNotice instanceId={tool.updateInstanceId} />;
  if (tool.name === CODEX_ASTRA_FALLBACK) return <ChatGuide text={t("chat.codexAstraFallback")} />;
  if (!tool.name.startsWith("error:")) return <ActivityChip message={message} notices={notices} />;
  if (tool.name === `error: ${askEndLine("cancelled", message.from?.name ?? "")}`) return <ChatGuide notice text={t("askEnd.youStopped")} />;
  const member = message.from?.botId ? state.bots.find((bot) => bot.id === message.from?.botId) : undefined;
  const question = tool.safetyRefusal && group?.messages.findLast(wasTyped);
  const canSwitch = question && !readOnly && member && group && !member.hidden && group.memberIds.includes(member.id) &&
    !tool.otherPc && !worksInGroup(group, member.id) && !isVisitor(question.author) && !question.queued &&
    message.turnLineId === question.id && group.messages.findLast(row => row.from?.botId === member.id)?.id === message.id;
  const accountId = tool.accountId;
  const setupId = accountId ?? (tool.setup || tool.signIn ? member?.modelSelection?.instanceId : undefined);
  const turnInstanceId = tool.engineId ?? message.turnModel?.instanceId;
  const driverKind = turnInstanceId
    ? state.instances.find((instance) => instance.instanceId === turnInstanceId)?.driverKind ?? turnInstanceId
    : undefined;
  return (
    <ErrorRow
      botId={member?.id ?? ""}
      botName={member?.name ?? message.from?.name}
      message={tool.name.slice(6).trim()}
      receivedAt={message.at}
      onRetry={handleRetry}
      retryDisabled={retried}
      setupInstance={setupId ? state.instances.find((instance) => instance.instanceId === setupId) : undefined}
      bound={Boolean(accountId)}
      usageLimit={tool.usageLimit}
      usageWait={tool.usageWait}
      otherPc={tool.otherPc}
      driverKind={driverKind}
      signIn={tool.signIn}
      accountRefused={tool.accountRefused}
      safetyRefusal={tool.safetyRefusal}
      switchFor={canSwitch ? { bot: member, threadId: group.threadId, messageId: message.id } : undefined}
      identities={state.instances.map((instance) => instance.snapshot.account)}
    />
  );
}

/** 16px maus + name, shown once per sender cluster. */
function ClusterLabel({ bot, teamBot, name, color }: { bot?: Bot; teamBot?: TeamBot; name: string; color: Bot["color"] }) {
  return (
    <div className="mt-1 flex items-center gap-1.5 pl-0.5">
      <RoomBotAvatar
        bot={bot ?? teamBot ?? { name, color }}
        state={normalizeState(bot?.mascotExpression) ?? "happy"}
        size={16}
        motion="none"
        motionKey={0}
        animated={false}
      />
      <span data-room-speaker className="text-[11px] font-medium text-ink-secondary">{name}</span>
    </div>
  );
}

function RoomReplyQuote({ group, replyToId, transcript, fallbackName }: { group: Group; replyToId: string; transcript: Message[]; fallbackName?: string }) {
  const dispatch = useStoreDispatch();
  const target = useThreadMessage(
    group.threadId,
    group.hasMore ? replyToId : undefined,
    transcript.find((candidate) => candidate.id === replyToId),
  );
  return target ? (
    <div className="mb-2">
      <ReplyQuote
        message={target}
        fallbackName={fallbackName}
        compact
        onJump={() => dispatch({ type: "focusMessage", threadId: group.threadId, messageId: target.id })}
      />
    </div>
  ) : null;
}

function FriendChoices({ group, roomId }: { group: Group; roomId: string }) {
  const { locale, t } = useI18n();
  const dispatch = useStoreDispatch();
  const copyText = useCopyText();
  const { save } = useSavedField(`group:${group.id}:copy-link`);
  const [copy, add] = locale === "ko" ? ["링크 복사", "봇 추가"] : ["Copy the link", "Add a bot"];
  const address = async () => {
    const answer = await keepGuestLink(roomId, false);
    if ("problem" in answer) dispatch({ type: "error", message: t(answer.problem) });
    else if (answer.link.url) return answer.link.shortUrl ?? answer.link.url;
    else if (answer.link.open) dispatch({ type: "error", message: t("teamRoom.phoneOff") });
    else openGuestLink(group.threadId);
  };
  const pick = (option: string) => {
    if (option === add) return openGroupPeople(group.threadId, "addBot");
    return save(async () => {
      if (await copyText(address())) window.dispatchEvent(new Event("orbit:guest-link-copied"));
    });
  };
  return <QuestionChoiceCard className="mt-2" options={group.visitors ? [copy, add] : [add]} onPick={pick} />;
}

const NO_JOINS: RoomJoin[] = [];
const lastEntry = (row: Message) => row.roomParts?.at(-1) ?? row.roomEntryId;
const NO_ONLINE: readonly string[] = [];
const NO_ROWS: Message[] = [];
const NO_RUNS: ShownRun[] = [];

export const Transcript = memo(function Transcript({
  bare = false,
  group,
  members,
  messages: listed,
  transcript,
  questionTranscript = transcript,
  streamingMessage: streamingRow,
  streamBefore,
  replying = NO_ROWS,
  drafts = NO_ROWS,
  onLiveText,
  dock,
  onReply,
  onMessageMenu,
  workers,
  joins = NO_JOINS,
  liveTail = true,
  readOnly = false,
}: {
  /** One answer inside its question's card: no day line and no name above it. */
  bare?: boolean;
  group: Group;
  members: Bot[];
  /** The windowed suffix of group.messages — the boundary lives in GroupView. */
  messages: Message[];
  /** Full room transcript, used to resolve quoted messages outside the mounted window. */
  transcript: Message[];
  questionTranscript?: Message[];
  streamingMessage: Message | null;
  streamBefore?: Message;
  /** One row per bot answering side by side, without its text. */
  replying?: Message[];
  /** Replies that could not be saved. */
  drafts?: Message[];
  /** Live reply text changed: GroupView keeps a following list at its end. */
  onLiveText?: () => void;
  dock: ReplyDock | null;
  onReply: (message: Message) => void;
  onMessageMenu: (menu: MessageMenuRequest) => void;
  workers: ShownRun[];
  joins?: RoomJoin[];
  liveTail?: boolean;
  /** An older task: shown, never changed. */
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const skin = useSkin();
  const roomBase = group.hosted ? hostRoomBase(group.hosted.roomId) : null;
  const canTranslate = useTranslationAvailable(roomBase ?? "");
  const terminal = isTerminalToolSkin(skin);
  const showToolCalls = showToolCallsEnabled(state.config);
  const showActivities = showToolCalls || terminal;
  const shownRows = useChatPeekRows();
  const live = useLiveReplies(shownRows ? replying : NO_ROWS);
  const council = useMemo(() => councilRows(transcript), [transcript]);
  const messages = useMemo(() => {
    const plain = bare || !council.folded.size ? listed : listed.filter((row) => !council.folded.has(row.id));
    const rows = peekRows(plain, shownRows);
    return shownRows && (drafts.length || live.length) ? [...rows, ...drafts, ...live.filter((row) => !drafts.some((draft) => draft.id === row.id))] : rows;
  }, [bare, council, listed, shownRows, drafts, live]);
  const streamingMessage = useLiveReply(shownRows ? streamingRow : null, group.threadId);
  const replyKey = useReplyKeys(streamingMessage && replySlot(group.threadId, streamingMessage, transcript));
  const sideText = [...drafts, ...live].map((row) => row.text).join("\n");
  useEffect(() => onLiveText?.(), [streamingMessage?.text, sideText, onLiveText]);
  const memberOf = (id?: string) => members.find((b) => b.id === id);
  const teamBotOf = (id?: string) => roomTeamBots(group).find((b) => b.id === id);
  const hostName = state.config?.profile?.name ?? "", guests = roomPeople(group), teamBots = roomTeamBots(group);
  const withoutNames = useMemo(() => roomBase ? translationNames(null, [hostName, ...[...guests, ...members, ...teamBots].map((member) => member.name)]).without : undefined, [roomBase, hostName, guests, members, teamBots]);
  const people = useMemo(() => {
    if (!group.hosted) return undefined;
    const names = reactionNames(roomPeople(group));
    for (const m of transcript) if (m.author?.kind === "person") names.set(`person:${m.author.id}`, m.author.name);
    return names;
  }, [group, transcript]);
  // Several bots working at once turn a room into a wall of chips; fold the
  // finished ones the same way a 1:1 chat does.
  const { workerAt, open, toggle } = useWorkerRows(workers, messages);
  const items = useMemo(
    () => groupActivityRuns(
      withStreamingMessage(messages, streamingMessage, streamBefore),
      terminal,
      (m) => workerAt.has(m.id) ? Boolean(workerAt.get(m.id)) : messageVisible(m, showToolCalls, showActivities),
    ),
    [messages, streamingMessage, streamBefore, terminal, showToolCalls, showActivities, workerAt],
  );
  const rows = useMemo(
    () => roomTranscriptRows(items, { showToolCalls, showActivities, workers: workerAt }),
    [items, showToolCalls, showActivities, workerAt],
  );
  const { pictured, tailPictures } = useMemo(() => picturedReplies(transcript), [transcript]);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const toggleFold = (id: string) => setUnfolded((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const joinsAt = useMemo(
    () => placeJoins(joinsOutsideCards(joins, transcript, council.folded, lastEntry), items.map((item, i) => {
      const message = item.kind === "message" ? item.message : item.messages[0];
      return { id: lastEntry(message), at: message.at, hidden: !rows[i].visible };
    }), !group.hasMore && messages[0]?.id === transcript[0]?.id, liveTail),
    [joins, items, rows, messages, transcript, council, group.hasMore, liveTail],
  );
  const joinLine = (grouped?: RoomJoin[]) => grouped?.length ? <GroupJoinLine joins={grouped} people={roomPeople(group)} photoBase={group.hosted && roomPhotoBase(group.hosted.roomId)} /> : null;
  const focus = state.focusMessage;
  const focusedId = focus && !focus.consumed && focus.threadId === group.threadId ? focus.messageId : null;
  const findCurrent = useFindCurrentId();
  const pinnedQuestionId = useMemo(
    () => pinnedQuestion({ messages: withAcceptedMessages(group.messages, state.acceptedSends?.[group.threadId]), pageHead: group.pageHead, routines: state.routines, earlierRequests: group.earlierRequests, hasMore: group.hasMore })?.id,
    [group.messages, group.threadId, group.pageHead, group.earlierRequests, group.hasMore, state.routines, state.acceptedSends],
  );
  const lastBotTextId = useMemo(
    () => transcript.findLast((entry) => entry.role === "bot" && entry.kind === "text" && !isVoiceLine(entry) && isShownMessage(entry))?.id,
    [transcript],
  );
  const failed = group.messages.at(-1)?.from?.botId;
  const target = roomRetry(group.messages, members, group, group.threadId, worksInGroup(group, failed) ? failed : null, { allowSetup: true });
  const onRetryFor = (messageId: string) =>
    target && !readOnly && messageId === target.messageId
      ? (callbacks?: { onError?: () => void }) => {
          const onError = callbacks?.onError;
          dispatch({
            type: "sendGroup",
            groupId: group.id,
            text: target.text,
            replyToId: target.replyToId,
            mentionIds: target.mentionIds,
            retryOf: target.retryOf,
            threadId: target.threadId,
            pasted: TAPPED,
            onError,
          });
        }
      : undefined;
  const slots = new Set<string>();
  // Two branches can share a reply slot; only the newest visible reply takes the dock.
  const dockTargetId = dock
    ? items.reduce<string | null>(
        (target, item, i) =>
          rows[i].visible && item.kind === "message" && item.message.role === "bot" && item.message.kind === "text" && !isVoiceLine(item.message) ? item.message.id : target,
        null,
      )
    : null;
  return (
    <>
      {items.map((item, i) => {
        const { visible } = rows[i];
        const newDay = !bare && rows[i].newDay;
        const arrivals = joinsAt.at.get(i);
        const dated = arrivals?.[0]?.afterId === undefined;
        const cluster = !bare && rows[i].cluster;
        const found = item.kind === "message"
          ? item.message.kind === "activity" && itemMatchesFind(item, findCurrent)
          : itemMatchesFind(item, findCurrent);
        if (!visible && !found) return null;
        const settled = i < items.length - 1 ? "" : undefined;
        if (item.kind !== "message") {
          const first = item.messages[0];
          const forceOpen = found || item.messages.some((step) => step.id === focusedId);
          return (
            <div key={item.id} className="contents" data-run={item.id} data-settled={settled} {...logLine(skin === "logfile", first.at, item.messages)}>
              {!dated && joinLine(arrivals)}
              {newDay && <DaySeparator at={first.at} />}
              {dated && joinLine(arrivals)}
              {first.from && cluster && (
                <ClusterLabel bot={memberOf(first.from.botId)} teamBot={teamBotOf(first.from.botId)} name={first.from.name} color={first.from.color} />
              )}
              {item.kind === "memory" ? (
                <MemorySaveRun messages={item.messages} forceOpen={forceOpen}>
                  {item.messages.map((step) => (
                    <div key={step.id} className="contents" data-mid={step.id}>
                      <RoomToolChip message={step} />
                    </div>
                  ))}
                </MemorySaveRun>
              ) : (
                <ActivityRun messages={item.messages} forceOpen={forceOpen}>
                  {item.messages
                    .filter((step) => shownRunStep(step, { terminal, showActivities, findId: findCurrent, notices: item.notices?.get(step.id) }))
                    .map((step) => (
                    <div key={step.id} className="contents" data-mid={step.id} data-find-for={item.notices?.get(step.id)?.map((notice) => notice.message.id).join(" ") || undefined}>
                      <RoomToolChip
                        group={group}
                        readOnly={readOnly}
                        message={step}
                        notices={item.notices?.get(step.id)}
                        onRetry={onRetryFor(step.id)}
                        onMessageMenu={readOnly ? undefined : onMessageMenu}
                      />
                    </div>
                  ))}
                </ActivityRun>
              )}
            </div>
          );
        }
        const m = item.message;
        const user = m.role === "user";
        const person = user && m.author?.kind === "person" ? m.author : null;
        const mine = user && !person;
        const streaming = m === streamingMessage || live.includes(m);
        // rooms ship every branch, so two replies can share a parent
        const slot = !user && m.kind === "text" ? replySlot(group.threadId, m, transcript) : null;
        const worker = workerAt.get(m.id);
        // a worker's row moves to its newest note; a new key there would drop the row and build it again
        const key = (slot && replyKey(slot, slots, m)) || (worker ? `worker:${worker.run.id}` : user && m.sendId && !slots.has(m.sendId) ? m.sendId : m.id);
        slots.add(key);
        const docked = dock && dock.slot === slot && m.id === dockTargetId ? dock : null;
        const said = shownAnswer(m);
        const attachedImages = user && said ? splitAttachedImages(said) : null;
        const folded = mine && !unfolded.has(m.id) && userTextFolds(attachedImages?.display ?? said);
        const speaker = memberOf(m.from?.botId);
        const guest = !speaker && m.from && teamBotOf(m.from.botId);
        const reading = readingFor(m, group.threadId, m.from?.name ?? m.author?.name ?? speaker?.name ?? group.name,
          speaker ? botFace(speaker) : guest ? roomBotFace(guest) : undefined, streaming || docked?.live);
        const menuTarget =
          m.kind === "text" && (m.text || m.roomFiles?.length) && !m.placeholder && !readOnly
            ? {
              threadId: group.threadId,
              message: m,
              copyText: attachedImages?.display ?? said,
              reading,
              user: mine,
              pinned: roomBase ? group.notice?.entryId === m.roomEntryId : group.pinnedMessageId === m.id,
              canPin: (!roomBase || Boolean(m.roomEntryId)) && (user || (!streaming && !docked?.live)),
              notice: Boolean(roomBase),
            }
            : null;
        const detectedOptions =
          !user && !streaming && m.kind === "text" ? detectChatOptions(m.text ?? "") : null;
        const answeredChoice = detectedOptions ? laterUserAnswer(transcript, m.id) : null;
        const optionChoices =
          detectedOptions && (answeredChoice != null || m.id === lastBotTextId)
            ? detectedOptions
            : null;
        const markdownText =
          optionChoices?.messagePrefix != null ? optionChoices.messagePrefix : (m.text ?? "");
        const choicesOnly = Boolean(optionChoices) && !markdownText.trim() && !m.replyToId;
        const copyText = attachedImages?.display ?? said;
        const translateText = user ? copyText : markdownText;
        const translateId = !roomBase ? undefined : user ? (person ? m.roomEntryId : undefined) : `m-${m.id}`;
        const left = leftFolder(group.tasks?.find((task) => task.threadId === group.threadId), m);
        // the room's pinned folder, else its shared desk, else the writer's own
        const botFolder = (left !== undefined ? left : group.pinnedCwd === undefined ? group.cwd : group.pinnedCwd) ?? memberOf(m.from?.botId)?.cwd ?? memberOf(m.from?.botId)?.workspaceDir;
        const routineOwner = m.kind === "routine.run" ? memberOf(m.from?.botId) : undefined;
        const routineExecutionThreadId = m.routineRun?.executionThreadId;
        const routineTarget = routineOwner && hasRoutineExecutionTask(routineOwner.tasks, routineExecutionThreadId)
          ? { botId: routineOwner.id, threadId: routineExecutionThreadId }
          : undefined;
        const routineRun = m.kind === "routine.run" ? state.routineRuns.find((run) => run.id === m.routineRun?.runId) : undefined;
        const row = worker ? (
          <WorkerRow {...worker} live={null} open={open.has(worker.run.id)} onToggle={() => toggle(worker.run.id)} />
        ) :
          // a member can hit a permission ask mid-turn; without this the
          // card never rendered here and the bot waited out its timeout.
          // `tool` distinguishes a permission from a QUESTION — a question
          // only accepts an "answer", so routing it here would offer an
          // Allow the broker rejects
          m.kind === "note" ? (
            m.verify ? <VerifyCard card={m.verify} threadId={group.threadId} messageId={m.id} /> : <NoteMessage message={m} />
          ) : m.kind === "secret" && m.secret && m.from?.botId ? (
            <SecretRequestCard botId={m.from.botId} threadId={group.threadId} message={m} />
          ) : m.kind === "connector" && m.connector && m.from?.botId ? (
            <ConnectorCard botId={m.from.botId} threadId={group.threadId} message={m} />
          ) : m.kind === "options" && m.card?.requestId && m.card.tool ? (
            <div className="flex justify-start">
              <ApprovalCard chat={readOnly ? undefined : group} bot={memberOf(m.from?.botId)} message={m} />
            </div>
          ) : isAskUserCard(m) ? (
            <div className="flex justify-start empty:hidden">
              <AskUserRecord
                message={m}
                transcript={questionTranscript}
                askerName={memberOf(m.from?.botId)?.name ?? m.from?.name}
                pinned={pinnedQuestionId === m.id && focus?.messageId !== m.id}
                onPick={readOnly ? undefined : (answer) => dispatch({
                  type: "answerGroupCard", groupId: group.id, messageId: m.id, answer,
                  view: { threadId: group.threadId, messages: questionTranscript },
                })}
              />
            </div>
          ) : m.kind === "compaction" ? (
            <ContextCompactionDivider message={m} />
          ) : m.kind === "routine.run" ? (
            <div className="flex justify-start">
              <RoutineRunCard
                message={m}
                ringing={Boolean(routineRun && isRinging(routineRun))}
                onOpen={routineTarget
                  ? () => openNotificationTarget(dispatch, routineTarget, state)
                  : undefined}
              />
            </div>
          ) : m.kind === "activity" && m.tool ? (
            <RoomToolChip
              group={group}
              readOnly={readOnly}
              message={m}
              notices={item.notices}
              onRetry={onRetryFor(m.id)}
              onMessageMenu={readOnly ? undefined : onMessageMenu}
            />
          ) : m.kind === "screen" && roomBase && m.roomFiles ? (
            <ShownImage picture={roomPictures(roomBase, m.roomFiles)[0]} caption={m.text} messageId={m.id} />
          ) : m.kind === "screen" && m.image ? (
            <ShownImage name={m.image} caption={m.text} />
          ) : m.kind === "screen" && (m.png || m.hasImage) ? (
            <div className="flex flex-col items-start gap-1">
              <img
                src={m.png ? `data:${m.mime ?? "image/png"};base64,${m.png}` : screenImageUrl(group.threadId, m.id)}
                alt={m.text || t("chrome.screenFrame")}
                style={CHAT_IMAGE}
                className="rounded-2xl border border-hairline/40"
              />
              {m.text && <p data-image-caption className="max-w-[min(42rem,78%)] px-1 text-[13px] text-ink-secondary">{m.text}</p>}
            </div>
          ) : m.kind === "text" && (m.text || m.roomFiles?.length) ? (
            <div
              data-orbit-message={mine ? "user" : user ? "peer" : "bot"}
              className={cn("group flex w-full flex-col outline-none", mine ? "animate-msg-in items-end" : "items-start")}
              tabIndex={-1}
              {...messageMenuProps(menuTarget, onMessageMenu)}
            >
              <RoomLineTranslation base={roomBase ?? ""} entryId={streaming ? undefined : translateId} text={translateText} withoutNames={withoutNames} author={m.author?.name ?? m.from?.name} canTranslate={canTranslate}>{(translation) => (
              <div
                data-orbit-message-body
                data-strip={hasReactions(m) ? "" : undefined}
                className={cn("relative w-fit max-w-[min(42rem,78%)]", !readOnly && "pb-8")}
              >
                {mine && !readOnly && (
                  <div
                    data-message-hover-actions
                    className="pointer-events-none absolute right-0 bottom-0 z-20 flex items-center gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
                  >
                    <CopyButton text={copyText} className="opacity-100" />
                    <button
                      type="button"
                      disabled={Boolean(m.placeholder)}
                      onClick={() => onReply(m)}
                      aria-label={t("chat.replyToMessage")}
                      title={t("chat.replyToMessage")}
                      className="rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
                    >
                      <MessageSquareReply size={14} />
                    </button>

                  </div>
                )}
                {!choicesOnly && (
                <div
                  data-orbit-message-content
                  className={cn(
                    "w-fit max-w-full rounded-2xl px-4 py-2.5 text-[15px] leading-relaxed break-words",
                    user ? cn("whitespace-pre-wrap text-ink", mine ? "bg-bubble-user" : "bg-card") : "bg-card text-ink",
                  )}
                >
                  {m.replyToId && <RoomReplyQuote group={group} replyToId={m.replyToId} transcript={transcript} fallbackName={members.length === 1 ? members[0].name : undefined} />}
                  {user ? (
                    <>
                      {attachedImages && attachedImages.images.length > 0 && (
                        <AttachedImageGallery sent={attachedImages} />
                      )}
                      {roomBase && m.roomFiles && <AttachedImageGallery pictures={roomPictures(roomBase, m.roomFiles)} className={cn(!mine && "justify-start")} />}
                      <div className={cn(folded && USER_FOLD_CLASS)}>
                        <LinkedText text={translateText} />
                        {translation && <RoomTranslationText translation={translation} markdown={false} />}
                      </div>
                      {attachedImages && (roomBase
                        ? <HostFileRows base={roomBase} files={attachedImages.files} message={m} threadId={group.threadId} className={cn(attachedImages.display && "mt-2")} />
                        : <FileAttachmentRows files={attachedImages.files} threadId={group.threadId} className={cn(attachedImages.display && "mt-2")} />)}
                      {roomBase && m.roomFiles && <RoomFileRows base={roomBase} files={m.roomFiles} threadId={group.threadId} className={cn(m.text && "mt-2")} />}
                      {(folded || unfolded.has(m.id)) && <FoldToggle expanded={!folded} onToggle={() => toggleFold(m.id)} />}
                    </>
                  ) : markdownText.trim() || (roomBase && m.roomFiles) ? (
                    <MessageBoundary fallbackText={markdownText}>
                      {roomBase && m.roomFiles && <AttachedImageGallery pictures={roomPictures(roomBase, m.roomFiles)} className="justify-start" />}
                      {markdownText.trim() && <ChatMarkdown savedPictures={m.pictures} text={markdownText} streaming={streaming} whole={m.streamWhole} baseDir={botFolder} threadId={group.threadId} localLinks={!fromTeammate(m.author)} roomLinks={fromTeammate(m.author) ? m.roomLinks : undefined} roomBase={roomBase ?? undefined} pictured={streaming ? tailPictures.has(m.from?.botId ?? "") : pictured.has(m.id)} row={m.id} reply />}
                      {translation && <RoomTranslationText translation={translation} markdown threadId={group.threadId} roomLinks={m.roomLinks} roomBase={roomBase ?? undefined} />}
                      {roomBase && m.roomFiles && <RoomFileRows base={roomBase} files={m.roomFiles} threadId={group.threadId} className={cn(m.text && "mt-2")} />}
                    </MessageBoundary>
                  ) : null}
                </div>
                )}
                {!mine && !streaming && !docked?.live && !readOnly && (
                  <div
                    data-message-hover-actions
                    // left, not right: the row is wider than a short bubble, and the wrapper is w-fit
                    className="pointer-events-none absolute bottom-0 left-0 z-20 flex items-center gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100"
                  >
                    <ReactionBar threadId={group.threadId} message={m} />
                    <CopyButton text={copyText} className="opacity-100" />
                    <PlayButton item={reading} />
                    <button
                      type="button"
                      onClick={() => onReply(m)}
                      aria-label={t("chat.replyToMessage")}
                      title={t("chat.replyToMessage")}
                      className="rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
                    >
                      <MessageSquareReply size={14} />
                    </button>
                    {translation && <RoomTranslateButton translation={translation} />}
                  </div>
                )}
                <ReactionChips
                  threadId={group.threadId}
                  message={m}
                  members={members}
                  names={people}
                  corner={mine ? "left" : "right"}
                  className="bottom-3.5"
                  readOnly={readOnly}
                />
              </div>
              )}</RoomLineTranslation>
              {!readOnly && group.hosted && m.roomEntryId === friendHelloId(group.hosted.roomId) && (
                <FriendChoices group={group} roomId={group.hosted.roomId} />
              )}
              {optionChoices && (
                <ChatOptionChips
                  options={optionChoices.options}
                  question={optionChoices.question}
                  answeredText={answeredChoice}
                  disabled={readOnly || (answeredChoice == null && worksInGroup(group, m.from?.botId))}
                  onPick={(option) => dispatch({ type: "sendGroup", groupId: group.id, text: option, pickOf: m.id })}
                />
              )}
              <div className="relative flex">
                <TimestampLabel at={m.at} hidden={streaming} />
                {docked && <DockedPresence {...docked} className="absolute inset-y-0 left-0" />}
              </div>
            </div>
          ) : null;
        if (!row) return null;
        const seats = m.council && !bare ? { live: group.councils?.find((asked) => asked.id === m.id), answers: council.answers.get(m.id) ?? NO_ROWS } : undefined;
        return (
          <div key={key} className="contents" data-mid={m.id} data-settled={settled} data-find-for={item.notices?.map((notice) => notice.message.id).join(" ") || undefined} {...logLine(skin === "logfile", m.at, [m])}>
            {!dated && joinLine(arrivals)}
            {newDay && <DaySeparator at={m.at} />}
            {dated && joinLine(arrivals)}
            {!user && m.from && cluster && (
              <ClusterLabel bot={memberOf(m.from.botId)} teamBot={teamBotOf(m.from.botId)} name={m.from.name} color={m.from.color} />
            )}
            {person && cluster && <PersonLabel author={person} />}
            {row}
            {m.verdict && <VerdictCard {...m.verdict} />}
            {user && !bare && <Fold open={Boolean(seats)} keep instant={Boolean(seats)}>
              {m.council && seats && (
                <CouncilCard
                  view={councilView(m.id, m.council, seats.answers, seats.live)}
                  questionId={m.id}
                  live={seats.live}
                  opened={seats.answers.find((answer) => answer.id === focusedId || answer.id === findCurrent)?.from?.botId}
                  renderAnswer={(id) => (
                    <Transcript
                      bare
                      group={group}
                      members={members}
                      messages={seats.answers.filter((answer) => answer.id === id)}
                      transcript={transcript}
                      streamingMessage={null}
                      dock={null}
                      onReply={onReply}
                      onMessageMenu={onMessageMenu}
                      workers={NO_RUNS}
                      readOnly={readOnly}
                    />
                  )}
                  modelName={({ engine, vote }) => vote?.model && catalogModelLabel(state.instances.find((instance) => instance.driverKind === engine), vote.model)}
                  onJump={(messageId) => dispatch({ type: "focusMessage", threadId: group.threadId, messageId })}
                />
              )}
            </Fold>}
          </div>
        );
      })}
      {joinLine(joinsAt.tail)}
    </>
  );
});

type RoomSetupFields = {
  setupPending?: boolean;
  setupRequired?: boolean;
  setupState?: "required" | "completed" | "skipped";
  setupCompletedAt?: number | string | null;
  setupSkippedAt?: number | string | null;
};

type RoomResponderMode = "lead" | "everyone" | "mentions";

function setupResponderMode(responder: GroupDefaultResponder): RoomResponderMode {
  return responder.kind === "member" ? "lead" : responder.kind;
}

function roomNeedsSetup(group: Group): boolean {
  if (group.dm || group.messages.length > 0) return false;
  // SAFETY: setup fields are additive server metadata; the existing Group shape remains valid when absent.
  const marker = group as Group & RoomSetupFields;
  const hasSetupMarker =
    Object.prototype.hasOwnProperty.call(marker, "setupCompletedAt") ||
    Object.prototype.hasOwnProperty.call(marker, "setupSkippedAt");
  // Legacy empty rooms omit both keys and remain immediately usable.
  if (!hasSetupMarker) return false;
  if (
    marker.setupPending === false ||
    marker.setupRequired === false ||
    marker.setupState === "completed" ||
    marker.setupState === "skipped" ||
    marker.setupCompletedAt != null ||
    marker.setupSkippedAt != null
  ) {
    return false;
  }
  return true;
}

function RoomSetup({ group, members }: { group: Group; members: Bot[] }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const folderField = useSavedField(`group:${group.id}:folder`);
  const folder = folderField.draft ?? group.cwd ?? "";
  const [behavior, setBehavior] = useState<RoomResponderMode>(setupResponderMode(group.defaultResponder));
  const [leadId, setLeadId] = useState(
    group.defaultResponder.kind === "member" ? group.defaultResponder.botId : members[0]?.id ?? "",
  );
  const [instructions, setInstructions] = useState(() => heldBulletin(group.id, group.bulletin) ?? group.bulletin);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [leadPickerOpen, setLeadPickerOpen] = useState(false);
  const leadPickerRef = useRef<HTMLDivElement>(null);
  const selectedLead = members.find((member) => member.id === leadId) ?? members[0];
  useBackLayer(leadPickerOpen, () => setLeadPickerOpen(false));

  useEffect(() => {
    if (!leadPickerOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!leadPickerRef.current?.contains(event.target as Node)) setLeadPickerOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLeadPickerOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [leadPickerOpen]);

  const responder = (): GroupDefaultResponder => {
    if (behavior === "everyone") return { kind: "everyone" };
    if (behavior === "mentions") return { kind: "mentions" };
    return members.some((member) => member.id === leadId)
      ? { kind: "member", botId: leadId }
      : group.defaultResponder;
  };

  const finish = async (action: "complete" | "skip") => {
    const done = folderField.begin();
    if (!done) return;
    const saved = folderField.receipt();
    setLeadPickerOpen(false);
    setSaving(true);
    setError(null);
    try {
      const payload =
        action === "skip"
          ? { action }
          : {
              action,
              cwd: folder.trim() || null,
              defaultResponder: responder(),
              bulletin: instructions,
            };
      const result = await api(`/api/groups/${group.id}/setup`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      const now = Date.now();
      if (action === "complete") {
        saved();
        bulletinSaved(group.id, instructions);
      }
      const nextGroup = {
        ...(result.group ?? group),
        id: group.id,
        setupPending: false,
        ...(action === "skip" ? { setupSkippedAt: now } : { setupCompletedAt: now }),
      };
      dispatch({ type: "groupPatched", group: nextGroup });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      done();
      setSaving(false);
    }
  };

  const pickFolder = async () => {
    const picking = folderField.capture();
    const chosen = await window.ogb?.pickFolder?.(folder || group.cwd);
    if (chosen) picking.settle(() => folderField.change(chosen));
  };

  return (
    <section
      data-testid="room-setup"
      aria-labelledby="room-setup-title"
      className="relative z-20 w-full overflow-visible rounded-3xl border border-hairline/50 bg-card shadow-xl shadow-black/10"
    >
      <div className="rounded-t-3xl border-b border-hairline/40 bg-panel/70 px-5 py-5 sm:px-7">
        <div className="flex items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent text-[13px] font-bold text-accent-ink">1</span>
          <div>
            <h1 id="room-setup-title" className="text-[15px] font-semibold text-ink">{t("room.setupTitle", { name: group.name })}</h1>
            <p className="mt-1 max-w-[560px] text-[13px] leading-relaxed text-ink-secondary">
              {t("room.setupBody")}
            </p>
          </div>
        </div>
      </div>
      <form
        className="space-y-5 px-5 py-5 sm:px-7 sm:py-6"
        onSubmit={(event) => {
          event.preventDefault();
          void finish("complete");
        }}
      >
        <label className="block">
          <span className="text-[13px] font-semibold text-ink">{t("room.workingFolder")}</span>
          <span className="mt-1 block text-[12px] text-ink-secondary">{t("room.workingFolderHelp")}</span>
          <div className="mt-2 flex gap-2">
            <input
              value={folder}
              onChange={(event) => folderField.change(event.target.value)}
              placeholder={t("room.chooseSharedFolder")}
              className="min-w-0 flex-1 rounded-xl border border-hairline/50 bg-inset px-3 py-2.5 font-mono text-[12.5px] text-ink placeholder:font-sans placeholder:text-ink-secondary focus:border-accent focus:outline-none"
            />
            {window.ogb?.pickFolder && (
              <button
                type="button"
                onClick={() => void pickFolder()}
                disabled={saving}
                className="flex shrink-0 items-center gap-1.5 rounded-xl border border-hairline/50 bg-raised px-3 py-2 text-[13px] font-medium text-ink hover:bg-raised-hover disabled:opacity-50"
              >
                <FolderOpen size={14} /> {t("room.choose")}
              </button>
            )}
          </div>
        </label>

        <fieldset className="block">
          <legend className="text-[13px] font-semibold text-ink">{t("room.defaultResponder")}</legend>
          <p className="mt-1 text-[12px] text-ink-secondary">{t("room.defaultResponderHelp")}</p>
          <div role="radiogroup" aria-label={t("room.defaultResponder")} className="mt-2 grid gap-2 sm:grid-cols-3">
            <div ref={leadPickerRef} className="relative min-w-0">
              <button
                type="button"
                role="radio"
                aria-checked={behavior === "lead"}
                aria-haspopup="listbox"
                aria-expanded={behavior === "lead" && leadPickerOpen}
                onClick={() => {
                  setBehavior("lead");
                  setLeadPickerOpen((open) => !open);
                }}
                disabled={saving}
                className={cn(
                  "flex min-h-[72px] w-full flex-col items-start justify-between rounded-2xl border px-3 py-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50",
                  behavior === "lead"
                    ? "border-accent bg-accent/10 text-ink ring-1 ring-accent/30"
                    : "border-hairline/50 bg-panel text-ink-secondary hover:border-hairline hover:bg-raised",
                )}
              >
                <span className="flex w-full items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-[13px] font-semibold">
                    <span
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded-full border",
                        behavior === "lead" ? "border-accent bg-accent" : "border-ink-secondary/60",
                      )}
                    >
                      {behavior === "lead" && <span className="size-1.5 rounded-full bg-white" />}
                    </span>
                    {t("room.specificLead")}
                  </span>
                  <ChevronDown
                    size={14}
                    aria-hidden="true"
                    className={cn("shrink-0 text-ink-secondary transition-transform", leadPickerOpen && "rotate-180")}
                  />
                </span>
                <span className="ml-6 mt-2 truncate text-[11.5px] text-ink-secondary">
                  {selectedLead?.name ?? t("room.chooseTeammate")}
                </span>
              </button>
              {behavior === "lead" && leadPickerOpen && (
                <div
                  role="listbox"
                  aria-label={t("room.chooseLead")}
                  className="absolute left-0 top-full z-30 mt-2 w-72 max-w-[calc(100vw-3rem)] overflow-hidden rounded-2xl border border-hairline/60 bg-panel shadow-2xl shadow-black/20"
                >
                  <div className="border-b border-hairline/40 px-3 py-2.5">
                    <div className="text-[12.5px] font-semibold text-ink">{t("room.chooseLead")}</div>
                    <div className="mt-0.5 text-[11.5px] text-ink-secondary">{t("room.chooseLeadHelp")}</div>
                  </div>
                  <div className="max-h-48 overflow-y-auto p-1.5">
                    {members.map((member) => {
                      const selected = member.id === leadId;
                      return (
                        <button
                          key={member.id}
                          data-list-press={member.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onClick={() => {
                            setLeadId(member.id);
                            setLeadPickerOpen(false);
                          }}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition",
                            selected ? "bg-accent/10" : "hover:bg-raised",
                          )}
                        >
                          <BotAvatar
                            bot={member}
                            state={normalizeState(member.mascotExpression) ?? "happy"}
                            size={24}
                            animated={false}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium text-ink">{member.name}</span>
                            <span className="block truncate text-[11px] text-ink-secondary">{member.title}</span>
                          </span>
                          {selected && <Check size={15} className="shrink-0 text-accent" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              role="radio"
              aria-checked={behavior === "everyone"}
              onClick={() => {
                setBehavior("everyone");
                setLeadPickerOpen(false);
              }}
              disabled={saving}
              className={cn(
                "flex min-h-[72px] w-full flex-col items-start justify-between rounded-2xl border px-3 py-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50",
                behavior === "everyone"
                  ? "border-accent bg-accent/10 text-ink ring-1 ring-accent/30"
                  : "border-hairline/50 bg-panel text-ink-secondary hover:border-hairline hover:bg-raised",
              )}
            >
              <span className="flex items-center gap-2 text-[13px] font-semibold">
                <span
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-full border",
                    behavior === "everyone" ? "border-accent bg-accent" : "border-ink-secondary/60",
                  )}
                >
                  {behavior === "everyone" && <span className="size-1.5 rounded-full bg-white" />}
                </span>
                {t("room.everyoneResponds")}
              </span>
              <span className="ml-6 mt-2 text-[11.5px] text-ink-secondary">{t("room.allMembers")}</span>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={behavior === "mentions"}
              onClick={() => {
                setBehavior("mentions");
                setLeadPickerOpen(false);
              }}
              disabled={saving}
              className={cn(
                "flex min-h-[72px] w-full flex-col items-start justify-between rounded-2xl border px-3 py-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50",
                behavior === "mentions"
                  ? "border-accent bg-accent/10 text-ink ring-1 ring-accent/30"
                  : "border-hairline/50 bg-panel text-ink-secondary hover:border-hairline hover:bg-raised",
              )}
            >
              <span className="flex items-center gap-2 text-[13px] font-semibold">
                <span
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-full border",
                    behavior === "mentions" ? "border-accent bg-accent" : "border-ink-secondary/60",
                  )}
                >
                  {behavior === "mentions" && <span className="size-1.5 rounded-full bg-white" />}
                </span>
                {t("room.onlyWhenMentioned")}
              </span>
              <span className="ml-6 mt-2 text-[11.5px] text-ink-secondary">{t("room.onlyMentionedMembers")}</span>
            </button>
          </div>
        </fieldset>

        <label className="block">
          <span className="text-[13px] font-semibold text-ink">{t("room.instructions")}</span>
          <span className="mt-1 block text-[12px] text-ink-secondary">{t("room.instructionsHelp")}</span>
          <textarea
            value={instructions}
            onChange={(event) => {
              setInstructions(event.target.value);
              holdBulletin(group.id, event.target.value);
            }}
            rows={5}
            placeholder={t("room.instructionsPlaceholder")}
            className="mt-2 w-full resize-y rounded-xl border border-hairline/50 bg-inset px-3 py-2.5 text-[13px] leading-relaxed text-ink placeholder:text-ink-secondary focus:border-accent focus:outline-none"
          />
        </label>

        {error && <div role="alert" className="flex items-start gap-2 rounded-xl border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] text-ink"><AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" /><span className="min-w-0 break-words">{error}</span></div>}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
          <button
            type="button"
            onClick={() => void finish("skip")}
            disabled={saving}
            className="rounded-xl px-3 py-2 text-left text-[13px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50"
          >
            {t("room.skipForNow")}
          </button>
          <button
            type="submit"
            disabled={saving}
            className="flex items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-[13px] font-semibold text-accent-ink hover:brightness-110 disabled:opacity-50"
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            {t("room.saveContinue")}
          </button>
        </div>
      </form>
    </section>
  );
}
export const GroupView = memo(function GroupView({ group: live, hidden = false, onOpenTerminalPane }: { group: Group; hidden?: boolean; onOpenTerminalPane?: (botId: string, sessionId: string) => void }) {
  const preview = useChatPreview();
  const peekSettled = useChatPeekSettled();
  const phone = useIsPhone();
  const compactWindow = preview || phone;
  const heldArchive = useGroupArchive(live.id);
  const archive = preview ? null : heldArchive;
  const stored = archive?.messages ?? live.messages;
  const group = useMemo(() => ({ ...live, ...(archive && { threadId: archive.threadId, earlierRequests: undefined, workerPermissions: undefined, hasMore: archive.hasMore, pageHead: archive.pageHead }), messages: withoutNotices(stored) }), [archive, live, stored]);
  const { t, locale } = useI18n();
  const { state, dispatch, turnOrigin } = useStore();
  const sidebarOnRight = useSidebarSide() === "right";
  const scrollRef = useRef<HTMLDivElement>(null);
  const [emptyIntro, setEmptyIntro] = useState<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const focusComposer = useCallback(() => {
    focusComposerOnActivation({ composer: composerInputRef.current });
  }, []);
  const [follow, setFollow] = useState(true);
  const followRef = useRef(true);
  const previousScrollTop = useRef(0);
  const touchAxis = useRef<SwipeAxis>(null);
  const touchX = useRef(0);
  const touchY = useRef(0);
  // A finger pulling toward older rows; follow breaks only once the list scrolls up from its highest point, so a sideways swipe or a growing reply keeps it.
  const reaching = useRef(false);
  const touchTop = useRef(0);
  const find = useSearchFindSeed(group.threadId, !preview);
  const findOpen = find.findOpen;
  const { replyTo, selectReply: pickReply, clearReply, consumeReply, restoreReply } = useReplyDraft(
    group.threadId,
    `group:${group.id}:${group.threadId}`,
    group.messages,
  );
  const selectReply = useReplyFocus(pickReply, scrollRef);
  useReplyTargetInView(scrollRef, replyTo?.id);
  // Profile patches sync the pin to other devices.
  const togglePin = (message: Message) => {
    if (group.hosted) return void setHostNotice(group.id, group.notice?.entryId === message.roomEntryId ? null : message.roomEntryId!).catch(() => {});
    dispatch({
      type: "patchGroup",
      groupId: group.id,
      patch: { pinnedMessageId: group.pinnedMessageId === message.id ? "" : message.id },
    });
  };
  const [menu, setMenu] = useState<MessageMenuRequest | null>(null);
  const [heldSlot, setHeldSlot] = useState<HTMLDivElement | null>(null);
  const { value: shownMenu, closing: menuClosing } = usePresence(menu);
  // Same instance can show another thread without a click outside the menu.
  const [menuThread, setMenuThread] = useState(group.threadId);
  if (menuThread !== group.threadId) {
    setMenuThread(group.threadId);
    setMenu(null);
  }
  useEffect(() => preview ? undefined : endSelectMode, [group.threadId, preview]);
  useEffect(() => {
    const onFind = (event: KeyboardEvent) => {
      if (preview || (phone && hidden)) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && shortcutLetter(event, "find")) {
        if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
        event.preventDefault();
        find.openFind();
      }
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, [find.openFind, hidden, phone, preview]);

  const members = useMemo(
    () => group.memberIds.map((id) => state.bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b)),
    [group.memberIds, state.bots],
  );
  const mainId = mainSpeakerId(group);
  const speaker = members.find((b) => b.id === mainId);
  const recoveryPacket = roomRecoveryPacket(group);
  const recoveryBot = recoveryPacket
    ? members.find((b) => b.id === recoveryPacket.botId) ?? members[0]
    : undefined;
  const setupPending = roomNeedsSetup(group);

  // Mascot stays while a member works. Live reply text is a transcript row
  // the settled reply takes over, with the mascot docked under it.
  const lastGroupMessage = group.messages.at(-1);
  const turnRows = useMemo(() => (mainId ? mainRows(group.messages) : group.messages), [mainId, group.messages]);
  const lastTurnRow = turnRows.at(-1);
  const toolInFlight = lastTurnRow?.kind === "activity" && lastTurnRow.tool?.ok === undefined;
  const skin = useSkin();
  const scene = sceneOf(skin);
  const sceneSend = useRef<(() => void) | null>(null);
  const showToolCalls = showToolCallsEnabled(state.config);
  // Count rows the way MessagesList draws them, or a long run of tool steps counts as one.
  const flatTools = isTerminalToolSkin(skin);
  const showActivities = showToolCalls || flatTools;
  const speakerEngine = state.instances.find((instance) => instance.instanceId === speaker?.modelSelection?.instanceId);
  const turn = useThreadTurn(group.threadId, lastGroupMessage?.id);
  const { label: activityLabel, noReply, responding } = useRoomTurnStage(group.threadId, turnRows, turn, showActivities, speakerEngine?.driverKind, speaker?.activity === "no-signal");
  const accepted = state.acceptedSends[group.threadId];
  const pending = accepted?.find((send) => send.kind === "thinking");
  // a card's seats show their own waiting
  const inCard = !speaker && Boolean(group.messages.findLast((message) => message.role === "user")?.council);
  const starting = !group.dm && !speaker && !inCard && Boolean(pending);
  const mainWaiting = starting || (!inCard && !turn.ended && turnPresenceWaiting({
    busy: Boolean(speaker),
    turnActive: turn.signal !== undefined,
    activity: speaker?.activity,
    lastMessage: lastTurnRow,
    speakerBotId: speaker?.id,
    accepted,
  }));
  const replyingRows = useMemo(() => (group.replying ?? []).filter((work) => group.councils?.find((asked) => asked.id === work.lineId)?.seats[work.id] !== "asked"), [group.replying, group.councils]);
  const waiting = mainWaiting || replyingRows.length > 0;
  const streamingMessage = useMemo<Message | null>(() => (waiting || turn.ended) && turn.replying ? {
    id: `stream:${group.threadId}:${lastGroupMessage?.id ?? ""}`,
    parentId: lastGroupMessage?.id,
    role: "bot",
    kind: "text",
    text: "",
    at: lastGroupMessage?.at ?? 0,
    placeholder: true,
    from: speaker ? { botId: speaker.id, name: speaker.name, color: speaker.color } : undefined,
  } : null, [waiting, turn.ended, turn.replying, group.threadId, lastGroupMessage?.id, lastGroupMessage?.at, speaker]);

  // Windowed transcript, mirroring ChatView: only a tail of the room mounts;
  // the anchored boundary re-tails on a render-phase reset when the room (or
  // its thread) changes. Working dots below stay on the FULL list's tail.
  const transcriptKey = `${group.id}:${group.threadId}`;
  // an old jump shows its own window; the live pages below keep taking arrivals
  // a sent line shows at once, as in a 1:1 chat, while the server still holds it
  // a hosted room draws in room-log order, the order every member sees
  const hosted = Boolean(group.hosted);
  const ordered = useMemo(() => {
    // a line that waits for the link draws below the turn, with the held ones
    const sends = accepted?.filter((entry) => !entry.waiting);
    return hosted ? { messages: withAcceptedMessages(group.messages, sends), streamBefore: undefined } : roomSendOrder(group.messages, sends, turn.replyTurnId);
  }, [hosted, group.messages, accepted, turn.replyTurnId]);
  const messages = ordered.messages;
  const startFlow = useStartFlow(group.threadId);
  const presenceSpeaker = speaker ?? groupPresenceResponder(pending, group, members);
  const jump = useJumpWindow(dispatch, transcriptKey, group.threadId, stored, null, state.olderPatches[group.threadId], state.snapshots + state.pagesAhead, state.focusMessage);
  const older = state.olderPatches[group.threadId];
  const shown = useMemo(() => (jump.messages && !hosted ? roomSendOrder(roomRows({ messages: jump.messages, hasMore: true }, older).messages).messages : (jump.messages ?? messages)), [hosted, jump.messages, messages, older]);
  // A choice sent from a search result lands in the live tail, outside the displayed page.
  const questionTranscript = useMemo(() => {
    if (!jump.messages) return shown;
    const linked = messages.filter(message => message.answersCard);
    return linked.length ? [...shown, ...linked] : shown;
  }, [jump.messages, shown, messages]);
  const panes = state.terminalThreads?.[group.threadId];
  const panesKnown = Boolean(state.terminalThreads && !state.terminalThreadsPartial);
  const runs = useMemo(() => paneWorkerRuns(group.messages, group), [group.messages, group.pageHead, group.workerPermissions]);
  const listedIds = useMemo(() => panesKnown ? new Set(panes?.map(pane => pane.sessionId)) : null, [panesKnown, panes]);
  const rowRuns = useMemo(() => jump.messages ? workerRuns(group.messages, [...(group.workerPermissions ?? []), ...jump.messages]) : group.pageHead ? heldWorkerRuns(group.messages, group.workerPermissions) : runs, [group.messages, jump.messages, group.pageHead, group.workerPermissions, runs]);
  const livePanes = useMemo(() => listedIds && openPanes(listedIds, rowRuns === runs ? runs : [...runs, ...rowRuns]), [listedIds, runs, rowRuns]);
  const paneLabels = useMemo(() => rosterLabels(panes), [panes]);
  const openPane = useCallback((sessionId: string) => {
    const botId = panes?.find(pane => pane.sessionId === sessionId)?.botId;
    if (botId) onOpenTerminalPane?.(botId, sessionId);
  }, [panes, onOpenTerminalPane]);
  const workers = useMemo(() => shownWorkers(heldWorkerRuns(group.messages, group.workerPermissions), livePanes), [group.messages, group.workerPermissions, livePanes]);
  const headerWorkers = useMemo(() => group.pageHead ? shownWorkers(runs, livePanes) : workers, [group.pageHead, runs, livePanes, workers]);
  const picture = roomPictureUrl(groupPictureBase(group), group.picture);
  const face = useMemo(() => picture ? { picture } : undefined, [picture]);
  const rowWorkers = useMemo(() => jump.messages ? shownWorkers(rowRuns, livePanes) : workers, [jump.messages, rowRuns, workers, livePanes]);
  const createWindow = useCallback((list: Message[], runs: typeof workers) => createEarlierWindow(list, {
    terminal: flatTools, workers: runs, renders: (message) => messageVisible(message, showToolCalls, showActivities),
  }), [flatTools, showToolCalls, showActivities]);
  const liveWindow = useMemo(() => createWindow(messages, workers), [createWindow, messages, workers]);
  const earlier = useMemo(() => shown === messages ? liveWindow : createWindow(shown, rowWorkers), [shown, messages, liveWindow, createWindow, rowWorkers]);
  const renders = liveWindow.renders;
  const [transcriptWindow, setTranscriptWindow] = useState<{
    key: string;
    start: number;
    end: number | null;
    expanded?: boolean;
    size?: number;
  }>(() => ({
    key: transcriptKey,
    start: tailWindowStart(messages.length, compactWindow ? CHAT_PEEK_WINDOW_SIZE : TRANSCRIPT_TAIL_SIZE, renders),
    end: null,
    size: compactWindow ? CHAT_PEEK_WINDOW_SIZE : undefined,
  }));
  const windowSize = transcriptWindow.size ?? TRANSCRIPT_WINDOW_SIZE;
  /** Rows a phone's followed tail slides to: more than fills its screen, so none in view leaves. */
  const followSize = Math.max(windowSize, TRANSCRIPT_TAIL_SIZE / 2);
  const tailSize = transcriptWindow.size ?? TRANSCRIPT_TAIL_SIZE;
  if (transcriptWindow.key !== transcriptKey) {
    setTranscriptWindow({ key: transcriptKey, start: tailWindowStart(messages.length, compactWindow ? CHAT_PEEK_WINDOW_SIZE : TRANSCRIPT_TAIL_SIZE, renders), end: null, size: compactWindow ? CHAT_PEEK_WINDOW_SIZE : undefined });
  }
  if (!compactWindow && windowSize < TRANSCRIPT_WINDOW_SIZE) setTranscriptWindow((w) => ({ ...w, size: TRANSCRIPT_WINDOW_SIZE }));
  const [windowTerminal, setWindowTerminal] = useState(flatTools);
  if (windowTerminal !== flatTools) {
    setWindowTerminal(flatTools);
    setTranscriptWindow({
      key: transcriptKey,
      start: tailWindowStart(shown.length, compactWindow ? CHAT_PEEK_WINDOW_SIZE : TRANSCRIPT_TAIL_SIZE, earlier.renders),
      end: null,
      size: compactWindow ? CHAT_PEEK_WINDOW_SIZE : undefined,
    });
  }
  // The window is index-based, so an older page landing on top shifts it.
  const loadOlder = useOlderMessages(dispatch, group.threadId, stored[0]?.id, group.hasMore);
  const revealOlder = useRef(false);
  const head = shown[0]?.id;
  // a line from another PC can land above the window's last row, which stays mounted
  const windowEnd = useRef<{ window?: typeof transcriptWindow; id?: string }>({});
  const end = transcriptWindow.end !== null && windowEnd.current.window === transcriptWindow ? shown.findIndex((message) => message.id === windowEnd.current.id) + 1 : 0;
  if (end > (transcriptWindow.end ?? 0)) setTranscriptWindow((w) => ({ ...w, end }));
  // the newest rows answer the press, as in ChatView
  const [wholeTail, setWholeTail] = useState("");
  const focusing = state.focusMessage?.threadId === group.threadId;
  const firstRows = useDeferredValue(transcriptKey, "") !== transcriptKey && wholeTail !== transcriptKey && !compactWindow && !focusing
    && !jump.messages && transcriptWindow.end === null && !transcriptWindow.expanded;
  const {
    visible: windowedMessages,
    hiddenCount,
    laterCount,
    startIndex,
    endIndex,
  } = useMemo(
    () => resolveTranscriptWindow(shown, Math.max(firstRows ? tailWindowStart(shown.length, TRANSCRIPT_FIRST_SIZE, renders) : 0, follow && !phone && !jump.messages
      ? followedWindow(transcriptWindow, shown.length, followSize, renders).start
      : transcriptWindow.start), windowSize, transcriptWindow.end),
    [shown, firstRows, follow, phone, jump.messages, renders, transcriptWindow, windowSize, followSize],
  );
  useTranscriptHead({
    key: transcriptKey, shown, window: transcriptWindow, setWindow: setTranscriptWindow, startIndex, earlier,
    jump, follow, hasMore: !preview && Boolean(group.hasMore), scrollRef, previousScrollTop, revealOlder,
  });
  useLayoutEffect(() => { windowEnd.current = { window: transcriptWindow, id: windowedMessages.at(-1)?.id }; });
  // SAFETY: hostAskEnds returns the rows it was given, only with an end line's text reworded.
  const windowRows = useMemo(() => (hosted ? hostAskEnds(windowedMessages, group, t, locale) as Message[] : windowedMessages), [hosted, windowedMessages, group, t, locale]);

  const setBottomFollow = useCallback((next: boolean) => {
    followRef.current = next;
    setFollow(next);
  }, []);

  useEffect(() => setBottomFollow(true), [transcriptKey, setBottomFollow]);
  // older rows mounting above a box mid-scroll would leave it short of view
  const [revealing, setRevealing] = useState(false);
  useEffect(() => onStopFollow(scrollRef.current, () => { setBottomFollow(false); setRevealing(true); }, () => setRevealing(false)), [setBottomFollow]);

  // Docks like a 1:1 chat: under the reply while its text is streaming.
  const liveTail = laterCount === 0 && !jump.messages;
  const listedStreaming = liveTail ? streamingMessage : null;
  let tail: Message | null = listedStreaming;
  for (let i = windowedMessages.length - 1; liveTail && !tail && i >= 0; i--) {
    if (!(speaker && windowedMessages[i].roomReplyId) && messageVisible(windowedMessages[i], showToolCalls, showActivities)) tail = windowedMessages[i];
  }
  const tailSlot = tail?.role === "bot" && tail.kind === "text" && !isVoiceLine(tail) ? replySlot(group.threadId, tail, shown) : null;
  const since = workStart({ since: group.mainTurn?.at }) ?? turnOrigin(group.threadId);
  const room = group.room && "people" in group.room ? group.room : undefined;
  const teamWorking = (room?.working ?? []).flatMap((work, at, all) => {
    const bot = room?.teamBots?.find((candidate) => candidate.id === work.id) ?? members.find((candidate) => candidate.id === work.id);
    return bot && all.findIndex((each) => each.id === work.id) === at ? [{ id: work.id, bot, since: workStart(work) }] : [];
  });
  const sceneWorking = mainWaiting || Boolean(group.replying?.length) || teamWorking.length > 0;
  const replying = useMemo(() => replyingRows.map(({ id, since: at, slot }): Message => {
    const bot = members.find((candidate) => candidate.id === id);
    return { id: slot, role: "bot", kind: "text", text: "", at, placeholder: true, from: bot && { botId: bot.id, name: bot.name, color: bot.color } };
  }), [replyingRows, members]);
  const silent = useStreamSelect((stream) => replying.flatMap(({ id }) => liveReply(stream, id) ? [] : id).join());
  // side by side, every bot at work shows as a teammate sees it
  const several = Number(mainWaiting) + replyingRows.length + teamWorking.length > 1;
  const replyWorking = replyingRows.flatMap((work) => {
    const bot = (several || work.beside || silent.split(",").includes(work.slot)) && members.find((candidate) => candidate.id === work.id);
    return bot ? [{ id: work.id, bot, since: workStart(work) }] : [];
  });
  const docked = useReplyDock(listedStreaming && mainWaiting && !starting && !several ? tailSlot : null, tailSlot, waiting);
  const dockSlot = docked?.slot;
  const dockLive = docked?.live ?? false;
  const hostName = state.config?.profile?.name ?? "";
  const online = room ? room.online ?? NO_ONLINE : undefined;
  const { messages: history, pageHead, earlierRequests, hasMore } = group;
  const readWaitingIds = useMemo(() => {
    let ids: string[] | undefined;
    return () => {
      if (ids) return ids;
      const chat = { messages: history, pageHead, earlierRequests, hasMore, routines: state.routines };
      ids = [...new Set([...openQuestions(chat), ...visibleRequests(chat)].flatMap((message) => message.from?.botId ?? []))];
      return ids;
    };
  }, [history, pageHead, earlierRequests, hasMore, state.routines]);
  const waitingIds = useGroupTab(group.threadId) === "people" ? readWaitingIds() : undefined;
  const working = useMemo(() => [...(mainId ? [{ id: mainId, since }] : []), ...(group.replying ?? []).filter((work) => work.id !== mainId), ...(room?.working ?? [])], [group.replying, mainId, since, room?.working]);
  const queuedIds = group.waitingBotIds;
  const readMembers = useCallback(() => ({
    bots: [...members, ...(room?.teamBots ?? [])],
    people: room?.people ?? [],
    host: hostName,
    hostSeats: room?.hostSeats,
    removed: room?.removed,
    me: { id: "host", host: true },
    working, online, queued: queuedIds, needs: new Set(readWaitingIds()),
  }), [members, room, hostName, working, online, queuedIds, readWaitingIds]);
  const away = useMemo(() => roomAway({
    bots: [...members, ...(room?.teamBots ?? [])], people: room?.people ?? [], host: hostName, hostSeats: room?.hostSeats, me: { id: "host", host: true }, online, answers: group.defaultResponder, heard: history.at(-1)?.at,
  }, () => hostActivity(group.threadId, history, hostName).lines), [members, room?.teamBots, room?.people, room?.hostSeats, hostName, online, group.defaultResponder, group.threadId, history]);
  const offline = useOfflineJobs(group);
  const helpers = useHelperReceipts(group.helpers, group.threadId);
  const helperRows = useMemo(() => helpers?.length ? helperJobs({ helpers, bots: [...members, ...(room?.teamBots ?? [])], people: room?.people ?? [], host: hostName, me: { id: "host", host: true }, online }) : undefined, [helpers, members, room?.teamBots, room?.people, hostName, online]);
  const readJobs = useCallback((): GroupJobsInput => ({ ...localActivity(group, readMembers(), activityLabel), offline, helpers }), [group, readMembers, activityLabel, offline, helpers]);
  const jobs = useMemo(() => ({ read: readJobs, onJump: (messageId: string) => dispatch({ type: "focusMessage", threadId: group.threadId, messageId }) }), [readJobs, dispatch, group.threadId]);
  const groupName = group.name;
  const peopleLead = group.defaultResponder.kind === "member" ? group.defaultResponder.botId : undefined;
  const photoBase = group.hosted ? roomPhotoBase(group.hosted.roomId) : undefined;
  const myPhoto = state.config?.profile?.avatarUrl;
  const ownerAsks = useOwnerAsks({
    asks: roomOwnerAsks(group), lessons: roomLessons(group), group: groupName, shared: roomSharedBots(group), picture, bots: members, localBot: (botId) => botId,
    photo: (personId) => {
      const version = room?.people.find((person) => person.id === personId)?.photo;
      return photoBase && version ? `${photoBase}/${personId}?v=${version}` : undefined;
    },
    answer: (askId, answer) => answerOwnerAsk(hostRoomBase(group.hosted!.roomId), askId, answer),
  });
  const rosterIdentity = useMemo<PeopleRosterIdentity>(() => ({
    working, waitingIds, queuedIds, photos: { base: photoBase, mine: myPhoto },
    name: groupName, face, leadId: peopleLead, members, teamBots: room?.teamBots, people: room?.people, host: hostName, hostSeats: room?.hostSeats, removed: room?.removed, online, directory: state.bots, instances: state.instances, t,
  }), [working, waitingIds, queuedIds, photoBase, myPhoto, groupName, face, peopleLead, members, room?.teamBots, room?.people, hostName, room?.hostSeats, room?.removed, online, state.bots, state.instances, t]);
  const readRoster = useCallback(() => buildPeopleRoster({ ...rosterIdentity, room: readMembers() }), [rosterIdentity, readMembers]);
  const mentionRef = useRef<((peer: { id: string; name: string }) => void) | null>(null);
  const peopleTarget = useMemo(() => ({ kind: "host" as const, groupId: group.id }), [group.id]);
  const onMention = useCallback((peer: { id: string; name: string }) => { mentionRef.current?.(peer); }, []);
  const dockAuthor = tail?.from;
  const dockSpeaker = dockLive || group.dm ? presenceSpeaker : members.find((bot) => bot.id === dockAuthor?.botId) ?? dockAuthor;
  const dockDriver = roomTurnDriver(dockSpeaker, state.instances);
  const dock = useMemo<ReplyDock | null>(() => dockSlot ? {
    slot: dockSlot,
    live: dockLive,
    driverKind: dockDriver,
    label: activityLabel,
    since: noReply ? undefined : since,
    quiet: noReply?.quiet,
    wrap: Boolean(noReply),
    avatar: (
      <RoomBotAvatar
        bot={dockSpeaker ?? { name: group.name, color: DEFAULT_MAUS_COLOR }}
        state={toolInFlight ? "working" : "thinking"}
        size={16}
        forward={false}
        lookAround={1}
        trackPointer={false}
      />
    ),
  } : null, [dockSlot, dockLive, dockDriver, activityLabel, since, noReply, dockSpeaker, group.name, toolInFlight]);

  // the window holding a focus target commits before useFocusMessage scrolls
  const appliedFocus = useRef<number | null>(null);
  const [focusWindowNonce, setFocusWindowNonce] = useState<number | null>(null);
  const requestedFocus = useRef<number | null>(null);
  const { open: openJump, close: closeJump } = jump;
  useEffect(() => {
    const focus = state.focusMessage;
    if (preview || !focus || focus.consumed || focus.threadId !== group.threadId || appliedFocus.current === focus.nonce) return;
    // an answer inside a card is where its question is
    const placeOf = (rows: Message[]) => {
      const at = councilRows(rows).folded.get(focus.messageId) ?? focus.messageId;
      return rows.findIndex((message) => message.id === at);
    };
    const liveIndex = placeOf(messages);
    const list = liveIndex >= 0 ? messages : shown;
    const targetIndex = liveIndex >= 0 ? liveIndex : placeOf(shown);
    // older than every loaded page: fetch one window around it
    if (targetIndex < 0) {
      if (group.hasMore && requestedFocus.current !== focus.nonce) {
        requestedFocus.current = focus.nonce;
        openJump(focus.messageId, focus.nonce);
      }
      return;
    }
    appliedFocus.current = focus.nonce;
    if (liveIndex >= 0) closeJump();
    const listRenders = (list === shown ? earlier : createWindow(list, workers)).renders;
    // a jump page fetched for this target has no window yet; a jump closing for a live target leaves the plain tail
    const switching = list !== shown;
    const current = requestedFocus.current === focus.nonce
      ? null
      : switching
        ? { start: tailWindowStart(list.length, TRANSCRIPT_TAIL_SIZE, listRenders), end: null }
        : { start: startIndex, end: transcriptWindow.end === null ? null : endIndex };
    const next = focusWindow(current, list.length, targetIndex, TRANSCRIPT_WINDOW_SIZE, listRenders);
    setBottomFollow(false);
    if (switching || next !== current) setTranscriptWindow({ key: transcriptKey, ...next, expanded: next.end === null });
    setFocusWindowNonce(focus.nonce);
  }, [closeJump, endIndex, group.hasMore, messages, group.threadId, openJump, setBottomFollow, createWindow, earlier, workers, shown, startIndex, state.focusMessage, transcriptKey, transcriptWindow.end, preview]);
  const focusPaging =
    Boolean(group.hasMore) &&
    state.focusMessage?.threadId === group.threadId &&
    !shown.some((message) => message.id === state.focusMessage?.messageId);
  useFocusMessage(group.threadId, !preview && shown.length > 0 && !focusPaging && focusWindowNonce === state.focusMessage?.nonce);
  const newestId = messages.at(-1)?.id;
  const seenNewest = useRef(newestId);
  useEffect(() => {
    const landed = seenNewest.current !== newestId;
    seenNewest.current = newestId;
    // a finger back at the end still holds the chat: a phone lets older rows go only with the pin a new line brings
    if (phone && (!landed || underFinger(scrollRef.current))) return;
    if (!follow || jump.messages || followedWindow(transcriptWindow, messages.length, followSize, renders) === transcriptWindow) return;
    setTranscriptWindow((w) => followedWindow(w, messages.length, followSize, renders));
  }, [follow, phone, newestId, jump.messages, messages.length, renders, transcriptWindow, followSize]);
  // A plain tail holds at least the newest window of visible rows - see ChatView.
  const tailStart = useMemo(() => tailWindowStart(messages.length, tailSize, renders), [messages.length, renders, tailSize]);
  const [newestBelow, setNewestBelow] = useState(false);
  const latestShown = Boolean(jump.messages || laterCount > 0 || (!follow && newestBelow));
  const composerDock = useComposerDockPad(composerDockRef, latestShown);

  // deps track the FULL messages.length, so expanding the window (which only
  // changes windowedMessages) can never re-trigger this bottom scrollTo.
  // `follow` is intentionally omitted - see ChatView.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (transcriptWindow.size === undefined || !el || !followRef.current) return;
    previousScrollTop.current = scrollToFollowBottom(el);
  }, [group.id, group.threadId, windowSize, transcriptWindow.size, startIndex]);
  const followTail = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !followRef.current) return;
    previousScrollTop.current = scrollToFollowBottom(el);
  }, []);
  useEffect(followTail, [group.id, messages.length, group.busyBotId, composerDock.pad, followTail]);

  // Late layout, images and viewport changes fire no scroll event, so the pill and fill read geometry here too.
  const [underfilled, setUnderfilled] = useState(false);
  const measure = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setNewestBelow(newestBelowView(el, contentRef.current ? spaceAfterNewestRow(contentRef.current) : 0));
    setUnderfilled(transcriptUnderfilled(el));
  }, []);
  const blank = preview && messages.length === 0;
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      const el = scrollRef.current;
      if (el && followRef.current) scrollToFollowBottom(el);
      if (el) holdUnderStrip(el, !followRef.current);
      // rows settling above the reader move the scroll too; only the reader's own move can reach the end
      if (el) previousScrollTop.current = el.scrollTop;
      measure();
    });
    observer.observe(content);
    // a growing composer shrinks the viewport; re-pin before paint
    if (scrollRef.current) observer.observe(scrollRef.current);
    return () => observer.disconnect();
    // as in ChatView: a new observer for each task
  }, [measure, setupPending, transcriptKey, blank]);

  // A plain tail too short to scroll pages older rows in until it fills or the thread runs out.
  // A widening window still to commit is not short of rows.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!peekSettled || windowSize >= TRANSCRIPT_WINDOW_SIZE || !el?.clientHeight || !startIndex || !transcriptUnderfilled(el) || jump.messages || transcriptWindow.expanded || transcriptWindow.end !== null) return;
    const size = Math.min(TRANSCRIPT_WINDOW_SIZE, windowSize * 2);
    setTranscriptWindow((w) => ({ ...w, size, start: tailWindowStart(messages.length, size, renders) }));
  }, [peekSettled, windowSize, startIndex, messages.length, renders, jump.messages, transcriptWindow, underfilled]);
  const fillPaging =
    Boolean(group.hasMore) && !jump.messages && !jump.pending && transcriptWindow.end === null && !transcriptWindow.expanded && transcriptWindow.start <= tailStart && (windowSize >= TRANSCRIPT_WINDOW_SIZE || startIndex === 0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!preview && fillPaging && el && transcriptUnderfilled(el)) loadOlder();
  }, [fillPaging, loadOlder, underfilled, preview]);

  useLayoutEffect(() => {
    if (firstRows && scrollRef.current && transcriptUnderfilled(scrollRef.current)) setWholeTail(transcriptKey);
  }, [firstRows, transcriptKey]);

  const preExpandScroll = useRef<TranscriptScroll | null>(null);
  const expandEarlier = (onFail: () => void, beforeCommit: () => boolean, pages: number) => {
    // expanding means reading scrollback - never let a mid-expand stream
    // event pin the viewport back to the bottom
    setBottomFollow(false);
    if (startIndex === 0) {
      revealOlder.current = true;
      setTranscriptWindow((w) => ({ ...w, expanded: true }));
      (jump.messages ? jump.older : loadOlder)(() => {
        preExpandScroll.current = beforeCommit() ? null : captureTranscriptScroll(scrollRef.current);
      }, onFail, pages);
      return;
    }
    preExpandScroll.current = beforeCommit() ? null : captureTranscriptScroll(scrollRef.current);
    const start = earlier.start(startIndex, scrollRef.current);
    setTranscriptWindow((w) => ({ ...w, start, expanded: true }));
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (preExpandScroll.current === null || !el) return;
    restoreTranscriptScroll(el, preExpandScroll.current);
    preExpandScroll.current = null;
    // keep the resume-follow heuristic from reading the restore as a
    // downward user scroll
    previousScrollTop.current = el.scrollTop;
  }, [transcriptWindow.start, head]);
  // After commit and after the restore above: the height read is the committed
  // layout, and the widened window's commit runs the restore.
  useLayoutEffect(() => {
    if (jump.messages || transcriptWindow.end !== null || transcriptWindow.expanded || transcriptWindow.start <= tailStart) return;
    // rows land above a reader in scrollback: the expand restore keeps their row put
    if (!followRef.current) preExpandScroll.current ??= captureTranscriptScroll(scrollRef.current);
    setTranscriptWindow((w) => (w.end === null && !w.expanded ? { ...w, start: Math.min(w.start, tailStart) } : w));
  }, [jump.messages, tailStart, transcriptWindow]);

  const [showEarlier, cancelEarlier] = useEarlierPage({
    key: transcriptKey, shown, startIndex, hasMore: hiddenCount > 0 || Boolean(jump.messages ? jump.hasMore : group.hasMore),
    scrollRef, previousScrollTop, expand: expandEarlier,
    settle: () => {
      const end = earlier.end(startIndex, scrollRef.current);
      if (end !== null) setTranscriptWindow((w) => (w.end === null || end < w.end ? { ...w, end } : w));
    },
  });
  const olderRow = useOlderOnScroll(scrollRef, `${head}:${startIndex}`, !preview && !jump.pending && !revealing && !firstRows && (!phone || !follow), follow, showEarlier);

  const advanceLater = useForwardWindow({
    key: transcriptKey, window: transcriptWindow, shown, startIndex, endIndex, jump, scrollRef, previousScrollTop,
    setWindow: setTranscriptWindow, pauseFollow: () => setBottomFollow(false),
    renders: (rows) => createWindow(rows, rowWorkers).renders,
  });
  const showLater = () => advanceLater(true, true);

  const fingerSlack = phone ? FINGER_LEAVES_BOTTOM : BOTTOM_FOLLOW_THRESHOLD;
  const atEnd = (within = BOTTOM_FOLLOW_THRESHOLD) => {
    const el = scrollRef.current;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < within;
  };
  // every gesture back at the end resumes here, so a revealing box holds follow off until the reader scrolls the chat
  const resumeFollow = (back: boolean) => {
    if (back && !revealing && !jump.messages && laterCount === 0) setBottomFollow(true);
  };
  // the toggle has redrawn its row by the time its press gets here
  const followFold = (target: EventTarget) => {
    if (!(target instanceof Element) || !target.closest("[data-fold-toggle]")) return;
    if (atEnd()) resumeFollow(true);
    else setBottomFollow(false);
  };
  // a transcript too short to scroll has no scrollback to read, so an upward swipe there keeps follow
  const breakFollow = () => {
    const el = scrollRef.current;
    if (el && el.scrollHeight > el.clientHeight) setBottomFollow(false);
  };

  // Own send re-anchors even from scrollback; incoming content never yanks.
  const jumpToLatest = () => {
    jump.cancel();
    setBottomFollow(true);
    cancelEarlier();
    // a phone keeps what it has mounted, up to a fresh tail: nothing new to paint for the send, and an opened long message stays open
    const size = compactWindow ? Math.min(TRANSCRIPT_TAIL_SIZE, windowSize) : undefined;
    const start = Math.max(tailWindowStart(messages.length, TRANSCRIPT_TAIL_SIZE, renders), size ? Math.min(startIndex, tailWindowStart(messages.length, size, renders)) : 0);
    setTranscriptWindow({ key: transcriptKey, start, end: null, size });
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
    });
  };

  const arcadeBanner = !preview && !setupPending && isArcadeSkin(skin);
  const arcadeBackdrop = arcadeBanner && (Boolean(group.hasMore || streamingMessage) || shown.length > 0);

  return (
    <MediaViewerProvider threadId={group.threadId} messages={shown}>
    <main data-scene={scene} className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      {scene && <ChatScene scene={scene} skin={skin} working={sceneWorking} threadId={group.threadId} hidden={hidden} sendRef={sceneSend} />}
      {!preview && <GroupCallOverlay group={group} members={members} />}
      <div
        className={cn(
          // md:min-h-18 matches the 1:1 header's 48px avatar row, so switching never jumps
          "@container/chathead flex items-center justify-between px-5 py-3 md:min-h-18",
          // Room for the drawer button, which overlays this corner below md.
          sidebarOnRight ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT,
        )}
      >
        <div className="flex min-w-[4.5rem] flex-1 items-center gap-2">
          <RoomTitle name={group.name} threadId={group.threadId} picture={<RoomPicture key={group.id} src={picture} />} guests={group.visitors} />
        </div>
        <div data-no-swipe className="flex min-w-0 items-center gap-1.5 max-md:gap-1">
          {showChannelCallControl() && <GroupCallButton group={group} members={members} />}
          <ShowPaneButton threadId={group.threadId} workers={{ name: group.name, runs: headerWorkers, livePanes, waitForLive: Boolean(group.hasMore || group.pageHead), paneLabels, onOpenTerminalPane: onOpenTerminalPane && openPane, jobs: group.dm ? undefined : jobs, helpers: group.dm ? undefined : helperRows, face, readRoster: group.dm ? undefined : readRoster, rosterIdentity: group.dm ? undefined : rosterIdentity, peopleTarget: group.dm ? undefined : peopleTarget, onMention: group.dm || archive || setupPending ? undefined : onMention }} />
        </div>
      </div>

      {!preview && <PlayBar />}
      {findOpen && (
        <ChatFindBar
          key={find.findSeed?.nonce ?? "browse"}
          threadId={group.threadId}
          initialQuery={find.findSeed?.query ?? ""}
          initialMessageId={find.findSeed?.messageId ?? null}
          onClose={find.closeFind}
        />
      )}

      <AppErrorBanner />

      {/* Pinned message banner — resolves against the room's full transcript */}
      {group.hosted ? group.notice?.entryId && (
        <RoomNotice
          base={hostRoomBase(group.hosted.roomId)}
          line={hostLines(group.messages.filter((m) => m.roomEntryId === group.notice!.entryId))[0]}
          text={roomNoticeText(group)}
          onJump={(messageId) => dispatch({ type: "focusMessage", threadId: group.threadId, messageId })}
        />
      ) : (
        <div data-no-swipe className="contents">
          <PinnedBanner
            bot={{ name: t("chrome.aBot"), threadId: group.threadId, hasMore: group.hasMore }}
            pinnedId={group.pinnedMessageId}
            messages={group.messages}
            onJump={(messageId) => dispatch({ type: "focusMessage", threadId: group.threadId, messageId })}
            onUnpin={() => dispatch({ type: "patchGroup", groupId: group.id, patch: { pinnedMessageId: "" } })}
          />
        </div>
      )}

      <ReconnectingCue />

      <div data-arcade-banner={arcadeBanner || undefined} data-arcade-backdrop={arcadeBackdrop || undefined} className="relative flex min-h-0 flex-1 flex-col">
      {arcadeBanner && <PromptBanner key={transcriptKey} transcriptKey={`group:${transcriptKey}`} cell={phone ? 12 : 14} backdrop={arcadeBackdrop} intro={arcadeBackdrop ? null : emptyIntro} working={sceneWorking && !hidden} />}
      <div
        ref={scrollRef}
        data-orbit-transcript
        data-compact-transcript={!transcriptWindow.expanded && (compactWindow ? transcriptWindow.size !== undefined : windowedMessages.length <= TRANSCRIPT_TAIL_SIZE) || undefined}
        data-room-transcript
        className="isolate min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
        style={{ overflowAnchor: follow ? "none" : "auto" }}
        onKeyDown={(e) => { if (!preview && keyLeavesBottom(e)) breakFollow(); }}
        onWheel={(e) => {
          if (e.deltaY < 0) {
            if (wheelLeavesBottom(e.currentTarget, e.nativeEvent)) breakFollow();
          } else {
            advanceLater(e.deltaY > 0);
            resumeFollow(atEnd());
          }
        }}
        onTouchStart={(e) => {
          holdFollowForTouch(e.currentTarget, e.nativeEvent, (waited) => { if (waited) followTail(); });
          touchAxis.current = null;
          touchX.current = e.touches[0]?.clientX ?? 0;
          touchY.current = e.touches[0]?.clientY ?? 0;
          reaching.current = false;
          touchTop.current = scrollRef.current?.scrollTop ?? 0;
        }}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY ?? 0;
          const turn = y - touchY.current;
          touchAxis.current ??= lockAxis((e.touches[0]?.clientX ?? 0) - touchX.current, turn);
          if (touchAxis.current !== "y") return;
          if (turn > 4) reaching.current = true;
          else if (turn < -4) {
            reaching.current = false;
            advanceLater(true);
            resumeFollow(atEnd(fingerSlack));
          }
          // a slow finger's small steps add up before the mark moves along
          if (Math.abs(turn) > 4) touchY.current = y;
        }}
        onTouchEnd={() => (reaching.current = false)}
        onTouchCancel={() => (reaching.current = false)}
        onScroll={(e) => {
          isBottomFollowScroll(e.nativeEvent);
          const left = readerLeavesBottom(e);
          if (!preview && (keyLeavesBottom(e) || left)) breakFollow();
          const el = scrollRef.current;
          if (!el) return;
          const scrollTop = el.scrollTop;
          touchTop.current = Math.max(touchTop.current, scrollTop);
          const reachedTop = touchTop.current > 0 && scrollTop <= 0;
          if (reaching.current && (reachedTop || touchTop.current - scrollTop >= fingerSlack)) breakFollow();
          advanceLater(scrollTop > previousScrollTop.current);
          const resume = shouldResumeBottomFollow({
            following: followRef.current,
            previousScrollTop: previousScrollTop.current,
            scrollTop,
            distanceFromBottom: el.scrollHeight - scrollTop - el.clientHeight,
            within: fingerSlack,
          });
          previousScrollTop.current = scrollTop;
          resumeFollow(resume && !reaching.current);
          if (!followRef.current) rememberReadingPlace(el);
          measure();
        }}
        onClick={(e) => {
          followFold(e.target);
          if (findOpen) return;
          if (!shouldFocusComposerOnTranscriptClick(e.target, e, window.getSelection()?.isCollapsed ?? true, e.currentTarget)) return;
          focusComposer();
        }}
        onCopy={copyNumbered}
        onContextMenu={(e) => {
          // rows above open their own menu; this catches a selection in the gaps
          if (e.defaultPrevented || isTouchPrimary() || !(e.target instanceof Element)) return;
          if (contextClickKind(e.target, e.clientX, e.clientY) !== "selection") return;
          e.preventDefault();
          setMenu({ kind: "selection", x: e.clientX, y: e.clientY, opener: e.currentTarget, text: selectedText() });
        }}
      >
        {blank ? null : setupPending ? (
          <div
            className="flex min-h-full w-full items-center px-5 py-8"
            style={{ paddingBottom: TRANSCRIPT_GAP }}
          >
            <RoomSetup group={group} members={members} />
          </div>
        ) : (
        <div
          ref={contentRef}
          className={cn("flex w-full flex-col gap-3 px-5", CHAT_COLUMN_CLASS)}
          style={{ paddingBottom: TRANSCRIPT_GAP }}
          role="log"
          aria-live="polite"
          aria-label={t("chat.roomAria", { name: group.name })}
        >
          {messages.length === 0 && (
            <div ref={arcadeBanner && !arcadeBackdrop ? setEmptyIntro : undefined} className="flex flex-1 flex-col items-center justify-center gap-3 py-24 text-center">
              <div data-no-swipe className="flex -space-x-2">
                {members.slice(0, 3).map((b) => (
                  <BotAvatar
                    key={b.id}
                    bot={b}
                    state="happy"
                    size={44}
                    motion="none"
                    motionKey={0}
                    animated={false}
                  />
                ))}
              </div>
              <div className="text-[17px] font-semibold text-ink">{group.name}</div>
              <div className="max-w-[380px] text-[14px] text-ink-secondary">
                {groupResponseHint(group, members)}
              </div>
            </div>
          )}
          {(hiddenCount > 0 || (jump.messages ? jump.hasMore : group.hasMore)) && (!preview || messages.length > 0) && (
            <div ref={olderRow} className="flex justify-center pt-2">
              <button
                onClick={showEarlier}
                className={cn(CARD_BUTTON, "border border-hairline/40 bg-panel px-3 py-1 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink")}
              >
                {t("room.showOlder")}
              </button>
            </div>
          )}
          <Transcript
            key={transcriptKey}
            group={group}
            members={members}
            messages={windowRows}
            transcript={shown}
            questionTranscript={questionTranscript}
            streamingMessage={listedStreaming}
            streamBefore={ordered.streamBefore}
            replying={liveTail ? replying : undefined}
            drafts={liveTail ? group.replyDrafts : undefined}
            onLiveText={followTail}
            dock={dock}
            onReply={selectReply}
            onMessageMenu={setMenu}
            workers={rowWorkers}
            joins={archive ? undefined : roomJoins(group)}
            liveTail={liveTail}
            readOnly={Boolean(archive)}
          />
          {jump.forwardFailed && (
            <div className="flex justify-center">
              <button
                onClick={showLater}
                className={cn(CARD_BUTTON, "border border-hairline/40 bg-panel px-3 py-1 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink")}
              >
                {t("room.retryLater")}
              </button>
            </div>
          )}
          <div ref={setHeldSlot} className="contents" />
          {(speaker || (waiting && !replying.length)) && !jump.messages && (
            <TurnPresence
              driverKind={roomTurnDriver(presenceSpeaker, state.instances)}
              avatar={
                <RoomBotAvatar
                  bot={presenceSpeaker ?? { name: group.name, color: DEFAULT_MAUS_COLOR }}
                  state={toolInFlight && !several ? "working" : "thinking"}
                  size={36}
                  forward={false}
                  lookAround={1}
                  trackPointer={false}
                />
              }
              visible={mainWaiting && !dockLive}
              docked={dockLive}
              label={presenceSpeaker && several ? t("teamRoom.botWorking", { name: presenceSpeaker.name }) : activityLabel}
              instant={responding}
              quiet={!several && noReply?.quiet}
              wrap={!several && Boolean(noReply)}
              since={noReply && !several ? undefined : since}
            />
          )}
          {!jump.messages && [...replyWorking, ...teamWorking].map(({ id, since: started, bot }) => (
            <TurnPresence
              key={id}
              driverKind={roomTurnDriver(bot, state.instances)}
              avatar={<RoomBotAvatar bot={bot} state="thinking" size={36} forward={false} lookAround={1} trackPointer={false} />}
              visible
              label={t("teamRoom.botWorking", { name: bot.name })}
              since={started}
            />
          ))}
        </div>
        )}
      </div>

      {shownMenu?.kind === "message" ? (
        <MessageMenu key={`${shownMenu.x},${shownMenu.y}`} x={shownMenu.x} y={shownMenu.y} opener={shownMenu.opener} target={shownMenu.target} closing={menuClosing} onReply={selectReply} onPin={togglePin} onReact={(emoji) => dispatch({ type: "toggleReaction", threadId: shownMenu.target.threadId, messageId: shownMenu.target.message.id, emoji, message: shownMenu.target.message })} onClose={() => setMenu(null)} />
      ) : shownMenu ? (
        <SelectionMenu key={`${shownMenu.x},${shownMenu.y}`} x={shownMenu.x} y={shownMenu.y} opener={shownMenu.opener} text={shownMenu.text} closing={menuClosing} onClose={() => setMenu(null)} />
      ) : null}

      {latestShown && (
        <JumpToLatest bottom={composerDock.height} onJump={jumpToLatest} />
      )}

      <div ref={composerDockRef} className={cn("relative z-[2] w-full shrink-0", CHAT_COLUMN_CLASS)}>
      <ChatPeekPart part="composer">
      {archive ? (
        <GroupArchiveBar />
      ) : (
        <>
          {recoveryPacket && recoveryBot && (
            <TaskRecoveryCard
              key={`${recoveryBot.id}:${group.threadId}`}
              bot={recoveryBot}
              packet={recoveryPacket}
              turns={recoveryPacket?.turnsAtWrite ?? 0}
              busy={roomRecoveryBusy(group, recoveryBot.busy)}
            />
          )}
          {!preview && <CallWidgetSlot className="px-3 pb-2 md:hidden" />}
          {startFlow?.bot && !preview && <StartBar threadId={group.threadId} flow={startFlow} botId={startFlow.bot} rows={messages} works={waiting} />}
          <Composer
            key={group.threadId}
            group={group}
            members={members}
            composerRef={composerInputRef}
            mentionRef={mentionRef}
            onSend={() => {
              jumpToLatest();
              sceneSend.current?.();
            }}
            locked={setupPending}
            focusBlocked={preview}
            replyTo={replyTo}
            onClearReply={clearReply}
            onConsumeReply={consumeReply}
            onRestoreReply={restoreReply}
            heldSlot={heldSlot}
            away={away}
            ownerAsks={ownerAsks.pins}
          />
          {skin === "multiplexer" && <div aria-hidden="true" className="term-status" data-term-window={group.name} />}
        </>
      )}
      </ChatPeekPart>
      </div>
      </div>
      {ownerAsks.dialog}
    </main>
    </MediaViewerProvider>
  );
});
