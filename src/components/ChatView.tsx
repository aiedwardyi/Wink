import { chatErrorText } from "@/lib/error-text";
import { quickAskQuotes } from "@/lib/quick-asks";
import { ErrorDetails } from "./ErrorDetails";
import { AppErrorBanner } from "./AppErrorBanner";
import { Fold } from "./Fold";
import { VerifyCard, VerifyWatchIcon } from "./VerifyCard";
import { useModelDividers } from "./ModelDividers";
import { DaySeparator } from "./DaySeparator";
import { JumpToLatest } from "./JumpToLatest";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type Dispatch, type Ref } from "react";
import { preload } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Crown,
  ListTree,
  Loader2,
  NotebookPen,
  Pin,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { ChatGuide, GUIDE_BUTTON } from "./ChatGuide";
import { chatErrorActions, useChatNotice, type ChatNoticeRow } from "./ChatNotice";
import { EngineGuide } from "./EngineGuide";
import {
  api,
  sameFaces,
  sameFields,
  sameRows,
  useStore,
  useStoreDispatch,
  useStoreRead,
  useStoreSelect,
  useTurnClock,
  formatTime,
  openNotificationTarget,
  shownModelSelection,
  terminalPanesForBot,
  visibleMessages,
  type Action,
  type AppState,
  type Bot,
  type InstanceInfo,
  type Message,
} from "@/state/store";
import { missingRow } from "@/state/row-places";
import { CodexAstraUpdateNotice, EngineSetup, engineChecking, engineOffline, engineReady, setupErrorAction } from "./EngineSetup";
import { CODEX_ASTRA_FALLBACK, CODEX_ASTRA_UPDATE, isCodexAstraNotice } from "../../shared/codex-astra";
import { AccountSignInCard, SignedInCard, SignInCard } from "./SignInCard";
import { GeminiKeyCard } from "./GeminiKey";
import { DockCard } from "./DockCard";
import { BotAvatar } from "./Avatar";
import { TurnPresence, replySlot, useReplyDock, useReplyKeys, type ReplyDock } from "./TurnPresence";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { serverWords } from "@/lib/server-error-text";
import { isArcadeSkin, isTerminalSkin, isTerminalToolSkin, useSkin } from "@/lib/skins";
import { logLine } from "@/lib/terminal-skin";
import { DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { usePhoneHeaderNameFloor } from "@/lib/use-phone-header-name";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { shortcutLetter } from "@/lib/shortcuts";
import { showChatHeaderFind } from "@/lib/friends-chrome";
import { stateForBot } from "@/lib/mascot";
import { transcriptIdleAfterOnboarding } from "@/lib/conversation-preview";
import { chatSendOrder, composerIsBusy, queuedSendIds, splitQueuedSends, turnPresenceWaiting, waitingAccepted, withAcceptedMessages, withStreamingMessage } from "@/lib/send-accept";
import { paneLeadsToMedia, picturedReplies } from "@/lib/show-pane";
import { liveActivityLabel } from "@/lib/live-activity";
import { warmMedia } from "@/lib/media-index";
import { useNoReply } from "@/lib/no-reply";
import { useNoReplySwitch } from "@/lib/no-reply-switch";
import { turnRequest } from "@/lib/turn-request";
import { workStart } from "@/lib/turn-origin";
import { hydrationTurnThread, turnPhase, turnStageLabel } from "@/lib/turn-stage";
import { withTypedRows } from "@/lib/peer-typed";
import { useLiveRow, useThreadTurn, useTypedLines, useTypedRow } from "@/lib/thread-stream";
import { Bubble, bubbleBot, ChatBusyContext, versionProps } from "./ChatBubble";
import { ImportMemoryCard, useImportOffer } from "./ImportMemoryCard";
import { OptionCard, shouldHideOnboardingCard } from "./OptionCard";
import { AskUserRecord } from "./AskUserRecord";
import { FolderFix } from "./FolderFix";
import { ApprovalCard } from "./ApprovalCard";
import { Composer } from "./Composer";
import { ChatPlanMeters } from "./ChatPlanMeters";
import { UsageWaitCard } from "./UsageWaitCard";
import { TermStatusLine } from "./TermStatusLine";
import { ChatFindBar } from "./ChatFindBar";
import { TurnRail } from "./TurnRail";
import { ReconnectingCue } from "./ReconnectingCue";
import { ConnectorCard } from "./ConnectorCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { paneWorkers, ShowPaneButton } from "./ShowPaneButton";
import { hasRoutineExecutionTask, RoutineRunCard } from "./RoutineRunCard";
import { listedFor, NoteReport, WorkerRow, useWorkerRows, type ShownRun } from "./WorkerRows";
import { KeepGoingMark, keepGoingMarkState, useKeepGoingIgnite } from "./KeepGoingMark";
import { useBotModel } from "./BotModelLine";
import { previewImage, ShownImage } from "./AttachmentPreview";
import { MediaViewerProvider } from "./MediaViewerProvider";
import { ModelPicker } from "./ModelPicker";
import { DeviceTag } from "./DeviceSwitcher";
import { RenameTitle } from "./RenameTitle";
import { ReactionChips } from "./Reactions";
import { PlayBar } from "./PlayBar";
import { MessageMenu, SelectionMenu, contextClickKind, endSelectMode, isTouchPrimary, messageMenuProps, type MessageMenuRequest, type MessageMenuTarget } from "./MessageMenu";
import { CallOverlay } from "./CallView";
import { useCallControls } from "./CallControls";
import { CallCard } from "./CallCard";
import { ChatScene, sceneOf } from "./ChatScene";
import { PromptBanner } from "./PromptBanner";
import { CHAT_IMAGE } from "@/lib/chat-image";
import { CARD_BUTTON } from "@/lib/button-style";
import type { PasteSpan } from "@/lib/composer-attachments";
import { cn } from "@/lib/cn";
import { copyNumbered, selectedText } from "@/lib/selected-text";
import { trackButton } from "@/lib/usage-stats";
import { usePresence } from "@/lib/use-presence";
import { useFindCurrentId, useSearchFindSeed } from "@/lib/chat-find";
import { useFocusMessage } from "@/lib/focus-message";
import { createEarlierWindow, screenImageUrl, useEarlierPage, useForwardWindow, useJumpWindow, useOlderMessages, useThreadMessage, useTranscriptHead } from "@/lib/message-pages";
import { activityVisibleInChat, busyRetryLabel, groupActivityRuns, isCommsNotice, isServerLine, itemMatchesFind, localizeServerLine, sameNotices, shownRunStep, type LinkedApproval, type TranscriptItem } from "@/lib/activity-runs";
import { chatTranscriptRows, messageVisible } from "@/lib/chat-transcript";
import { isShownMessage, isWorkingNote } from "@/lib/shown-message";
import { importOfferId } from "@/lib/import-links";
import { detectChatOptions } from "@/lib/chat-options";
import { focusComposerOnActivation, focusComposerOnSend, shouldFocusComposerOnTranscriptClick } from "@/lib/focus-composer";
import { MemoryCleanSave } from "./MemoryTidyLine";
import { MemorySaveRun } from "./MemorySaveChip";
import { PeerMessageBody, commLabel } from "./PeerMessage";
import { ActivityRun, ActivityStep, CommsNotice, approvalHover } from "./ActivityRun";
import { pinPreview } from "@/lib/pin-preview";
import { useOlderOnScroll } from "@/lib/use-older-on-scroll";
import { BOTTOM_FOLLOW_THRESHOLD, captureTranscriptScroll, FINGER_LEAVES_BOTTOM, holdFollowForTouch, isBottomFollowScroll, keyLeavesBottom, newestBelowView, onStopFollow, readerLeavesBottom, restoreTranscriptScroll, scrollToFollowBottom, settleInPlace, shouldResumeBottomFollow, spaceAfterNewestRow, transcriptUnderfilled, underFinger, wheelLeavesBottom, type TranscriptScroll } from "@/lib/bottom-follow";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { holdUnderStrip, rememberReadingPlace } from "@/lib/hold-under-strip";
import { subscribeUsageBoard } from "@/lib/usage-board-client";
import { CHAT_PEEK_WINDOW_SIZE, ChatPeekPart, peekRows, useChatPeekRows, useChatPeekSettled, useChatPreview } from "@/lib/chat-preview";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { TRANSCRIPT_GAP, useComposerDockPad } from "@/lib/composer-dock";
import {
  TRANSCRIPT_FIRST_SIZE,
  TRANSCRIPT_TAIL_SIZE,
  TRANSCRIPT_WINDOW_SIZE,
  focusWindow,
  followedWindow,
  resolveTranscriptWindow,
  tailWindowStart,
} from "@/lib/transcript-window";
import { timelineEvents } from "@/lib/taskTimeline";
import { endEdit, sendEdit, startEdit, useEdits, useReplyDraft, type EditDraft } from "@/lib/drafts";
import { useReplyFocus, useReplyTargetInView } from "@/lib/reply-focus";
import { localeTag, useI18n } from "@/lib/i18n";
import { needsChatSignIn, usageAccount } from "@/lib/accounts";
import { queuedModelLabel } from "@/lib/model-chip";
import { defaultModelSelection } from "@/lib/default-engine";
import { noAiYet } from "@/lib/no-ai-yet";
import { firstLaunchConnectInstances } from "@/lib/engine-rail";
import { isAskUserCard, isSentByPerson, openQuestions, pinnedQuestion } from "@/lib/open-question";
import { isRinging, routineChatOnScreen, unseenRunsInChat, wakeReplyId } from "@/lib/routine-ring";
import { needsPaidPlan } from "../../shared/model-selection";
import { notesThreadReturn, routineThreadReturn } from "../../shared/working-thread";
import { isOpenCredentialRequest } from "../../shared/credential-request";
import { isVoiceLine, wasTyped } from "../../shared/live-call";
import { callRows } from "@/lib/live-call/call-card";
import { CallWidgetSlot } from "./CallSlots";
import { parsePaneNote } from "../../shared/pane-note";
import { noteTitle } from "@/lib/pane-note";
import { activeWorker, paneActivities, watchWorker, WORKER_READ_MS, type WorkerActivity } from "@/lib/worker-state";
import { openPanes, rosterLabels, shownWorkers, workerRuns, type PaneLabel, type WorkerRun } from "@/lib/worker-runs";
import { heldWorkerRuns, paneWorkerRuns } from "@/lib/worker-runs-held";
import { ContextCompactionDivider, TaskRecoveryCard } from "./TaskRecoveryCard";
import { useWhatsNewAnchor, WhatsNewSlot } from "./WhatsNew";
import { installTab } from "@/lib/notify";
import { lazyView } from "@/lib/stale-build";
import { StartCardView } from "./first-card-view";
import { pressStart, questionsHere, useLanded, useStartFlow } from "@/lib/start-flow";

export { warmCallViews } from "./CallControls";

const StartBar = lazyView(() => import("./StartBar"));
const KeepPhone = installTab && lazyView(() => import("./KeepPhone"));

/** Older pages fetched looking for the prompt behind a bot-only branch. */
const PROMPT_PAGES = 3;
/** Tries at a scrollback page during an edit join before it waits for Show earlier. */
const JOIN_TRIES = 3;
const JOIN_RETRY_MS = 1000;

function TaskTimeline({ messages, busy }: { messages: Message[]; busy: boolean }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const events = useMemo(() => timelineEvents(messages, (line) => localizeServerLine(line, t)), [messages, t]);
  if (events.length === 0) return null;
  const recent = events.slice(-8);
  return (
    <div className="w-full px-5 pt-1">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[12.5px] text-ink-secondary hover:bg-raised/50 hover:text-ink"
      >
        <span className="flex items-center gap-1.5">
          <ListTree size={14} /> {t(busy ? "chat.executionTimelineRunning" : "chat.executionTimeline")}
        </span>
        <ChevronDown size={14} className={cn("transition-transform", open && "rotate-180")} />
      </button>
      <Fold open={open}>
        <ol className="ml-2 border-l border-hairline/40 pb-2 pl-3">
          {recent.map((event) => (
            <li key={event.id} className="relative flex items-center gap-2 py-1 text-[12px] text-ink-secondary">
              <span
                aria-hidden="true"
                className={cn(
                  "absolute -left-[17px] size-2 rounded-full",
                  event.state === "failed"
                    ? "bg-danger"
                    : event.state === "complete"
                      ? "bg-success"
                      : event.state === "running"
                        ? "animate-pulse bg-accent"
                        : "bg-ink-secondary",
                )}
              />
              <span className="sr-only">{event.state}: </span>
              <span className="truncate">{event.label}</span>
              <time className="ml-auto shrink-0 text-[11px] text-ink-secondary/70">{formatTime(event.at, localeTag(locale))}</time>
            </li>
          ))}
        </ol>
      </Fold>
    </div>
  );
}

/** A failed turn: a real error block with a retry, not a truncated pill.
 *
 * A `setup` error — CLI missing, or installed but not signed in — shows what
 * to do instead of a Retry, because retrying hits the same wall every time.
 * Once the engine reports itself fixed the card flips back to Retry, which
 * (with the on-focus re-probe) happens by itself when the user returns from
 * the terminal.
 *
 * Only durable wait projections may promise an automatic continuation. */
export function ErrorRow({
  botName,
  message,
  receivedAt,
  onRetry,
  retryDisabled,
  setupInstance,
  usageLimit,
  usageWait,
  limitHandoff,
  dismissedLimit,
  otherPc,
  driverKind,
  signIn,
  accountRefused,
  safetyRefusal,
  switchFor,
  bound,
  folder,
  botId,
  identities,
}: {
  message: string;
  receivedAt?: number;
  botName?: string;
  onRetry?: () => void;
  retryDisabled?: boolean;
  setupInstance?: InstanceInfo;
  usageLimit?: NonNullable<Message["tool"]>["usageLimit"];
  usageWait?: NonNullable<Message["tool"]>["usageWait"];
  limitHandoff?: boolean;
  dismissedLimit?: boolean;
  otherPc?: NonNullable<Message["tool"]>["otherPc"];
  driverKind?: string;
  signIn?: boolean;
  /** message is the provider's own line about the account. */
  accountRefused?: boolean;
  safetyRefusal?: NonNullable<Message["tool"]>["safetyRefusal"];
  switchFor?: { bot: Bot; threadId: string; messageId: string };
  /** setupInstance is the account the turn failed on, not the bot's engine. */
  bound?: boolean;
  folder?: string;
  botId: string;
  identities?: readonly (string | undefined)[];
}) {
  const { t } = useI18n();
  if (folder) return <FolderFix folder={folder} botId={botId} onRetry={onRetry} />;
  const action = setupErrorAction(setupInstance, signIn);
  const shown = chatErrorText(message, botName ?? t("errors.bot"), t, accountRefused, safetyRefusal);
  if (setupInstance && (bound || !engineOffline(setupInstance))) {
    return (
      <div className="flex max-w-[min(42rem,100%)] justify-start" title={shown?.text}>
        {bound ? <AccountSignInCard instance={setupInstance} onRetry={onRetry} />
          : action === "cli"
          ? <SignInCard instance={setupInstance} help={t("chat.signInRetryHelp")} onRetry={signIn ? onRetry : undefined} />
          : <SignedInCard instance={setupInstance} onRetry={onRetry} />}
      </div>
    );
  }
  if (usageLimit || usageWait?.account) return <UsageWaitCard message={message} receivedAt={receivedAt} botId={botId} usageLimit={usageLimit ?? { resetsAt: null }} usageWait={usageWait} limitHandoff={limitHandoff} otherPc={otherPc} driverKind={driverKind ?? setupInstance?.driverKind} onRetry={onRetry} retryDisabled={retryDisabled} identities={identities} dismissed={dismissedLimit} />;
  if (!shown) return null;
  if (!setupInstance && shown?.card === "line") return (
    <div className="flex justify-start">
      <span className="min-w-0 max-w-[480px] break-words px-3 py-1.5 text-[13px] text-ink-secondary">{shown.text}</span>
    </div>
  );
  const link = !setupInstance && shown.link && (
    <a href={shown.link} target="_blank" rel="noreferrer" className={cn(CARD_BUTTON, "mt-1.5 flex w-fit items-center gap-1.5 border border-warning/30 px-2.5 py-1 text-[12.5px] text-ink hover:bg-warning/15")}>
      {t(shown.linkKey ?? "chatNotice.billingOpen")}
    </a>
  );
  if (!setupInstance && shown?.card === "engine") return (
    <div className="flex max-w-[min(42rem,100%)] justify-start">
      <EngineGuide driverKind={shown.driverKind ?? driverKind ?? ""} title={shown.text}>{link}</EngineGuide>
    </div>
  );
  const retryButton = onRetry && (!shown?.card || shown.card === "setup") && (
    <button onClick={onRetry} disabled={retryDisabled} className={cn("mt-1.5", GUIDE_BUTTON)}>
      <RefreshCw size={12} /> {t("composer.retry")}
    </button>
  );
  return (
    <ChatGuide notice={!setupInstance && shown?.card === "notice"} text={shown.text}>
      <ErrorDetails raw={shown.raw} />
      {safetyRefusal && switchFor && <ModelPicker bot={switchFor.bot} className="mt-1.5"
        continueRefusal={{ threadId: switchFor.threadId, messageId: switchFor.messageId }} safetyRefusal={safetyRefusal} />}
      {link}
      {action === "cli" && setupInstance ? (
        <>
          <EngineSetup instance={setupInstance} signIn={signIn} className="mt-2 text-ink-secondary" />
          {/* a sign-in made outside Wink shows only at the next engine check */}
          {signIn && retryButton}
        </>
      ) : (
        retryButton
      )}
    </ChatGuide>
  );
}

/** A tool run: spinner while live, check/cross once settled. */
export const ActivityChip = memo(function ActivityChip({ message, notices, bot, onMessageMenu }: { message: Message; notices?: LinkedApproval[]; bot?: Bot; onMessageMenu?: (menu: MessageMenuRequest) => void }) {
  const { t } = useI18n();
  const terminal = isTerminalToolSkin(useSkin());
  const tool = message.tool;
  if (!tool) return null;
  if (tool.name === "memory.save" && bot) return <MemoryCleanSave message={message} bot={bot} />;
  if (message.comm) return <CommChip message={message} comm={message.comm} threadId={bot?.threadId} onMessageMenu={onMessageMenu} />;
  if (terminal) return <ActivityStep message={message} notices={notices} />;
  const failed = tool.ok === false;
  const status = isServerLine(tool.name);
  return (
    <div className="flex justify-start">
      <div
        title={failed ? t("chat.stepDidNotComplete") : approvalHover(notices, t)}
        className="flex min-w-0 max-w-full items-center gap-2 border border-transparent px-3 py-1.5 text-[13px] text-ink-secondary"
      >
        {isCommsNotice(tool.name) || isCodexAstraNotice(tool.name) ? null : tool.ok === undefined ? (
          <Loader2 data-idle-hide size={13} className="shrink-0 animate-spin" />
        ) : failed ? (
          <X size={13} strokeWidth={1.5} className="shrink-0" />
        ) : (
          <Check size={13} className="shrink-0 text-success" />
        )}
        <span className={status ? "min-w-0 max-w-[480px] break-words" : "min-w-0 max-w-[480px] truncate font-mono"} style={isCommsNotice(tool.name) ? { textWrap: "balance", wordBreak: "keep-all" } : undefined}>
          {isCommsNotice(tool.name) ? <CommsNotice text={localizeServerLine(tool.name, t)} /> : localizeServerLine(tool.name, t)}
          {tool.summary && ` ${tool.summary}`}
        </span>
      </div>
    </div>
  );
}, (a, b) => a.message === b.message && a.bot === b.bot && a.onMessageMenu === b.onMessageMenu && sameNotices(a.notices, b.notices));

/** A row synced from another PC names the peer by that PC's bot id; the name still finds it here. */
export function commPeer(bots: readonly Bot[], comm: NonNullable<Message["comm"]>): Bot | undefined {
  const named = bots.filter((bot) => bot.name === comm.withName);
  return bots.find((bot) => bot.id === comm.withBotId) ?? (named.length === 1 ? named[0] : undefined);
}

const sameFace = (a: Bot | undefined, b: Bot | undefined) => a === b || Boolean(a && b && sameFaces([a], [b]));

/** bot⇄bot comm chip: opens the channel where the exchange lives. */
function CommChip({ message, comm, threadId, onMessageMenu }: { message: Message; comm: NonNullable<Message["comm"]>; threadId?: string; onMessageMenu?: (menu: MessageMenuRequest) => void }) {
  const dispatch = useStoreDispatch();
  const { t } = useI18n();
  const peer = useStoreSelect((state) => commPeer(state.bots, comm), sameFace);
  const face = (
    <>
      <BotAvatar bot={peer ?? { name: comm.withName, color: comm.withColor }} state="happy" size={16} />
      <span className="min-w-0 max-w-[480px] truncate">{commLabel(message, t)}</span>
    </>
  );
  const chip = (
    <div className="flex justify-start">
      {comm.groupId ? (
        <button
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
  const menuProps = threadId && onMessageMenu
    ? messageMenuProps({ threadId, message, copyText: message.text, user: false, pinned: false, canPin: false }, onMessageMenu)
    : {};
  return (
    <div {...menuProps} tabIndex={-1}>
      {chip}
      <PeerMessageBody text={message.text} short />
      {threadId && <ReactionChips threadId={threadId} message={message} corner="left" className="static mt-1 ml-3 max-w-full translate-y-0" />}
    </div>
  );
}

/** An `<img>` asks for its bytes only after the click's work, behind every side call; a preload asks as the row is drawn. */
function preloadPicture(src?: string) {
  if (src) preload(src, { as: "image", fetchPriority: "high" });
}

function ScreenFrame({ src, caption }: { src: string; caption?: string }) {
  return (
    <div className="flex flex-col items-start gap-1">
      <img
        src={src}
        alt={caption || "Bot's screen"}
        style={CHAT_IMAGE}
        className="rounded-2xl border border-hairline/40"
      />
      {caption && <p data-image-caption className="max-w-[min(42rem,78%)] px-1 text-[13px] text-ink-secondary">{caption}</p>}
    </div>
  );
}

export const NoteMessage = memo(function NoteMessage({ message }: { message: Message }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const note = parsePaneNote(message.text ?? "");
  const title = noteTitle(note, t, message.noteType);
  // a taken-home line is the whole note, so it shows open
  if (message.takenHome) return <div data-orbit-note data-taken-home className="w-full max-w-2xl whitespace-pre-wrap break-words rounded-lg border border-hairline/30 px-3 py-2 text-[12.5px] leading-relaxed text-ink-secondary">{message.text}</div>;
  return (
    <div className="flex w-full flex-col items-start gap-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex max-w-full items-center gap-1 rounded-lg border border-hairline/30 bg-inset/25 px-3 py-1.5 text-left text-[12.5px] text-ink-secondary hover:text-ink"
      >
        <ChevronDown size={12} className={cn("shrink-0 transition-transform", open && "rotate-180")} />
        <span className="min-w-0 break-words">{title}</span>
      </button>
      <Fold open={open} className="w-full">
        {/* pane text is untrusted; plain text only, never markdown */}
        <div data-orbit-note className="w-full max-w-2xl whitespace-pre-wrap break-words rounded-lg border border-hairline/30 bg-inset/25 px-3 py-2 text-[12.5px] leading-relaxed text-ink-secondary">
          <NoteReport note={note} />
        </div>
      </Fold>
    </div>
  );
});

/** One comparable string for a bot's pane labels; a blank slot still counts. */
const paneLabelsKey = (labels: string[] | undefined) => `${labels?.length ?? 0}:${labels?.join("\n") ?? ""}`;

/** Last answered live set per bot, so a switch back renders it before the fresh answer lands. */
const lastLive = new Map<string, Set<string>>();

/** Host labels for those panes, for chip rows with no transcript run. */
const lastLabels = new Map<string, Map<string, PaneLabel>>();

const rememberLabels = (botId: string, panes: { sessionId: string; label?: string | null }[]) =>
  lastLabels.set(botId, rosterLabels(panes));

const listedPanes = (botId: string, ids: Iterable<string>) => [...ids].map((sessionId) => {
  const pane = lastLabels.get(botId)?.get(sessionId);
  return { sessionId, label: pane?.label ?? "", script: pane?.script };
});

const lastActivities = new Map<string, Map<string, WorkerActivity>>();

/** Drops every cached live set. Tests only. */
export function clearLivePaneCache() {
  lastLive.clear();
  lastLabels.clear();
  lastActivities.clear();
}

/** Bot-spawned pane ids still open, null until the bridge or the host first answers. Each answer also refreshes this bot's badge. Exported for tests. */
export function useLivePanes(botId: string, enabled: boolean, paneKey: string, sessionKey: string, dispatch?: Dispatch<Action>, runs: readonly WorkerRun[] = []): Set<string> | null {
  const [live, setLive] = useState<{ botId: string; ids: Set<string> } | null>(null);
  const phoneRead = useRef<{ busy: boolean; next: (() => void) | null }>({ busy: false, next: null });
  // A badge write from this hook's own read must not trigger another read.
  const wrote = useRef<string | null>(null);
  const keyed = useRef(paneKey);
  if (paneKey !== keyed.current && paneKey !== wrote.current) keyed.current = paneKey;
  const readKey = keyed.current;
  const livePanes = live?.botId === botId ? live.ids : lastLive.get(botId) ?? null;
  const activities = lastActivities.get(botId);
  const watch = runs.some(run => run.sessionId && livePanes?.has(run.sessionId) && watchWorker(run, activities?.get(run.sessionId)))
    || Array.from(activities ?? []).some(([id, activity]) => livePanes?.has(id) && !activity.unavailable && !runs.some(run => run.sessionId === id));
  useEffect(() => {
    const bridge = window.ogb?.terminal;
    if (!bridge || !enabled) return;
    let alive = true;
    const closed = new Set<string>();
    const opened = new Set<string>();
    const save = (ids: Set<string>) => {
      lastLive.set(botId, new Set(ids));
      setLive({ botId, ids: new Set(ids) });
      dispatch?.({ type: "setBotTerminalPanes", botId, panes: listedPanes(botId, ids), launched: sessionKey.split("\n") });
    };
    const read = () => void Promise.resolve().then(() => bridge.readBot?.(botId, { panesOnly: true })).then((snapshot) => {
      if (!alive || !snapshot?.panes) return;
      rememberLabels(botId, snapshot.panes);
      lastActivities.set(botId, paneActivities(snapshot.panes));
      const ids = new Set(snapshot.panes.filter((p) => !p.main && !p.exited && !closed.has(p.sessionId)).map((p) => p.sessionId));
      for (const id of opened) if (!closed.has(id)) ids.add(id);
      save(ids);
    }).catch(() => {});
    read();
    const poll = watch ? setInterval(read, WORKER_READ_MS) : undefined;
    const offOpened = bridge.onOpened?.((event) => {
      if (event.botId !== botId) return;
      opened.add(event.id);
      const labels = lastLabels.get(botId) ?? new Map<string, PaneLabel>();
      labels.set(event.id, { label: event.label, script: event.script });
      lastLabels.set(botId, labels);
      closed.delete(event.id);
      const next = new Set(lastLive.get(botId) ?? []);
      next.add(event.id);
      save(next);
    });
    const offClosed = bridge.onClosed?.((event) => {
      if (event.botId !== botId) return;
      closed.add(event.id);
      opened.delete(event.id);
      const next = new Set(lastLive.get(botId) ?? []);
      next.delete(event.id);
      save(next);
    });
    const offExit = bridge.onExit?.((event) => {
      closed.add(event.id);
      opened.delete(event.id);
      const next = new Set(lastLive.get(botId) ?? []);
      next.delete(event.id);
      save(next);
    });
    return () => { alive = false; clearInterval(poll); offOpened?.(); offClosed?.(); offExit?.(); };
  }, [botId, enabled, sessionKey, dispatch, watch]);
  useEffect(() => {
    if (window.ogb || !enabled) return;
    let alive = true;
    let latest = 0;
    let delay = 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = phoneRead.current;
    const save = (ids: Set<string>) => {
      lastLive.set(botId, new Set(ids));
      setLive({ botId, ids: new Set(ids) });
      dispatch?.({ type: "setBotTerminalPanes", botId, panes: listedPanes(botId, ids), launched: sessionKey.split("\n") });
    };
    const read = () => {
      if (document.visibilityState === "hidden") return;
      const call = ++latest;
      clearTimeout(timer);
      const run = () => {
        if (!alive || document.visibilityState === "hidden") return;
        if (pending.busy) { pending.next = run; return; }
        pending.busy = true;
        const retry = () => {
          timer = setTimeout(read, delay);
          delay = Math.min(delay * 2, 15_000);
        };
        api(`/api/bots/${encodeURIComponent(botId)}/terminal?panes=1`).then(
          (body) => {
            if (!alive || call !== latest) return;
            if (!Array.isArray(body?.panes)) { retry(); return; }
            rememberLabels(botId, body.panes);
            lastActivities.set(botId, paneActivities(body.panes));
            const open = body.panes.filter((p: { main?: boolean; exited?: boolean }) => !p.main && !p.exited);
            wrote.current = paneLabelsKey(open.map((p: { label?: string | null }) => p.label ?? ""));
            save(new Set(open.map((p: { sessionId: string }) => p.sessionId)));
            delay = 1000;
          },
          (cause) => {
            if (!alive || call !== latest) return;
            if (/unknown terminal/i.test(serverWords(cause))) { wrote.current = paneLabelsKey([]); save(new Set()); delay = 1000; }
            else retry();
          },
        ).finally(() => {
          pending.busy = false;
          const next = pending.next;
          pending.next = null;
          next?.();
        });
      };
      run();
    };
    read();
    const poll = watch ? setInterval(read, WORKER_READ_MS) : undefined;
    const onVisible = () => {
      if (document.visibilityState === "visible") read();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearTimeout(timer);
      clearInterval(poll);
      pending.next = null;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [botId, enabled, readKey, sessionKey, dispatch, watch]);
  return livePanes;
}

// Keep the live reply in its transcript slot when the canonical message arrives.
type RunItem = Extract<TranscriptItem, { kind: "run" }>;

function sameRun(a: RunItem, b: RunItem): boolean {
  if (a.id !== b.id || a.messages.length !== b.messages.length || a.messages.some((m, i) => m !== b.messages[i])) return false;
  if ((a.notices?.size ?? 0) !== (b.notices?.size ?? 0)) return false;
  for (const [id, list] of a.notices ?? []) if (!sameNotices(list, b.notices?.get(id))) return false;
  return true;
}

/** A folded run of tool steps. Grouping rebuilds the run each pass, so it compares the steps. */
const ChatRun = memo(function ChatRun({ run, forceOpen, terminal, showActivities, findCurrent }: {
  run: RunItem;
  forceOpen: boolean;
  terminal: boolean;
  showActivities: boolean;
  findCurrent: string | null;
}) {
  return (
    <ActivityRun messages={run.messages} forceOpen={forceOpen}>
      {run.messages
        .filter((step) => shownRunStep(step, { terminal, showActivities, findId: findCurrent, notices: run.notices?.get(step.id) }))
        .map((step) => (
        <div key={step.id} className="contents" data-mid={step.id} data-find-for={run.notices?.get(step.id)?.map((notice) => notice.message.id).join(" ") || undefined}>
          <ActivityStep message={step} notices={run.notices?.get(step.id)} />
        </div>
      ))}
    </ActivityRun>
  );
}, (a, b) =>
  a.forceOpen === b.forceOpen && a.terminal === b.terminal && a.showActivities === b.showActivities &&
  a.findCurrent === b.findCurrent && sameRun(a.run, b.run));

/** A stamped peer reply carries its own label; inference covers the rest. */
export function stampedReplyComm(message: Message): Message["comm"] {
  return message.role === "bot" && message.kind === "text" && !isVoiceLine(message) && isShownMessage(message) && message.text?.trim()
    ? message.comm
    : undefined;
}

const TypedBubble = memo(function TypedBubble(props: ComponentProps<typeof Bubble>) {
  return <Bubble {...props} message={useTypedRow(props.message, props.threadId)} streaming={props.message.peerTyped === "typing"} />;
});

function chatPrompts(messages: Message[]) {
  const transcript = messages.filter((m) => m.role === "user" ? isSentByPerson(m) : isAskUserCard(m) || (m.kind === "text" && detectChatOptions(m.text ?? "")));
  const laterAnswers = new Map<string, string>();
  let next: Message | undefined;
  for (let i = transcript.length - 1; i >= 0; i--) {
    const message = transcript[i];
    if (message.role === "user") {
      if (wasTyped(message) && message.text?.trim()) next = message;
    } else if (next) {
      const target = next.answersCard || next.replyToId;
      if (target && target !== message.id) continue;
      if (message.kind === "text" && (next.answersCard || !next.mentionIds?.length)) laterAnswers.set(message.id, next.text!.trim());
      next = undefined;
    }
  }
  const importOffer = importOfferId(messages);
  return { laterAnswers, importOffer };
}

const MessagesList = memo(function MessagesList({
  bot,
  messages,
  transcript,
  edits,
  lastBotTextId,
  canonicalLastMessageId,
  lastTurnInstanceId,
  noticeRow,
  rejectedSignIn,
  streamingMessage: streamingRow,
  streamBefore,
  dock,
  canRetryLast,
  engine,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRegenerate,
  onRetryLast,
  onReply,
  onMessageMenu,
  onOpenTerminalPane,
  workers,
  livePanes,
  onCall,
  hidden,
  covered,
  queuedActions,
  emptyIntroRef,
}: {
  bot: Bot;
  messages: Message[];
  /** Active-branch messages, including ones outside the mounted window. */
  transcript: Message[];
  edits: ReadonlyMap<string, EditDraft>;
  lastBotTextId: string | undefined;
  canonicalLastMessageId: string | undefined;
  lastTurnInstanceId?: string;
  noticeRow?: ChatNoticeRow;
  rejectedSignIn?: boolean;
  streamingMessage: Message | null;
  streamBefore?: Message;
  dock: ReplyDock | null;
  canRetryLast: boolean;
  /** This bot's engine, for rendering setup help on a `setup` error. */
  engine: InstanceInfo | undefined;
  onStartEdit: (message: Message) => void;
  onCancelEdit: (edit: EditDraft) => void;
  onSubmitEdit: (id: string, text: string, pasted?: PasteSpan[]) => void;
  onRegenerate: (() => void) | undefined;
  onRetryLast: () => void;
  onReply: (message: Message) => void;
  onMessageMenu: (menu: MessageMenuRequest) => void;
  onOpenTerminalPane?: (sessionId: string) => void;
  workers: ShownRun[];
  livePanes: Set<string> | null;
  onCall: boolean;
  hidden: boolean;
  covered: boolean;
  queuedActions: (queueId: string) => MessageMenuTarget["queued"];
  emptyIntroRef?: Ref<HTMLDivElement>;
}) {
  const { t } = useI18n();
  const { state, dispatch } = useStore(["config", "instances", "routines", "routineRuns", "pendingQueued", "focusMessage"]);
  const readStore = useStoreRead();
  const skin = useSkin();
  const terminal = isTerminalToolSkin(skin);
  const showToolCalls = showToolCallsEnabled(state.config);
  // a refused key's error is a plain line: the docked key card is its way back
  const geminiKeyMode = engine?.driverKind === "antigravityAgent" && state.config?.gemini?.chatAuth === "key";
  const showActivities = showToolCalls || terminal;
  const shownRows = useChatPeekRows();
  const streamingMessage = useLiveRow(shownRows ? streamingRow : null, bot.threadId);
  const replyKey = useReplyKeys(streamingMessage && replySlot(bot.threadId, streamingMessage, transcript));
  const modelDivider = useModelDividers(transcript, state.instances);
  const { workerAt, open, toggle } = useWorkerRows(workers, messages);
  // Fold finished tool chips into runs, so a stretch of them cannot bury
  // what the bot actually said. Hidden unless Settings → Tool calls is on.
  const listedItems = useMemo(() => {
    const options = { showToolCalls, showActivities, transcript };
    // a launch with no worker row, or a hidden worker, draws nothing
    const shown = (m: Message) => {
      if (!messageVisible(m, options)) return false;
      if (m.kind !== "note" && m.kind !== "launch") return true;
      const worker = workerAt.get(m.id);
      return worker === undefined ? m.kind === "note" : Boolean(worker);
    };
    return groupActivityRuns(withStreamingMessage(messages, streamingMessage, streamBefore), terminal, shown);
  }, [messages, streamingMessage, streamBefore, terminal, showToolCalls, showActivities, transcript, workerAt]);
  const listedRows = useMemo(
    () => chatTranscriptRows(listedItems, { showToolCalls, showActivities, transcript }),
    [listedItems, showToolCalls, showActivities, transcript],
  );
  const { items, rows } = useMemo(() => {
    const shown = peekRows(listedRows, shownRows, (row) => row.visible).length;
    return { items: listedItems.slice(0, shown), rows: listedRows.slice(0, shown) };
  }, [listedItems, listedRows, shownRows]);
  // by message order, so an anchor folded into a run or linked as a notice still places the card
  const whatsNewAnchor = useWhatsNewAnchor();
  const whatsNewAfter = useMemo(() => {
    const at = whatsNewAnchor ? messages.findIndex((m) => m.id === whatsNewAnchor) : -1;
    const order = new Map(messages.map((m, index) => [m.id, index]));
    return at < 0 ? -1 : items.findLastIndex((item) => (order.get(item.kind === "message" ? item.message.id : item.messages[0].id) ?? Infinity) <= at);
  }, [whatsNewAnchor, messages, items]);
  // answers whose ask is not the text row right above them quote it
  const quickAsks = useMemo(() => quickAskQuotes(transcript), [transcript]);
  const { replies: peerReplies, pending: pendingPeerReply } = useMemo(() => {
    const replies = new Map<string, NonNullable<Message["comm"]>>();
    let comm: Message["comm"];
    for (const message of transcript) {
      if (message.role === "user") comm = message.from ? message.comm : undefined;
      else if (message.kind === "text" && isShownMessage(message) && !isWorkingNote(message) && message.text?.trim()) {
        // a stamped reply labels itself; either way the ask is answered once
        if (comm && !stampedReplyComm(message)) replies.set(message.id, comm);
        comm = undefined;
      }
    }
    return { replies, pending: comm };
  }, [transcript]);
  const streamedPeerReply = streamingMessage?.text?.trim() ? pendingPeerReply : undefined;
  const { pictured, tailPictures } = useMemo(() => picturedReplies(transcript), [transcript]);
  const idleAfterOnboarding = useMemo(() => transcriptIdleAfterOnboarding(transcript), [transcript]);
  const { laterAnswers, importOffer } = useMemo(() => chatPrompts(transcript), [transcript]);
  // the import row is for a chat with nothing in it yet; a quiz older builds seeded never shows, so it does not count
  const empty = useMemo(() => transcript.every((m) => shouldHideOnboardingCard(m) || (m.role === "bot" && m.roomEcho)), [transcript]);
  const importRow = useImportOffer(bot.id, bot.threadId, empty && !bot.hasMore && !bot.pageHead && !bot.hidden);
  const startFlow = useStartFlow(bot.threadId);
  const landed = useLanded(bot.threadId);
  const waiting = openQuestions(bot);
  const shown = waiting.length ? visibleMessages(bot) : [];
  const { here } = questionsHere(startFlow, landed, waiting, shown);
  const pinned = waiting.length && pinnedQuestion({ ...bot, routines: state.routines }, shown) ? here.at(-1) : undefined;
  const bubble = bubbleBot(bot);
  const calls = useMemo(() => callRows(transcript, onCall), [transcript, onCall]);
  // A live call holds its first row; an ended one moves to its last spoken line, after what was sent during it.
  const callAt = useMemo(() => {
    const at = new Map<string, string>();
    for (const item of items) {
      if (item.kind !== "message" || !item.message.call) continue;
      const { id } = item.message.call;
      if (!at.has(id) || (id !== calls.live && isVoiceLine(item.message))) at.set(id, item.message.id);
    }
    return at;
  }, [items, calls.live]);
  // A search hit inside a folded run has to open it: the fold keeps the
  // row out of the DOM, and there is nothing for the scroll to land on.
  const focus = state.focusMessage;
  const focusedId = focus && !focus.consumed && focus.threadId === bot.threadId ? focus.messageId : null;
  // the current find hit shows even when the tool-call setting hides its row
  const findCurrent = useFindCurrentId();
  const dockTarget = dock ? items.findLast((item, i) => rows[i].visible && item.kind === "message" && item.message.role === "bot" && item.message.kind === "text" && !item.message.peerTyped && !isVoiceLine(item.message)) : undefined;
  const slots = new Set<string>();
  return (
    <>
      {importRow.offer && !importRow.start && !startFlow && (
        <div data-import-row className="contents">
          <DaySeparator at={bot.tasks?.find((task) => task.threadId === bot.threadId)?.createdAt ?? bot.createdAt ?? Date.now()} />
          <ImportMemoryCard key={bot.threadId} botId={bot.id} onClose={importRow.close} />
        </div>
      )}
      {idleAfterOnboarding && !bot.busy && !importRow.start && importRow.offer === false && (
        <div ref={emptyIntroRef} className="flex flex-1 flex-col items-center justify-center gap-3 py-24 text-center">
          <BotAvatar bot={bot} state="idle" size={64} motion="none" motionKey={0} />
          <RenameTitle
            botId={bot.id}
            value={bot.name}
            onCommit={(name) => dispatch({ type: "updateBot", botId: bot.id, patch: { name } })}
            className="text-[17px] font-semibold text-ink"
            inputClassName="rounded bg-inset px-1.5 py-0.5 text-center text-[17px] font-semibold"
          />
          <div className="max-w-[360px] text-[14px] text-ink-secondary">
            {bot.description || t("chat.startConversation")}
          </div>
        </div>
      )}
      {items.map((item, i) => {
        const { visible, newDay, limitHandoff } = rows[i];
        if (limitHandoff === "folded") return null;
        const found = item.kind === "message"
          ? item.message.kind === "activity" && itemMatchesFind(item, findCurrent)
          : itemMatchesFind(item, findCurrent);
        if (!visible && !found) return null;
        if (item.kind !== "message") {
          const first = item.messages[0];
          const forceOpen = found || item.messages.some((step) => step.id === focusedId);
          return (
            <div key={item.id} className="contents" data-run={item.id} data-settled={i < items.length - 1 ? "" : undefined} {...logLine(skin === "logfile", first.at, item.messages)}>
              {newDay && <DaySeparator at={first.at} />}
              {item.kind === "memory" ? (
                <MemorySaveRun messages={item.messages} forceOpen={forceOpen}>
                  {item.messages.map((step) => (
                    <div key={step.id} className="contents" data-mid={step.id}>
                      <ActivityChip bot={bot} message={step} />
                    </div>
                  ))}
                </MemorySaveRun>
              ) : (
                <ChatRun
                  run={item}
                  forceOpen={forceOpen}
                  terminal={terminal}
                  showActivities={showActivities}
                  findCurrent={findCurrent}
                />
              )}
            </div>
          );
        }
        const m = item.message;
        const callId = m.call?.id;
        const callHere = callId && callAt.get(callId) === m.id;
        const streaming = m === streamingMessage;
        const replyComm = stampedReplyComm(m) ?? (streaming ? streamedPeerReply : peerReplies.get(m.id));
        const row = isVoiceLine(m) ? null : (() => {
          switch (m.kind) {
            case "compaction":
              return <ContextCompactionDivider message={m} />;
            case "secret":
              return m.secret ? <SecretRequestCard botId={bot.id} threadId={bot.threadId} message={m} /> : null;
            case "connector":
              return m.connector ? <ConnectorCard botId={bot.id} threadId={bot.threadId} message={m} /> : null;
            case "options":
              // a live permission ask gets the approval box; questions keep
              // the list card. The first-run quiz drops out once they talk.
              if (m.card?.requestId && m.card.tool) {
                return <ApprovalCard chat={bot} bot={bot} message={m} />;
              }
              if (m.card && isAskUserCard(m)) {
                return (
                  <AskUserRecord
                    message={m}
                    activeLeafId={bot.activeLeafId}
                    hasMore={bot.hasMore}
                    transcript={bot.messages.some((row) => row.id === m.id) ? bot.messages : transcript}
                    askerName={bot.name}
                    pinned={(pinned?.id === m.id || waiting.includes(m) && !here.includes(m)) && focus?.messageId !== m.id}
                    onPick={(answer) => dispatch({ type: "answerCard", botId: bot.id, messageId: m.id, answer, view: { threadId: bot.threadId, messages: transcript } })}
                  />
                );
              }
              if (shouldHideOnboardingCard(m)) return null;
              return <OptionCard botId={bot.id} message={m} view={{ threadId: bot.threadId, messages: transcript }} />;
            case "routine.run": {
              const executionThreadId = m.routineRun?.executionThreadId;
              const canOpen = hasRoutineExecutionTask(bot.tasks, executionThreadId);
              const localRun = state.routineRuns.find((run) => run.id === m.routineRun?.runId);
              return (
                <RoutineRunCard
                  message={m}
                  ringing={Boolean(localRun && isRinging(localRun))}
                  onOpen={canOpen
                    ? () => openNotificationTarget(
                        dispatch,
                        { botId: bot.id, threadId: executionThreadId },
                        readStore(),
                      )
                    : undefined}
                />
              );
            }
            case "activity": {
              // a failed turn is an error, not a tool run — render it as one.
              // bot⇄bot comm chips stay because they link to another conversation.
              // plain tool runs stay out unless Settings → Tool calls is on.
              if (m.tool?.name === CODEX_ASTRA_UPDATE) {
                return <CodexAstraUpdateNotice instanceId={m.tool.updateInstanceId} />;
              }
              if (m.tool?.name === CODEX_ASTRA_FALLBACK) return <ChatGuide text={t("chat.codexAstraFallback")} />;
              if (m.tool?.name.startsWith("error:")) {
                const current = m.id === canonicalLastMessageId;
                if (current && noticeRow === "docked") return null;
                const retry = current && canRetryLast && noticeRow !== "read-only" ? onRetryLast : undefined;
                const source = m.turnModel?.instanceId ?? (current && (m.tool.usageLimit || m.tool.signIn) ? lastTurnInstanceId : undefined);
                return (
                  <ErrorRow
                    botId={bot.id}
                    botName={bot.name}
                    folder={m.tool.folder}
                    message={m.tool.name.slice(6).trim()}
                    receivedAt={m.at}
                    {...chatErrorActions(m.tool, state.instances, engine, geminiKeyMode, source, retry, current && rejectedSignIn)}
                    usageLimit={m.tool.usageLimit}
                    usageWait={m.tool.usageWait}
                    limitHandoff={Boolean(limitHandoff)}
                    dismissedLimit={current && noticeRow === "dismissed"}
                    otherPc={m.tool.otherPc}
                    accountRefused={m.tool.accountRefused}
                    safetyRefusal={m.tool.safetyRefusal}
                    switchFor={m.tool.safetyRefusal && retry && !m.tool.otherPc ? { bot, threadId: bot.threadId, messageId: m.id } : undefined}
                    identities={state.instances.map((instance) => instance.snapshot.account)}
                  />
                );
              }
              if (!activityVisibleInChat(m, showActivities) && !found) return null;
              return <ActivityChip bot={bot} message={m} notices={item.notices} onMessageMenu={onMessageMenu} />;
            }
            case "screen":
              if (i >= items.length - TRANSCRIPT_FIRST_SIZE) preloadPicture(m.image ? previewImage(m.image)?.src : m.hasImage && !m.png ? screenImageUrl(bot.threadId, m.id) : undefined);
              if (m.image) return <ShownImage name={m.image} caption={m.text} />;
              if (m.png) return <ScreenFrame src={`data:${m.mime ?? "image/png"};base64,${m.png}`} caption={m.text} />;
              return m.hasImage ? <ScreenFrame src={screenImageUrl(bot.threadId, m.id)} caption={m.text} /> : null;
            case "note":
            case "launch": {
              const worker = workerAt.get(m.id);
              if (worker === undefined) return m.verify ? <VerifyCard card={m.verify} threadId={bot.threadId} messageId={m.id} /> : m.kind === "note" ? <NoteMessage message={m} /> : null;
              if (!worker) return null;
              const live = livePanes && worker.run.sessionId ? livePanes.has(worker.run.sessionId) : null;
              return <WorkerRow {...worker} live={live} onOpenTerminalPane={onOpenTerminalPane} open={open.has(worker.run.id)} onToggle={() => toggle(worker.run.id)} />;
            }
            default: {
              const Row = m.peerTyped ? TypedBubble : Bubble;
              return (
                <Row
                  {...bubble}
                  {...versionProps(bot.messages, m)}
                  pinned={bot.pinnedMessageId === m.id}
                  message={m}
                  laterAnswer={laterAnswers.get(m.id)}
                  editing={edits.get(m.id) ?? false}
                  isLastBotText={m.id === lastBotTextId}
                  streaming={streaming}
                  pictured={streaming ? tailPictures.has(m.from?.botId ?? "") : pictured.has(m.id)}
                  peerReply={Boolean(replyComm)}
                  importOffer={m.id === importOffer}
                  dock={dockTarget === item && dock?.slot === replySlot(bot.threadId, m, transcript) ? dock : undefined}
                  onStartEdit={onStartEdit}
                  onCancelEdit={onCancelEdit}
                  onSubmitEdit={onSubmitEdit}
                  onRegenerate={m.id === lastBotTextId ? onRegenerate : undefined}
                  replyTarget={m.replyToId ? bot.messages.find((candidate) => candidate.id === m.replyToId) : quickAsks.get(m.id)}
                  queuedActions={m.placeholder && state.pendingQueued[bot.threadId]?.some((entry) => entry.queueId === m.id) ? queuedActions(m.id) : undefined}
                  onReply={onReply}
                  onMessageMenu={onMessageMenu}
                />
              );
            }
          }
        })();
        // a call line that opens a day keeps the divider, now that the card may sit further down
        if (!row && !callHere && !(callId && newDay)) return null;
        const slot = m.role === "bot" && m.kind === "text" && !m.peerTyped && !isVoiceLine(m) ? replySlot(bot.threadId, m, transcript) : null;
        const worker = workerAt.get(m.id);
        // a worker's row moves to its newest note; a new key there would drop the row and build it again
        const fallbackKey = worker ? `worker:${worker.run.id}` : slot ? m.id : m.sendId ?? m.id;
        const key = (slot && replyKey(slot, slots, m)) || fallbackKey;
        slots.add(key);
        return (
          <div key={key} className="contents" data-mid={row ? m.id : undefined} data-settled={i < items.length - 1 ? "" : undefined} data-find-for={limitHandoff?.earlierIds.join(" ") || item.notices?.map((notice) => notice.message.id).join(" ") || undefined} {...logLine(skin === "logfile", m.at, [m])}>
            {newDay && <DaySeparator at={m.at} />}
            {modelDivider(m.id)}
            {callHere && <CallCard rows={calls.rows.get(callId) ?? [m]} live={calls.live === callId} botName={bot.name} forceOpen={(calls.rows.get(callId) ?? [m]).some((call) => call.id === focusedId || call.id === findCurrent)} />}
            {/* text: undefined, or the chip would draw this row's own text under its label */}
            {replyComm && <ActivityChip bot={bot} message={{ ...m, kind: "activity", text: undefined, comm: replyComm, tool: { name: t("chat.replyToBot", { name: replyComm.withName }) } }} />}
            {row}
          </div>
        );
      }).toSpliced(whatsNewAfter + 1, 0, whatsNewAfter < 0 ? null : <WhatsNewSlot key="whats-new" hidden={hidden} />)}
      {(landed || importRow.start || startFlow) && !bot.hidden && (
        <div data-start-row data-one-press="" className="contents">
          <StartCardView
            key={bot.threadId}
            bot={bot}
            day={!transcript.length && <DaySeparator at={bot.tasks?.find((task) => task.threadId === bot.threadId)?.createdAt ?? bot.createdAt ?? Date.now()} />}
            fresh={importRow.start}
            hidden={hidden}
            covered={covered}
            onClose={importRow.dismiss}
            offerImport={!!importRow.offer}
            closeImport={importRow.close}
          />
        </div>
      )}
    </>
  );
});

/** The one pinned message, above the transcript: sender, one line, click to
 * jump, X to unpin. Resolves the pin id against the full message list; a
 * pin that no longer resolves renders nothing (edited away or deleted). */
export function PinnedBanner({
  bot,
  pinnedId,
  messages,
  drawn,
  onJump,
  onUnpin,
}: {
  bot: Pick<Bot, "name" | "threadId" | "hasMore">;
  pinnedId?: string;
  messages: Message[];
  drawn?: Message[];
  onJump: (messageId: string) => void;
  onUnpin: () => void;
}) {
  const { t } = useI18n();
  const held = useMemo(() => pinnedId ? messages.find((m) => m.id === pinnedId) ?? drawn?.find((m) => m.id === pinnedId) : undefined, [messages, drawn, pinnedId]);
  const pinned = useThreadMessage(
    bot.threadId,
    bot.hasMore ? pinnedId : undefined,
    held,
  );
  if (!pinned || pinned.kind !== "text") return null;
  const sender =
    pinned.from?.name ?? (pinned.role === "user" ? t("chat.you") : bot.name);
  const text = pinPreview(pinned.role === "user" ? "user" : "bot", pinned.text ?? "");
  if (!text) return null;
  return (
    <div className="w-full px-5">
      <div className="mb-2 flex items-center gap-2 rounded-lg border border-accent/25 bg-accent/[0.07] px-3 py-1.5">
        <Pin size={12} className="shrink-0 text-accent" />
        <button
          onClick={() => onJump(pinned.id)}
          className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
          title={t("chat.jumpToPinned")}
        >
          <span className="shrink-0 text-[11.5px] font-medium text-accent">{sender}</span>
          <span className="truncate text-[12.5px] text-ink-secondary">{text}</span>
        </button>
        <button
          onClick={onUnpin}
          aria-label={t("chat.unpinMessage")}
          title={t("chat.unpin")}
          className="shrink-0 rounded p-0.5 text-ink-secondary hover:bg-raised hover:text-ink"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}

const sameRooms = sameRows(["id", "threadId", "memberIds", "tasks"]);
const CHAT_FIELDS = ["provisioning", "instances", "routineRuns", "acceptedSends", "pendingQueued", "config", "olderPatches", "snapshots", "pagesAhead", "focusMessage", "selectedId", "hydrated", "connected"] as const satisfies readonly (keyof AppState)[];

export const ChatView = memo(function ChatView({ bot, hidden = false, chatCovered = false, focusComposerBlocked = false, findBlocked = false, onOpenTerminal, onOpenTerminalPane }: { bot: Bot; hidden?: boolean; chatCovered?: boolean; focusComposerBlocked?: boolean; findBlocked?: boolean; onOpenTerminal?: () => void; onOpenTerminalPane?: (sessionId: string) => void }) {
  const preview = useChatPreview();
  const peekSettled = useChatPeekSettled();
  const phone = useIsPhone();
  const compactWindow = preview || phone;
  const { t } = useI18n();
  const { state, dispatch, refreshInstances } = useStore(CHAT_FIELDS);
  const readStore = useStoreRead();
  const { covered, mascotMotion, turnHere, terminals, panes, titles } = useStoreSelect((store) => ({
    covered: !routineChatOnScreen(store),
    mascotMotion: store.mascotMotion?.botId === bot.id ? store.mascotMotion : null,
    turnHere: hydrationTurnThread(bot, store.groups) === bot.threadId,
    terminals: Boolean(store.terminalThreads && !store.terminalThreadsPartial || terminalPanesForBot(store.terminalThreads, bot)),
    panes: terminalPanesForBot(store.terminalThreads, bot),
    titles: store.terminalPanes[bot.id],
  }), sameFields);
  const sidebarOnRight = useSidebarSide() === "right";
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [emptyIntro, setEmptyIntro] = useState<HTMLDivElement | null>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const phoneClusterRef = useRef<HTMLDivElement>(null);
  const phoneNameRef = useRef<HTMLButtonElement>(null);
  usePhoneHeaderNameFloor(phoneClusterRef, phoneNameRef, bot.name, sidebarOnRight);
  const focusComposer = useCallback(() => {
    focusComposerOnActivation({ composer: composerInputRef.current });
  }, []);

  const heard = useTurnClock(bot.threadId);
  const since = (bot.workingThreadId === bot.threadId ? workStart({ since: bot.workingSince ?? undefined }) : undefined) ?? heard;
  const provisioning = state.provisioning[bot.id];
  const activeTask = bot.tasks?.find((task) => task.threadId === bot.threadId);
  const engine = state.instances.find((i) => i.instanceId === bot.modelSelection.instanceId);
  const shownEngine = usageAccount(state.instances, shownModelSelection(bot).instanceId);
  // Turns run on the routed Main account, so the base row's sign-in says nothing about this bot.
  // An automatic bot created before any subscription is ready has no route yet.
  // Offer a login without assigning that engine or bypassing dispatch verification.
  const needsConnection = bot.modelSelection.mode === "automatic" && !bot.modelSelection.instanceId &&
    !defaultModelSelection(state.instances);
  const connectEngine = needsConnection ? firstLaunchConnectInstances(state.instances).find((row) =>
    (!row.accountOf || row.accountOf === row.instanceId) && row.snapshot.state === "available") : undefined;
  const signInEngine = usageAccount(state.instances, connectEngine?.instanceId ?? bot.modelSelection.instanceId);
  const showSignIn = signInEngine && needsChatSignIn(signInEngine, bot.modelSelection, needsConnection, engine);
  const needsPlan = Boolean(showSignIn && signInEngine.driverKind === "claudeAgent" && needsPaidPlan(signInEngine.snapshot)) &&
    !state.instances.some((row) => engineReady(row) || engineChecking(row));
  const noAi = noAiYet(state.instances);
  const calls = useCallControls(bot, hidden);
  const onLiveCall = calls.on;
  const runReturn = routineThreadReturn({
    botId: bot.id,
    viewedThreadId: bot.threadId,
    tasks: bot.tasks,
    runs: state.routineRuns,
    groups: useStoreSelect((store) => store.groups, sameRooms),
  }) ?? notesThreadReturn({ viewedThreadId: bot.threadId, tasks: bot.tasks, runs: state.routineRuns });
  const find = useSearchFindSeed(bot.threadId, !preview);
  const findOpen = find.findOpen;
  const { replyTo, selectReply: pickReply, clearReply, consumeReply, restoreReply } = useReplyDraft(
    bot.threadId,
    `bot:${bot.id}:${bot.threadId}`,
    bot.messages,
  );
  const selectReply = useReplyFocus(pickReply, scrollRef);
  useReplyTargetInView(scrollRef, replyTo?.id);
  // Profile patches sync the pin to other devices.
  const togglePin = (message: Message) => {
    dispatch({
      type: "updateBot",
      botId: bot.id,
      patch: { pinnedMessageId: bot.pinnedMessageId === message.id ? "" : message.id },
    });
  };
  const [menu, setMenu] = useState<MessageMenuRequest | null>(null);
  const { value: shownMenu, closing: menuClosing } = usePresence(menu);
  // Stays mounted across threads, so drop a menu that still names the previous one.
  const [menuThread, setMenuThread] = useState(bot.threadId);
  if (menuThread !== bot.threadId) {
    setMenuThread(bot.threadId);
    setMenu(null);
  }
  useEffect(() => preview ? undefined : endSelectMode, [bot.threadId, preview]);
  useEffect(() => {
    const onFind = (event: KeyboardEvent) => {
      if (findBlocked || preview) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && shortcutLetter(event, "find")) {
        if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
        event.preventDefault();
        find.openFind();
      }
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, [find.openFind, findBlocked, preview]);

  // only the active branch is rendered; forks stay reachable via ‹ › nav
  const accepted = state.acceptedSends[bot.threadId];
  const pending = state.pendingQueued[bot.threadId];
  const canonicalMessages = visibleMessages(bot);
  const startFlow = useStartFlow(bot.threadId);
  const landed = useLanded(bot.threadId);
  // Stream buffers belong to the canonical tail, never an optimistic send.
  const lastMessage = canonicalMessages.at(-1);
  const turn = useThreadTurn(bot.threadId, lastMessage?.id);
  const geminiKeyMode = signInEngine?.driverKind === "antigravityAgent" && state.config?.gemini?.chatAuth === "key";
  const keyCardInChat = geminiKeyMode && canonicalMessages.some((row) => isOpenCredentialRequest(row, "geminiApiKey", bot.id, false));
  const canSteer = engine?.capabilities?.queueing === true;
  const canSendNow = canSteer || engine?.capabilities?.interruptOnSend === true;
  const { messages, streamBefore: replyBefore } = useMemo(
    () => chatSendOrder(withAcceptedMessages(canonicalMessages, accepted, pending), queuedSendIds(accepted, pending, canSteer), turn.replyTurnId),
    [canonicalMessages, accepted, pending, canSteer, turn.replyTurnId],
  );
  // Another PC's answer waits on screen while a turn runs here: it keeps its place, and what landed since draws below it.
  const heldAt = turnHere ? turn.peerAt : undefined;
  const streamBefore = useMemo(() => ((heldAt === undefined ? undefined : messages.find((row) => row.at > heldAt)) ?? replyBefore), [heldAt, replyBefore, messages]);

  // Windowed transcript: only a tail of the thread mounts (screenshots make
  // full threads DOM-heavy). The boundary is anchored per bot+task; a
  // render-phase reset re-tails it on switch so the old thread's boundary
  // never flashes into the new one. Everything derived below (lastBotTextId,
  // lastUserMessage, working dots) stays computed from the FULL list.
  const transcriptKey = `${bot.id}:${bot.threadId}`;
  // an old jump shows its own window; the live pages below keep taking arrivals
  const jump = useJumpWindow(dispatch, transcriptKey, bot.threadId, bot.messages, bot.activeLeafId, state.olderPatches[bot.threadId], state.snapshots + state.pagesAhead, state.focusMessage);
  const shown = useMemo(() => (jump.messages ? chatSendOrder(jump.messages).messages : messages), [jump.messages, messages]);
  const runs = useMemo(() => paneWorkerRuns(messages, bot), [messages, bot.messages, bot.pageHead, bot.pageLines, bot.workerPermissions]);
  const sessionKey = runs.map((run) => run.sessionId).filter(Boolean).sort().join("\n");
  const labels = terminals ? panes?.map(pane => pane.label) : titles;
  const rowRuns = useMemo(() => jump.messages ? workerRuns(messages, [...(bot.workerPermissions ?? []), ...jump.messages]) : bot.pageHead ? heldWorkerRuns(messages, bot.workerPermissions) : runs, [jump.messages, messages, bot.workerPermissions, bot.pageHead, runs]);
  const observed = useLivePanes(bot.id, !preview && (runs.length > 0 || (!window.ogb?.terminal && rowRuns.length > 0) || !!labels?.length), paneLabelsKey(labels), sessionKey, dispatch, runs);
  const listedIds = useMemo(() => terminals ? new Set(panes?.map(pane => pane.sessionId)) : observed, [terminals, panes, observed]);
  const livePanes = useMemo(() => listedIds && openPanes(listedIds, rowRuns === runs ? runs : [...runs, ...rowRuns]), [listedIds, runs, rowRuns]);
  const activities = lastActivities.get(bot.id);
  const workers = useMemo(() => shownWorkers(runs, livePanes, activities), [runs, livePanes, activities]);
  const paneFace = useMemo(() => ({ bot: { name: bot.name, color: bot.color, mascotStyle: bot.mascotStyle, avatarUrl: bot.avatarUrl, avatarCrop: bot.avatarCrop } }), [bot.name, bot.color, bot.mascotStyle, bot.avatarUrl, bot.avatarCrop]);
  const paneLabels = useMemo(() => panes ? rosterLabels(panes) : lastLabels.get(bot.id), [panes, bot.id, observed]);
  const paneSource = { name: bot.name, runs: workers, livePanes, activities, paneLabels, waitForLive: livePanes === null && (window.ogb?.terminal != null || Boolean(bot.hasMore || bot.pageHead)), onOpenTerminalPane, onOpenTerminal, face: paneFace };
  const paneMap = listedFor(paneSource).some(({ state }) => activeWorker(state)) ? "live" : "idle";
  const paneWorkerTab = paneWorkers(paneSource);
  // The side pane opens on Media, which waits for the whole chat's list: ask once the page is idle, with no turn live and nothing typed, only when the button would open Media.
  useEffect(() => {
    if (preview || hidden || bot.busy || !window.requestIdleCallback) return;
    const box = composerInputRef.current;
    let idle: number | undefined;
    // the pick and the draft are read when idle, since neither re-renders this view
    const ask = () => {
      if (idle !== undefined || box?.value) return;
      idle = window.requestIdleCallback(() => {
        idle = undefined;
        if (!box?.value && paneLeadsToMedia(bot.threadId, paneMap, paneWorkerTab)) warmMedia(bot.threadId);
      });
    };
    ask();
    box?.addEventListener("input", ask);
    return () => {
      box?.removeEventListener("input", ask);
      if (idle !== undefined) window.cancelIdleCallback(idle);
    };
  }, [bot.threadId, bot.busy, preview, hidden, paneMap, paneWorkerTab]);
  const rowWorkers = useMemo(() => rowRuns === runs ? workers : shownWorkers(rowRuns, livePanes, activities), [rowRuns, runs, workers, livePanes, activities]);
  const skin = useSkin();
  const scene = sceneOf(skin);
  const sceneSend = useRef<(() => void) | null>(null);
  const terminal = isTerminalSkin(skin);
  const metered = !terminal && !preview && Boolean(shownEngine);
  // The usage bar mounts again with each chat's message box; without this its board would be read again too.
  useEffect(() => metered ? subscribeUsageBoard(() => {}) : undefined, [metered]);
  const showToolCalls = showToolCallsEnabled(state.config);
  // Count rows the way MessagesList draws them, or a long run of tool steps counts as one.
  const flatTools = isTerminalToolSkin(skin);
  const showActivities = showToolCalls || flatTools;
  const createWindow = useCallback((list: Message[], runs: typeof workers) => createEarlierWindow(list, {
    terminal: flatTools, workers: runs, renders: (message) => messageVisible(message, { showToolCalls, showActivities, transcript: list }),
  }), [flatTools, showToolCalls, showActivities]);
  const liveWindow = useMemo(() => createWindow(messages, rowWorkers), [createWindow, messages, rowWorkers]);
  const earlier = useMemo(() => shown === messages ? liveWindow : createWindow(shown, rowWorkers), [shown, messages, liveWindow, createWindow, rowWorkers]);
  const renders = liveWindow.renders;
  // `expanded`: scrollback the reader asked for, held until they follow the bottom again.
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
  const loadOlder = useOlderMessages(dispatch, bot.threadId, bot.messages[0]?.id, bot.hasMore, () => missingRow(bot.messages, bot.activeLeafId), bot);
  const revealOlder = useRef(false);
  const [follow, setFollow] = useState(true);
  const head = shown[0]?.id;
  // the newest rows answer the click; a tail too short to fill the view, or a jump to a row, mounts whole
  const [wholeTail, setWholeTail] = useState("");
  // used up or not: a landing dropped back to the newest rows loses the row it put in view
  const focusing = state.focusMessage?.threadId === bot.threadId;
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
  const { listed, queued } = useMemo(
    () => splitQueuedSends(windowedMessages, accepted, pending, canSteer),
    [canSteer, windowedMessages, accepted, pending],
  );
  const typedLines = useTypedLines(bot.threadId);
  const drawn = useMemo(
    () => jump.messages ? listed : withTypedRows(listed, typedLines, messages, startIndex > 0 || Boolean(bot.hasMore), laterCount > 0, bot.messages),
    [jump.messages, listed, typedLines, messages, startIndex, bot.hasMore, laterCount, bot.messages],
  );
  // busy-gated so an entry stranded by a server restart shows nothing
  const sendsNext = composerIsBusy(Boolean(bot.busy), accepted) || waitingAccepted(accepted).length > 0;

  const lastBotTextId = useMemo(
    () => messages.findLast((m) => m.role === "bot" && m.kind === "text" && !isVoiceLine(m) && isShownMessage(m) && m.quick?.state !== "answer")?.id,
    [messages],
  );

  // Scroll pinning: follow the bottom while the user hasn't scrolled away.
  // Follow breaks ONLY on an upward user gesture (wheel/touch), never on
  // scroll position checks — streamed content growth flickers "at bottom"
  // false for a frame, and breaking there kills follow permanently
  // (upstream-verified failure). Scrolling back to the end re-arms it.
  const followRef = useRef(true);
  const previousScrollTop = useRef(0);
  const touchY = useRef(0);
  useTranscriptHead({
    key: transcriptKey, shown, window: transcriptWindow, setWindow: setTranscriptWindow, startIndex, earlier,
    jump, follow, hasMore: !preview && Boolean(bot.hasMore), scrollRef, previousScrollTop, revealOlder,
  });
  // A finger pulling toward older rows; follow breaks only once the list scrolls up from its highest point, so a sideways swipe or a growing reply keeps it.
  const reaching = useRef(false);
  const touchTop = useRef(0);

  const setBottomFollow = useCallback((next: boolean) => {
    followRef.current = next;
    setFollow(next);
  }, []);
  // older rows mounting above a box mid-scroll would leave it short of view
  const [revealing, setRevealing] = useState(false);
  useEffect(() => onStopFollow(scrollRef.current, () => { setBottomFollow(false); setRevealing(true); }, () => setRevealing(false)), [setBottomFollow]);

  const edits = useEdits(bot.threadId, shown);
  // stable handler identities — MessagesList is memo'd on them
  const openEdit = useCallback((message: Message) => {
    void startEdit(bot.threadId, { ...message, sendId: pending?.find((entry) => entry.queueId === message.id)?.sendId });
  }, [bot.threadId, pending]);
  // An edit in a jump window forks off an old parent: back to the tail, paging until the parent lands.
  const [editJoin, setEditJoin] = useState<{ key: string; parentId: string } | null>(null);
  const joinFails = useRef(0);
  const [joinRetry, setJoinRetry] = useState(0);
  const { close: closeJump } = jump;
  const reopenNotice = useRef<() => void>(undefined);
  /** Retry and Edit: a message goes out once more. */
  const resend = useCallback((message: Omit<Extract<Action, { type: "editMessage" }>, "type">) => {
    reopenNotice.current?.();
    dispatch({ type: "editMessage", ...message });
  }, [dispatch]);
  // latest closure behind a stable identity: every row would re-render on each append otherwise
  const submitEditLatest = useRef((_messageId: string, _text: string, _pasted?: PasteSpan[]) => {});
  const editTakenLatest = useRef((_botId: string, _edited: Message | undefined) => {});
  editTakenLatest.current = (botId: string, edited: Message | undefined) => {
    if (botId !== bot.id || !edited) return;
    jump.cancel();
    setBottomFollow(true);
    setTranscriptWindow({ key: transcriptKey, start: tailWindowStart(messages.length, TRANSCRIPT_TAIL_SIZE, renders), end: null });
    if (edited.parentId) {
      joinFails.current = 0;
      setEditJoin({ key: transcriptKey, parentId: edited.parentId });
    }
  };
  submitEditLatest.current = (messageId, text, pasted) => {
    const edit = edits.get(messageId);
    const settle = edit && sendEdit(edit, text);
    if (!settle) return; // a double Enter can't fork twice
    const botId = bot.id;
    const edited = jump.messages?.find((message) => message.id === messageId);
    focusComposerOnSend(composerInputRef.current);
    resend({ botId, messageId, text, pasted, onSettled: (error) => {
      settle(!error);
      if (!error) editTakenLatest.current(botId, edited);
    } });
  };
  const submitEdit = useCallback((messageId: string, text: string, pasted?: PasteSpan[]) => submitEditLatest.current(messageId, text, pasted), []);
  const cancelEdit = useCallback((edit: EditDraft) => {
    if (edit.sending) dispatch({ type: "cancelEdit", botId: bot.id, messageId: edit.id });
    endEdit(edit);
    focusComposerOnSend(composerInputRef.current);
  }, [bot.id, dispatch]);
  const lastUserMessage = useMemo(
    () => canonicalMessages.findLast(wasTyped),
    [canonicalMessages],
  );
  // The selected leaf, or the prompt behind a long tool run, can sit on an
  // older page. Page back until the leaf lands; the prompt gets a few pages.
  const leafPaging = !preview && Boolean(bot.hasMore) && canonicalMessages.length === 0 && !jump.messages && !jump.pending;
  // Regenerate reruns the request its answer belongs to; a later send with no answer is not it.
  const answeredMessage = useMemo(() => turnRequest(canonicalMessages, lastBotTextId), [canonicalMessages, lastBotTextId]);
  const failedMessage = useMemo(() => turnRequest(canonicalMessages, lastMessage?.id), [canonicalMessages, lastMessage?.id]);
  const answerUnprompted = useMemo(
    () => answeredMessage === undefined && canonicalMessages.some((m) => m.id === lastBotTextId),
    [answeredMessage, canonicalMessages, lastBotTextId],
  );
  const promptPaging = !preview && Boolean(bot.hasMore) && Boolean(canonicalMessages[0]?.parentId) && (!lastUserMessage || answerUnprompted);
  const joinPaging = editJoin?.key === transcriptKey && Boolean(bot.hasMore) && !bot.messages.some((message) => message.id === editJoin.parentId);
  // another view's join is kept; it resumes when its conversation is shown again
  if (editJoin?.key === transcriptKey && !joinPaging) setEditJoin(null);
  const promptPages = useRef({ key: transcriptKey, cursors: new Set<string>() });
  const cursor = bot.messages[0]?.id;
  useEffect(() => {
    if (preview) return;
    if (leafPaging) {
      loadOlder();
      return;
    }
    if (joinPaging) {
      loadOlder(
        () => (joinFails.current = 0),
        () => {
          if (++joinFails.current < JOIN_TRIES) setTimeout(() => setJoinRetry((n) => n + 1), JOIN_RETRY_MS);
        },
      );
      return;
    }
    if (!promptPaging || !cursor) return;
    if (promptPages.current.key !== transcriptKey) promptPages.current = { key: transcriptKey, cursors: new Set() };
    const { cursors } = promptPages.current;
    if (!cursors.has(cursor) && cursors.size >= PROMPT_PAGES) return;
    cursors.add(cursor);
    loadOlder();
  }, [leafPaging, joinPaging, joinRetry, promptPaging, loadOlder, cursor, transcriptKey, preview]);

  // the refused line is saved with the chat, so the key form still docks on it after a restart
  const keyRefusedRow = geminiKeyMode && lastMessage?.tool?.signIn ? lastMessage.id : undefined;
  useEffect(() => { if (keyRefusedRow) void refreshInstances("passive"); }, [keyRefusedRow, refreshInstances]);
  const whatsNewAnchor = useWhatsNewAnchor();
  // Stage transitions (Preparing -> Waiting -> Reconnecting) swap presence
  // content while messages, buffers and busy stay put, so the pin watches it.
  const turnSignal = turn.signal;
  // a held send keeps Send now and Cancel wherever it draws
  const queuedActions = useCallback((queueId: string): MessageMenuTarget["queued"] => ({
    // Send now steers this chat's running turn; a preparing turn, or one in a room, has nothing to steer into.
    sendNow: turnSignal !== "preparing" && pending?.some((entry) => entry.queueId === queueId && entry.sendId && (entry.reason === "sync" || (canSendNow && turnSignal !== undefined)))
      ? () => dispatch({ type: "sendQueuedNow", botId: bot.id, threadId: bot.threadId, queueId })
      : undefined,
    cancel: () => dispatch({ type: "cancelQueued", botId: bot.id, threadId: bot.threadId, queueId }),
    // a line this window still holds has not reached the queue
    editable: pending?.some((entry) => entry.queueId === queueId),
  }), [bot.id, bot.threadId, canSendNow, dispatch, pending, turnSignal]);
  const toolInFlight = lastMessage?.kind === "activity" && lastMessage.tool?.ok === undefined;
  const phase = turnPhase({ signal: turn.signal, lastMessage, messages: canonicalMessages, streaming: turn.streaming, reasoning: turn.reasoning });
  const noReply = useNoReply(phase === "waiting" ? `${bot.threadId}:${turn.turnId}:${turn.heard}` : null, engine?.driverKind);
  const modelSwitch = useNoReplySwitch(bot, lastUserMessage?.id, turnSignal !== undefined);
  const activityLabel = turnStageLabel(
    phase,
    liveActivityLabel(lastMessage, showActivities, bot.activity === "no-signal"),
    busyRetryLabel(lastMessage),
    noReply?.label,
  );
  const waiting = modelSwitch.active || (!turn.ended || turn.peerAt !== undefined) && turnPresenceWaiting({
    busy: turnHere,
    turnActive: turnSignal !== undefined,
    activity: bot.activity,
    lastMessage,
    accepted: state.acceptedSends[bot.threadId],
  });
  const streamingMessage = useMemo<Message | null>(() => (waiting || turn.ended || !bot.busy) && turn.replying ? {
    id: `stream:${bot.threadId}:${lastMessage?.id ?? ""}`,
    parentId: lastMessage?.id,
    role: "bot",
    kind: "text",
    text: "",
    at: lastMessage?.at ?? 0,
    placeholder: true,
    stopped: turn.cached && turn.ended && state.hydrated ? true : undefined,
  } : null, [waiting, turn.ended, bot.busy, turn.replying, turn.cached, state.hydrated, bot.threadId, lastMessage?.id, lastMessage?.at]);
  const liveTail = laterCount === 0 && !jump.messages;
  // a held answer that belongs above the mounted rows shows once those are loaded
  const aboveWindow = heldAt !== undefined && startIndex > 0 && streamBefore !== undefined && messages.indexOf(streamBefore) <= startIndex;
  const listedStreaming = liveTail && !aboveWindow ? streamingMessage : null;

  // Docks under reply text while it streams, and fades there at turn end.
  // A live dock after the buffer clears would sit on that reply's time.
  let tail: Message | null = listedStreaming;
  for (let i = listed.length - 1; liveTail && !tail && i >= 0; i--) {
    if (messageVisible(listed[i], { showToolCalls, showActivities, transcript: messages })) tail = listed[i];
  }
  const tailSlot = tail?.role === "bot" && tail.kind === "text" && !isVoiceLine(tail) ? replySlot(bot.threadId, tail, shown) : null;
  const docked = useReplyDock(listedStreaming && waiting && turn.peerAt === undefined ? tailSlot : null, tailSlot, waiting);
  const dockSlot = docked?.slot;
  const dockLive = docked?.live ?? false;
  const dock = useMemo<ReplyDock | null>(() => dockSlot ? {
    slot: dockSlot,
    live: dockLive,
    driverKind: shownEngine?.driverKind,
    label: activityLabel,
    since: noReply ? undefined : since,
    quiet: noReply?.quiet,
    wrap: Boolean(noReply),
    onSwitch: noReply && !modelSwitch.active ? modelSwitch.open : undefined,
    avatar: (
      <BotAvatar
        bot={bot}
        state={toolInFlight ? "working" : "thinking"}
        size={24}
        forward={false}
        lookAround={1}
        trackPointer={false}
      />
    ),
  } : null, [dockSlot, dockLive, shownEngine?.driverKind, activityLabel, since, bot, toolInFlight, noReply, modelSwitch.active, modelSwitch.open]);

  // rerun = fork a user message with the same text — reuses the
  // existing branch machinery, so the old answer stays reachable via ‹ ›
  const rerun = useCallback((message: Message | null | undefined) => {
    if (message?.text && !bot.busy) {
      resend({ botId: bot.id, messageId: message.id, text: message.text });
    }
  }, [bot.busy, bot.id, resend]);
  const regenerate = useCallback(() => rerun(answeredMessage), [rerun, answeredMessage]);
  const retryLast = useCallback(() => {
    if (failedMessage?.text && !bot.busy && !lastMessage?.tool?.folder) trackButton("retry", failedMessage.sendId ?? failedMessage.id);
    rerun(failedMessage);
  }, [rerun, failedMessage, bot.busy, lastMessage?.tool?.folder]);
  const notice = useChatNotice({
    bot, state, last: lastMessage, question: lastUserMessage, engine: signInEngine, showSignIn: Boolean(showSignIn) && !noAi && startFlow?.asks !== "sign-in",
    keyMode: geminiKeyMode, paused: chatCovered || preview || sendsNext || modelSwitch.active || turnSignal === "started" || turnSignal === "retrying", onRetry: failedMessage ? retryLast : undefined,
  });
  reopenNotice.current = notice.reopen;

  const wakeRuns = useMemo(() => unseenRunsInChat(state.routineRuns, bot.threadId).filter((run) => run.wakeChat),
    [state.routineRuns, bot.threadId]);
  const wakeTargets = useMemo(() => wakeRuns.flatMap((run) => {
    const messageId = wakeReplyId(run, shown);
    return messageId ? [{ runId: run.id, messageId }] : [];
  }), [wakeRuns, shown]);

  useEffect(() => setBottomFollow(true), [transcriptKey, setBottomFollow]);

  // A focus target may sit hundreds of rows before the mounted tail. Fit the
  // window to it first; useFocusMessage scrolls and flashes only once React
  // has committed that window, never in the layout it replaces.
  const appliedFocus = useRef<number | null>(null);
  const [focusWindowNonce, setFocusWindowNonce] = useState<number | null>(null);
  const requestedFocus = useRef<number | null>(null);
  const { open: openJump } = jump;
  useEffect(() => {
    const focus = state.focusMessage;
    if (preview || !focus || focus.consumed || focus.threadId !== bot.threadId || appliedFocus.current === focus.nonce) return;
    const liveIndex = messages.findIndex((message) => message.id === focus.messageId);
    const list = liveIndex >= 0 ? messages : shown;
    const targetIndex = liveIndex >= 0 ? liveIndex : shown.findIndex((message) => message.id === focus.messageId);
    // older than every loaded page: fetch one window around it
    if (targetIndex < 0) {
      if (bot.hasMore && requestedFocus.current !== focus.nonce) {
        requestedFocus.current = focus.nonce;
        openJump(focus.messageId, focus.nonce);
      }
      return;
    }
    appliedFocus.current = focus.nonce;
    if (liveIndex >= 0) closeJump();
    const listRenders = list === messages ? renders : earlier.renders;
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
  }, [bot.threadId, bot.hasMore, closeJump, endIndex, messages, openJump, setBottomFollow, renders, earlier, shown, startIndex, state.focusMessage, transcriptKey, transcriptWindow.end, preview]);
  const focusPaging =
    Boolean(bot.hasMore) &&
    state.focusMessage?.threadId === bot.threadId &&
    !shown.some((message) => message.id === state.focusMessage?.messageId);
  useFocusMessage(bot.threadId, !preview && shown.length > 0 && !focusPaging && focusWindowNonce === state.focusMessage?.nonce);
  const chatOnScreen = !hidden && !preview && state.selectedId === bot.id && !covered;
  useEffect(() => {
    const pane = scrollRef.current;
    if (!pane || !chatOnScreen || !wakeTargets.length) return;
    const rows = wakeTargets.map(({ runId, messageId }) =>
      ({ runId, row: pane.querySelector(`[data-mid="${CSS.escape(messageId)}"]`)?.lastElementChild }));
    const settle = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const viewport = pane.getBoundingClientRect();
      for (const { runId, row } of rows) {
        // a chat opens at its newest message, so a reply above that was opened along with it
        if (followRef.current && viewport.height) {
          dispatch({ type: "markRoutineRunSeen", runId });
          continue;
        }
        const box = row?.getBoundingClientRect();
        if (box?.height && box.bottom > viewport.top && box.top < viewport.bottom) {
          dispatch({ type: "markRoutineRunSeen", runId });
        }
      }
    };
    const observer = new IntersectionObserver(settle, { root: pane });
    if (contentRef.current) observer.observe(contentRef.current);
    for (const { row } of rows) if (row) observer.observe(row);
    window.addEventListener("focus", settle);
    document.addEventListener("visibilitychange", settle);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", settle);
      document.removeEventListener("visibilitychange", settle);
    };
  }, [chatOnScreen, dispatch, wakeTargets, windowedMessages]);
  const newestId = lastMessage?.id;
  const seenNewest = useRef(newestId);
  useEffect(() => {
    const landed = seenNewest.current !== newestId;
    seenNewest.current = newestId;
    // a finger back at the end still holds the chat: a phone lets older rows go only with the pin a new line brings
    if (phone && (!landed || underFinger(scrollRef.current))) return;
    if (!follow || jump.messages || followedWindow(transcriptWindow, messages.length, followSize, renders) === transcriptWindow) return;
    setTranscriptWindow((w) => followedWindow(w, messages.length, followSize, renders));
  }, [follow, phone, newestId, jump.messages, messages.length, renders, transcriptWindow, followSize]);
  // A plain tail holds at least the newest window of visible rows. Shifting it
  // for an auto-paged older page would leave a tool-heavy tail nearly blank.
  const tailStart = useMemo(() => tailWindowStart(messages.length, tailSize, renders), [messages.length, renders, tailSize]);
  const [newestBelow, setNewestBelow] = useState(false);
  const latestShown = Boolean(jump.messages || laterCount > 0 || (!follow && newestBelow));
  const composerDock = useComposerDockPad(composerDockRef, latestShown);

  // deps track the FULL messages.length, so expanding the window (which only
  // changes windowedMessages) can never re-trigger this bottom scrollTo.
  // `follow` is intentionally omitted: flipping it true used to yank the
  // viewport to the end. Re-pinning only arms future content; Jump to latest
  // and this effect on new rows do the scrolling. The one exception is the
  // user's own send, which re-anchors via onSend even from scrollback.
  const pinFrame = useRef(0);
  const previousPage = useRef({ length: messages.length, last: lastMessage?.id });
  const wasLive = useRef<string | null | undefined>(undefined);
  const stopping = useRef(false);
  const pinBottom = useCallback(() => {
    cancelAnimationFrame(pinFrame.current);
    pinFrame.current = 0;
    const el = scrollRef.current;
    if (!el || !followRef.current) return;
    if (stopping.current || contentRef.current?.querySelector("[data-start-card]")) return;
    previousScrollTop.current = scrollToFollowBottom(el);
  }, []);
  useLayoutEffect(() => {
    // A replacement page must be at the bottom before paint. Single arrivals share one layout per frame.
    const previous = previousPage.current;
    const replaced = previous.last !== lastMessage?.id && messages.length !== previous.length + 1;
    previousPage.current = { length: messages.length, last: lastMessage?.id };
    stopping.current = Boolean(listedStreaming && !bot.busy && readStore().stoppingBots[bot.id]);
    if (!replaced && lastMessage?.stopped && wasLive.current === previous.last) settleInPlace(scrollRef.current);
    if (replaced || transcriptWindow.size !== undefined) pinBottom();
    else if (!pinFrame.current) pinFrame.current = requestAnimationFrame(pinBottom);
  }, [bot.id, bot.threadId, pinBottom, windowSize, transcriptWindow.size, startIndex, messages.length, lastMessage?.id, bot.busy, composerDock.pad]);
  useLayoutEffect(() => { wasLive.current = listedStreaming?.parentId; });
  useEffect(() => () => cancelAnimationFrame(pinFrame.current), []);

  // Late layout, images and viewport changes fire no scroll event, so the pill and fill read geometry here too.
  const [underfilled, setUnderfilled] = useState(false);
  const [tall, setTall] = useState(false);
  const measure = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setNewestBelow(newestBelowView(el) && (!contentRef.current || newestBelowView(el, spaceAfterNewestRow(contentRef.current))));
    setUnderfilled(transcriptUnderfilled(el));
    setTall(el.scrollHeight > el.clientHeight * 3);
  }, []);
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      pinBottom();
      if (scrollRef.current) holdUnderStrip(scrollRef.current, !followRef.current);
      // rows settling above the reader move the scroll too; only the reader's own move can reach the end
      if (scrollRef.current) previousScrollTop.current = scrollRef.current.scrollTop;
      measure();
    });
    observer.observe(content);
    // a growing composer shrinks the viewport; re-pin before paint
    if (scrollRef.current) observer.observe(scrollRef.current);
    return () => observer.disconnect();
    // a new observer for each chat: one that stays is silent when the next chat is exactly as tall
  }, [measure, pinBottom, transcriptKey]);

  // A plain tail too short to scroll pages older rows in until it fills or the thread runs out.
  // A widening window still to commit is not short of rows.
  // Keep the small window on promotion; grow cached rows only when they cannot fill the viewport.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!peekSettled || windowSize >= TRANSCRIPT_WINDOW_SIZE || !el?.clientHeight || !startIndex || !transcriptUnderfilled(el) || jump.messages || transcriptWindow.expanded || transcriptWindow.end !== null) return;
    const size = Math.min(TRANSCRIPT_WINDOW_SIZE, windowSize * 2);
    setTranscriptWindow((w) => ({ ...w, size, start: tailWindowStart(messages.length, size, renders) }));
  }, [peekSettled, windowSize, startIndex, messages.length, renders, jump.messages, transcriptWindow, underfilled]);
  const fillPaging =
    Boolean(bot.hasMore) && !jump.messages && !jump.pending && transcriptWindow.end === null && !transcriptWindow.expanded && transcriptWindow.start <= tailStart && (windowSize >= TRANSCRIPT_WINDOW_SIZE || startIndex === 0);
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
    key: transcriptKey, shown, startIndex, hasMore: hiddenCount > 0 || Boolean(jump.messages ? jump.hasMore : bot.hasMore),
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
  const followWheel = (deltaY: number) => {
    if (deltaY < 0) breakFollow();
    else {
      advanceLater(deltaY > 0);
      resumeFollow(atEnd());
    }
  };
  // Long enough to need the timeline: three screens, or rows outside the mounted window.
  const railShown = tall || hiddenCount > 0 || Boolean(bot.hasMore) || Boolean(jump.messages);
  const keepGoing = keepGoingMarkState(bot);
  const keepGoingLabel = keepGoing ? t(keepGoing === "on" ? "bot.keepGoingOnMarkHint" : "bot.keepGoingPausedMarkHint") : undefined;
  const keepGoingIgnite = useKeepGoingIgnite(bot.id, keepGoing);
  const keepGoingAccent = useBotModel(bot)?.accent;
  const arcadeBanner = !preview && isArcadeSkin(skin);
  const arcadeBackdrop = arcadeBanner && (Boolean(bot.hasMore || streamingMessage) || !shown.every(shouldHideOnboardingCard));

  return (
    <MediaViewerProvider threadId={bot.threadId} messages={shown}>
    <ChatBusyContext.Provider value={bot.busy && !turnHere ? "elsewhere" : Boolean(bot.busy)}>
    <main data-scene={scene} className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      {scene && <ChatScene scene={scene} skin={skin} working={waiting} threadId={bot.threadId} hidden={hidden} sendRef={sceneSend} />}
      {/* Call mode covers the thread while the bot is on the line */}
      {!onLiveCall && <CallOverlay bot={bot} />}
      {/* Header */}
      <div
        className={cn(
          // @container so the chips on the right can fold to icon bubbles
          // when the column is narrow (side panel open, small window)
          // py-1.5 below md: the 48px avatar row is the tallest of these headers,
          // so it needs the tighter padding to land on the shared 60px row.
          "@container/chathead flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-5 py-3 max-md:flex-nowrap max-md:py-1.5",
          // Room for the drawer button, which overlays this corner below md.
          sidebarOnRight ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT,
        )}
      >
        <div ref={phoneClusterRef} className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden rounded-lg px-1.5 py-1 md:min-w-13 max-md:flex-[0_1000_auto]">
          <button
            data-orbit-chat-focus-fallback=""
            onClick={() => dispatch({ type: "toggleSettings", open: true })}
            className="flex size-10 shrink-0 items-center justify-center rounded-lg hover:bg-raised cursor-pointer"
            title={t("chat.avatarTip")}
            aria-label={t("chat.avatarTip")}
          >
            <BotAvatar
              bot={bot}
              state={stateForBot({ ...bot, messages })}
              size={28}
              motion={mascotMotion?.kind ?? "none"}
              motionKey={mascotMotion?.nonce ?? 0}
            />
          </button>
          <button
            ref={phoneNameRef}
            type="button"
            onClick={() => dispatch({ type: "toggleSettings", open: true })}
            className="min-w-0 shrink truncate text-left text-[15px] font-semibold text-ink md:hidden"
            title={t("chat.openProfile", { name: bot.name })}
            aria-label={t("chat.openProfile", { name: bot.name })}
          >
            {bot.name}
          </button>
          <div className="min-w-0 flex-1 overflow-hidden max-md:hidden">
            <RenameTitle
              botId={bot.id}
              value={bot.name}
              onCommit={(name) => dispatch({ type: "updateBot", botId: bot.id, patch: { name } })}
              onActivate={() => dispatch({ type: "toggleSettings", open: true })}
              className="truncate text-[15px] font-semibold text-ink"
              inputClassName="max-w-[220px] rounded bg-inset px-1.5 py-0.5 text-[15px] font-semibold"
            />
          </div>
          <DeviceTag />
          {bot.chiefOfStaff && (
            <span
              role="img"
              className="shrink-0 text-accent"
              title={t("chrome.chiefOfStaff")}
              aria-label={t("chrome.chiefOfStaff")}
            >
              <Crown size={14} aria-hidden="true" />
            </span>
          )}
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2 max-md:min-w-0 max-md:shrink max-md:flex-nowrap">
          <ChatPeekPart part="controls">
          {keepGoing && (
            <button
              type="button"
              data-chat-keep-going={keepGoing}
              onClick={() => dispatch({ type: "toggleSettings", open: true, keepGoing: true })}
              aria-label={keepGoingLabel}
              title={keepGoingLabel}
              className="shrink-0 rounded-md p-2 hover:bg-control"
            >
              <KeepGoingMark
                state={keepGoing}
                size={14}
                accent={keepGoingAccent}
                surface="header"
                burstKey={keepGoingIgnite.burstKey}
                onBurstDone={keepGoingIgnite.clearBurst}
              />
            </button>
          )}
          <VerifyWatchIcon messages={messages} threadId={bot.threadId} />
          {showChatHeaderFind() && (
          <button
            onClick={() => find.toggleFind()}
            aria-label={t("chat.findInConversation")}
            aria-pressed={findOpen}
            className={cn(
              "rounded-md p-1.5 hover:bg-control max-md:hidden",
              findOpen ? "text-accent" : "text-ink-secondary hover:text-ink",
            )}
            title={t("chat.findInConversation")}
          >
            <Search size={18} />
          </button>
          )}
          <ModelPicker bot={bot} className="max-md:min-w-0" switchControl={modelSwitch.pickerRef} onSwitching={modelSwitch.onSwitching} onRerunSettled={modelSwitch.onRerunSettled} />

          <ShowPaneButton threadId={bot.threadId} map={paneMap} workers={paneSource} />
          </ChatPeekPart>
        </div>
      </div>

      {!preview && <PlayBar />}
      {findOpen && (
        <ChatFindBar
          key={find.findSeed?.nonce ?? "browse"}
          threadId={bot.threadId}
          initialQuery={find.findSeed?.query ?? ""}
          initialMessageId={find.findSeed?.messageId ?? null}
          onClose={find.closeFind}
        />
      )}

      <AppErrorBanner />

      <ReconnectingCue />

      {runReturn && (
        <div className="w-full px-5">
          <div
            role="status"
            className="mb-2 flex items-center gap-2 rounded-lg border border-accent/25 bg-accent/[0.07] px-3 py-1.5"
          >
            {"notes" in runReturn ? <NotebookPen size={13} className="shrink-0 text-accent" /> : <Clock size={13} className="shrink-0 text-accent" />}
            <p className="min-w-0 flex-1 truncate text-[12.5px] text-ink">
              {t("notes" in runReturn ? "chat.notesFromThread" : "chat.routineRunThread", { name: runReturn.name })}
            </p>
            {(runReturn.group || runReturn.botThreadId) && (
              <button
                type="button"
                onClick={() => {
                  // a live run holds the bot on its thread; the room needs no bot switch
                  if (runReturn.botThreadId && !(runReturn.group && runReturn.live)) {
                    dispatch({ type: "switchTask", botId: bot.id, threadId: runReturn.botThreadId });
                  }
                  if (runReturn.group) {
                    const group = readStore().groups.find((candidate) => candidate.id === runReturn.group?.id);
                    dispatch({ type: "select", id: runReturn.group.id });
                    if (group && group.threadId !== runReturn.group.threadId) {
                      dispatch({ type: "switchGroupTask", groupId: runReturn.group.id, threadId: runReturn.group.threadId });
                    }
                  }
                }}
                className={cn(CARD_BUTTON, "shrink-0 px-2 py-1 text-[12px] font-medium text-accent hover:bg-accent/10")}
              >
                {t("chat.backToChat")}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Pinned message banner */}
      <PinnedBanner
        bot={bot}
        pinnedId={bot.pinnedMessageId}
        messages={messages}
        drawn={drawn}
        onJump={(messageId) =>
          dispatch({ type: "focusMessage", threadId: bot.threadId, messageId })
        }
        onUnpin={() =>
          dispatch({ type: "updateBot", botId: bot.id, patch: { pinnedMessageId: "" } })
        }
      />

      {showToolCallsEnabled(state.config) && <TaskTimeline messages={messages} busy={bot.busy ?? false} />}

      {/* Overlay chrome + composer stack in-flow so 600x480 cannot cover chat. */}
      <div data-arcade-banner={arcadeBanner || undefined} data-arcade-backdrop={arcadeBackdrop || undefined} className="relative flex min-h-0 flex-1 flex-col">
      {arcadeBanner && (
        <PromptBanner key={transcriptKey} transcriptKey={`chat:${transcriptKey}`} cell={phone ? 12 : 14} backdrop={arcadeBackdrop} intro={arcadeBackdrop ? null : emptyIntro} working={waiting && !hidden} />
      )}
      {/* isolate: the rows' own z-indices (action bars are z-20) stay under the timeline card */}
      <div
        ref={scrollRef}
        data-orbit-transcript
        data-compact-transcript={compactWindow && transcriptWindow.size !== undefined && !transcriptWindow.expanded || undefined}
        data-rail-bar={railShown || undefined}
        className="isolate min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
        style={{ overflowAnchor: follow ? "none" : "auto" }}
        onKeyDown={(e) => { if (!preview && keyLeavesBottom(e)) breakFollow(); }}
        onWheel={(e) => {
          if (e.deltaY >= 0 || wheelLeavesBottom(e.currentTarget, e.nativeEvent)) followWheel(e.deltaY);
        }}
        onTouchStart={(e) => {
          holdFollowForTouch(e.currentTarget, e.nativeEvent, (waited) => { if (waited) pinBottom(); });
          touchY.current = e.touches[0]?.clientY ?? 0;
          reaching.current = false;
          touchTop.current = scrollRef.current?.scrollTop ?? 0;
        }}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY ?? 0;
          const turn = y - touchY.current;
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
          if (isBottomFollowScroll(e.nativeEvent) && followRef.current) return;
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
          if (focusComposerBlocked || findOpen) return;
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
        <div
          ref={contentRef}
          className={cn("flex w-full flex-col gap-3 px-5", CHAT_COLUMN_CLASS)}
          // staged rows land oldest first and the window grows once they settle, so painting them sooner shows the peek away from its bottom
          style={{ paddingBottom: TRANSCRIPT_GAP, visibility: peekSettled ? undefined : "hidden" }}
          role="log"
          aria-live="polite"
          aria-label={t("chat.conversationAria", { name: bot.name })}
        >
          {(hiddenCount > 0 || (jump.messages ? jump.hasMore : bot.hasMore)) && (!preview || messages.length > 0) && (
            <div ref={olderRow} className="flex justify-center pt-2">
              <button
                onClick={showEarlier}
                className={cn(CARD_BUTTON, "border border-hairline/40 bg-panel px-3 py-1 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink")}
              >
                {t("room.showOlder")}
              </button>
            </div>
          )}
          <MessagesList
            key={transcriptKey}
            bot={bot}
            messages={drawn}
            transcript={shown}
            edits={edits}
            lastBotTextId={lastBotTextId}
            canonicalLastMessageId={lastMessage?.id}
            lastTurnInstanceId={lastUserMessage?.turnModel?.instanceId}
            noticeRow={notice.row}
            rejectedSignIn={notice.rejected}
            streamingMessage={listedStreaming}
            streamBefore={streamBefore}
            dock={dock}
            canRetryLast={!bot.busy && Boolean(lastMessage?.tool?.folder ? lastUserMessage : failedMessage)}
            engine={signInEngine ?? engine}
            onStartEdit={openEdit}
            onCancelEdit={cancelEdit}
            onSubmitEdit={submitEdit}
            onRegenerate={answeredMessage ? regenerate : undefined}
            onRetryLast={retryLast}
            onReply={selectReply}
            onMessageMenu={setMenu}
            onOpenTerminalPane={onOpenTerminalPane}
            workers={rowWorkers}
            livePanes={livePanes}
            onCall={onLiveCall}
            queuedActions={queuedActions}
            hidden={hidden}
            covered={chatCovered}
            emptyIntroRef={arcadeBanner && !arcadeBackdrop ? setEmptyIntro : undefined}
          />
          {KeepPhone && !preview && !hidden && liveTail && tail && <KeepPhone bot={bot} answer={tail} streaming={Boolean(listedStreaming)} />}
          {!whatsNewAnchor && <WhatsNewSlot hidden={hidden} last={lastMessage?.id} thread={bot.threadId} />}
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
          {provisioning && (!preview || messages.length > 0) && (
            <div className="flex justify-start">
              <div className="flex items-center gap-2 border border-transparent px-3 py-1.5 text-[13px] text-ink-secondary">
                <Loader2 size={13} className="animate-spin" />
                Setting up this bot's computer…
              </div>
            </div>
          )}
          {queued.map((m, index) => (
            <div key={m.sendId ?? m.id} className="contents" data-mid={m.id}>
              <Bubble
                {...bubbleBot(bot)}
                {...versionProps(bot.messages, m)}
                pinned={bot.pinnedMessageId === m.id}
                message={m}
                editing={edits.get(m.id) ?? false}
                isLastBotText={false}
                sendsNext={sendsNext && index === 0}
                queuedModel={queuedModelLabel(m.turnModel, shownModelSelection(bot), state.instances, t)}
                sendsAfterSync={pending?.some((entry) => entry.queueId === m.id && entry.reason === "sync")}
                queuedActions={queuedActions(m.id)}
                onStartEdit={openEdit}
                onCancelEdit={cancelEdit}
                onSubmitEdit={submitEdit}
                onReply={selectReply}
                onMessageMenu={setMenu}
              />
            </div>
          ))}
          {/* Keyed by thread: the exit fade must not linger into the next transcript. */}
          <TurnPresence
            key={bot.threadId}
            driverKind={shownEngine?.driverKind}
            avatar={
              <BotAvatar
                bot={bot}
                state={toolInFlight ? "working" : "thinking"}
                size={36}
                forward={false}
                lookAround={1}
                trackPointer={false}
              />
            }
            visible={waiting && !jump.messages && !dockLive && (!preview || messages.length > 0)}
            docked={dockLive}
            label={activityLabel}
            instant={phase === "responding"}
            quiet={noReply?.quiet}
            wrap={Boolean(noReply)}
            onSwitch={noReply && !modelSwitch.active ? modelSwitch.open : undefined}
            since={noReply ? undefined : since}
          />
        </div>
      </div>

      <TurnRail
        threadId={bot.threadId}
        messages={canonicalMessages}
        scrollRef={scrollRef}
        following={follow}
        enabled={railShown}
        latestShown={latestShown}
        onJump={(messageId) => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId })}
        onLatest={jumpToLatest}
        onWheel={followWheel}
      />

      {shownMenu?.kind === "message" ? (
        <MessageMenu key={`${shownMenu.x},${shownMenu.y}`} x={shownMenu.x} y={shownMenu.y} opener={shownMenu.opener} target={shownMenu.target} closing={menuClosing} onReply={selectReply} onPin={togglePin} onReact={(emoji) => dispatch({ type: "toggleReaction", threadId: shownMenu.target.threadId, messageId: shownMenu.target.message.id, emoji, message: shownMenu.target.message })} onClose={() => setMenu(null)} />
      ) : shownMenu ? (
        <SelectionMenu key={`${shownMenu.x},${shownMenu.y}`} x={shownMenu.x} y={shownMenu.y} opener={shownMenu.opener} text={shownMenu.text} closing={menuClosing} onClose={() => setMenu(null)} />
      ) : null}

      {/* Reading scrollback — one tap back to the end, streaming or not */}
      {latestShown && (
        <JumpToLatest bottom={composerDock.height} onJump={jumpToLatest} />
      )}

      {/* Keyed by task: each conversation keeps its own draft and a failed
          request can restore the old task without spilling into the newly
          selected one. ArrowUp-to-edit stays gated on busy because editing
          rewinds the thread, which a live turn forbids (the server 409s it). */}
      <div ref={composerDockRef} className={cn("relative z-[2] w-full shrink-0", CHAT_COLUMN_CLASS)}>
        <ChatPeekPart part="composer">
        {calls.bar}
        {!preview && <CallWidgetSlot className="px-3 pb-2 md:hidden" />}
        {notice.bar}
        <DockCard open={Boolean(geminiKeyMode && !bot.busy && (showSignIn || keyRefusedRow) && !lastMessage?.tool?.setup && !keyCardInChat)}>
          <div className="px-5 pb-2"><GeminiKeyCard onSaved={keyRefusedRow && failedMessage ? () => rerun(failedMessage) : undefined} /></div>
        </DockCard>
        <TaskRecoveryCard
          key={`${bot.id}:${activeTask?.threadId ?? bot.threadId}`}
          bot={bot}
          packet={activeTask?.taskState}
          busy={modelSwitch.active || bot.busy}
          turns={activeTask?.usage?.turns ?? 0}
        />
        {startFlow && !landed && !preview && !bot.hidden && (
          <StartBar threadId={bot.threadId} flow={startFlow} botId={bot.id} rows={messages} />
        )}
        <Composer
          key={bot.threadId}
          bot={bot}
          needsPlan={noAi ? (text) => text !== undefined && pressStart(bot.threadId, { text }) : needsPlan ? () => notice.reopen?.() : undefined}
          composerRef={composerInputRef}
          meters={!terminal && !noAi && (
            <ChatPlanMeters
              identity={`${bot.id}:${bot.threadId}:${shownEngine?.accountOf ?? shownEngine?.instanceId}`}
              hidden={hidden || preview}
              instanceId={shownEngine?.instanceId}
              windows={shownEngine?.rateLimits?.windows}
              poolWindows={shownEngine?.rateLimits?.poolWindows}
              model={shownModelSelection(bot).model}
              driverKind={shownEngine?.driverKind}
              observedAt={shownEngine?.rateLimits?.observedAt}
              onOpenUsage={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage" })}
            />
          )}
          onSend={() => {
            jumpToLatest();
            notice.reopen?.();
            sceneSend.current?.();
          }}
          focusBlocked={focusComposerBlocked || preview}
          replyTo={replyTo}
          onClearReply={clearReply}
          onConsumeReply={consumeReply}
          onRestoreReply={restoreReply}
          onEditLast={lastUserMessage && (!bot.busy || turnHere) ? () => startEdit(bot.threadId, lastUserMessage, edits.get(lastUserMessage.id)) : undefined}
          {...calls.composer}
        />
        {terminal && <TermStatusLine bot={bot} engine={engine} hidden={hidden || preview} cwd={activeTask?.cwd === undefined ? bot.cwd : activeTask.cwd} />}
        </ChatPeekPart>
      </div>
      </div>

    </main>
    </ChatBusyContext.Provider>
    </MediaViewerProvider>
  );
});
