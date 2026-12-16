import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, Clock, Copy, MessageSquareReply, Pencil, RefreshCw, Webhook } from "lucide-react";
import { useOptionalStoreDispatch, useStoreDispatch, formatDateTime, formatTime, type Bot, type Message } from "@/state/store";
import { DockedPresence, MessageBoundary, useDockFade, type ReplyDock } from "./TurnPresence";
import { CallMark } from "./CallCard";
import { ChatMarkdown } from "./ChatMarkdown";
import { LinkedText } from "./LinkedText";
import { ReplyQuote } from "./ReplyQuote";
import { AttachedImageGallery } from "./AttachmentPreview";
import { FileAttachmentRows } from "./FileAttachmentRow";
import { ComposerAttachments } from "./ComposerAttachments";
import { actionBounds, ReactionBar, ReactionChips } from "./Reactions";
import { messageMenuProps, type MessageMenuRequest, type MessageMenuTarget } from "./MessageMenu";
import { cn } from "@/lib/cn";
import { useThreadMessage } from "@/lib/message-pages";
import { detectChatOptions } from "@/lib/chat-options";
import { ChatOptionChips } from "./ChatOptionChips";
import { PeerMessageBody } from "./PeerMessage";
import { FOLD_FADE, FoldClip, FoldToggle } from "./FoldClip";
import { webhookMessageView } from "@/lib/webhook-message";
import { editedMessageText, sentAttachments, splitAttachedImages } from "@/lib/composer-attachments";
import { placeTooltip } from "@/lib/tooltip-position";
import { PLAIN_TOOLTIP_CLASS } from "@/lib/tooltips";
import { localeTag, useI18n } from "@/lib/i18n";
import { shownAnswer } from "@/lib/open-question";
import { composerEnterIntent } from "@/lib/composer-enter";

/** Long user messages collapse behind a fade so pasted walls of text don't
 * bury the conversation; bots get full markdown. */
const USER_COLLAPSE_CHARS = 600;
const USER_COLLAPSE_LINES = 8;
export const USER_FOLD_CLASS = `max-h-40 overflow-hidden ${FOLD_FADE}`;
export { FoldToggle };

export function userTextFolds(text: string): boolean {
  return text.length > USER_COLLAPSE_CHARS || text.split("\n").length > USER_COLLAPSE_LINES;
}

export function bubbleBodyClass(user: boolean, actions = true) {
  return cn("relative w-fit max-w-[min(42rem,78%)]", actions && "pb-8", !user && "max-sm:max-w-full!");
}

export function bubbleContentClass(side: "user" | "bot" | "peer", webhook = false) {
  return cn(
    "w-fit max-w-full rounded-2xl text-[15px] leading-relaxed break-words text-ink",
    webhook
      ? "overflow-hidden border border-accent/25 bg-card shadow-[0_10px_30px_rgba(0,0,0,0.18)]"
      : ["px-4 py-2.5", side === "user" ? "bg-bubble-user" : "bg-card", side !== "bot" && "whitespace-pre-wrap"],
  );
}

type CopyProps = {
  onCopy?: () => Promise<boolean | "delegated">;
  nativeCopied?: boolean;
};

/** Hover/focus-revealed copy control shared by user + bot bubbles. */
export function CopyButton({ text, className, onCopy, nativeCopied }: CopyProps & { text: string; className?: string }) {
  const { t } = useI18n();
  const dispatch = useOptionalStoreDispatch();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    let success = false;
    try {
      if (onCopy) {
        const result = await onCopy();
        if (result === "delegated") return;
        success = result;
      } else {
        await navigator.clipboard.writeText(text);
        success = true;
      }
    } catch {
      // A rejected write and a refused fallback share the same error.
    }
    if (!success) {
      setCopied(false);
      dispatch?.({ type: "error", message: t("chat.copyFailed") });
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  return (
    <button
      onClick={() => void copy()}
      aria-label={t("chat.copyMessage")}
      title={t("chat.copyMessage")}
      className={cn(
        "rounded-md p-1.5 text-ink-secondary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100",
        className,
      )}
    >
      {copied || nativeCopied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
    </button>
  );
}

type MessageActionsProps = CopyProps & {
  threadId: string;
  message: Message;
  text: string;
  user: boolean;
  reactions?: boolean;
  onEdit?: () => void;
  onRegenerate?: () => void;
  onReply?: () => void;
};

export function MessageActions({ threadId, message, text, user, reactions, onCopy, nativeCopied, onEdit, onRegenerate, onReply }: MessageActionsProps) {
  const { t } = useI18n();
  const button = "rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink";
  return (
    <div data-message-hover-actions className={cn(
      "pointer-events-none absolute bottom-0 z-20 flex items-center gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
      user ? "right-0" : "left-0 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100",
    )}>
      {onEdit && (
        <button onClick={onEdit} aria-label={t("chat.editMessage")} title={t("chat.editMessage")} className={button}>
          <Pencil size={14} />
        </button>
      )}
      {reactions && <ReactionBar threadId={threadId} message={message} />}
      <CopyButton text={text} className="opacity-100" onCopy={onCopy} nativeCopied={nativeCopied} />
      {onRegenerate && (
        <button onClick={onRegenerate} aria-label={t("chat.regenerate")} title={t("chat.regenerate")} className={button}>
          <RefreshCw size={14} />
        </button>
      )}
      {onReply && (
        <button type="button" onClick={onReply} aria-label={t("chat.replyToMessage")} title={t("chat.replyToMessage")} className={button}>
          <MessageSquareReply size={14} />
        </button>
      )}
    </div>
  );
}

/** Inline editor a user bubble turns into: Enter sends (forking the
 * conversation), Esc cancels. Enter keys follow the message box's rules. */
export function BubbleEditor({
  initial,
  onCancel,
  onSubmit,
}: {
  initial: string;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(() => splitAttachedImages(initial).display);
  const [files, setFiles] = useState(() => sentAttachments(initial));
  const tags = files.flatMap((file) => file.tags);
  const ref = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const submit = () => {
    const text = editedMessageText(initial, draft, tags);
    if (text) onSubmit(text);
  };
  return (
    <div className="w-full max-w-[min(42rem,78%)] rounded-2xl border border-hairline/40 bg-bubble-user px-4 py-3">
      {files.length > 0 && (
        <ComposerAttachments
          disabled
          items={files.map((file) => file.attachment)}
          onRemove={(id) => setFiles((current) => current.filter((file) => file.attachment.id !== id))}
          onAdd={() => {}}
          onDisplayInChatBox={() => {}}
          notice={null}
          onNotice={() => {}}
        />
      )}
      <textarea
        ref={ref}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onCompositionStart={() => {
          composingRef.current = true;
          compositionEndedAtRef.current = 0;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          compositionEndedAtRef.current = Date.now();
        }}
        onKeyDown={(e) => {
          const enter = composerEnterIntent(e, {
            composing: composingRef.current,
            justEnded: Date.now() - compositionEndedAtRef.current < 50,
            touch: window.matchMedia?.("(pointer: coarse)").matches,
          });
          if (enter === "send" || enter === "send-after") {
            e.preventDefault();
            submit();
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
        rows={Math.min(10, Math.max(2, draft.split("\n").length))}
        className="w-full resize-none bg-transparent text-[15px] leading-relaxed text-ink focus:outline-none"
      />
      <div className="mt-2 flex items-center justify-end gap-2">
        <button
          onClick={onCancel}
          className="rounded-full px-3 py-1 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink"
        >
          {t("createBot.cancel")}
        </button>
        <button
          onClick={submit}
          disabled={!draft.trim() && !tags.length}
          className="rounded-full bg-accent px-3 py-1 text-[13px] font-medium text-accent-ink disabled:opacity-40"
        >
          {t("composer.send")}
        </button>
      </div>
    </div>
  );
}

/** Short time under a bubble; hover or focus it for the full date. Portalled
 *  under the body so the transcript's overflow-x-hidden cannot clip it, and so
 *  the date stays out of the transcript's live region: otherwise every
 *  arriving message would be read out with its own datestamp. */
export function TimestampLabel({ at, hidden = false }: { at: number; hidden?: boolean }) {
  const { locale } = useI18n();
  const tag = localeTag(locale);
  const full = useMemo(() => formatDateTime(at, tag), [at, tag]);
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ top: number; left: number } | null>(null);
  const tipId = useId();

  // Measured, then clamped to the window: centred on the label would run off
  // the screen for a short bubble at either edge.
  useLayoutEffect(() => {
    if (!open) {
      setBox(null);
      return;
    }
    const place = () => {
      const anchor = actionBounds(anchorRef.current);
      const width = tipRef.current?.offsetWidth;
      const height = tipRef.current?.offsetHeight;
      if (!anchor || !width || !height) return;
      setBox(
        placeTooltip({
          anchor,
          size: { width, height },
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        }),
      );
    };
    place();
    const transcript = anchorRef.current?.closest("[data-orbit-transcript], .messages-timeline-scroll");
    window.addEventListener("resize", place);
    transcript?.addEventListener("scroll", place);
    return () => {
      window.removeEventListener("resize", place);
      transcript?.removeEventListener("scroll", place);
    };
  }, [open]);

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        // Pointed at the tip only once it is placed and visible: whether a
        // hidden referenced node still contributes its text is not something
        // to bet on, so the reference never rests on one.
        aria-describedby={box ? tipId : undefined}
        onPointerEnter={() => setOpen(true)}
        onPointerLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className={cn("mt-0.5 cursor-default rounded text-[11px] tabular-nums text-ink-secondary/70 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100", hidden && "invisible")}
      >
        {formatTime(at, tag)}
      </button>
      {open &&
        createPortal(
          <div
            ref={tipRef}
            id={tipId}
            role="tooltip"
            // hidden for the one commit it takes to measure, so it never
            // paints in the corner on the way to its place
            style={{ top: box?.top ?? 0, left: box?.left ?? 0, visibility: box ? "visible" : "hidden" }}
            className={PLAIN_TOOLTIP_CLASS}
          >
            {full}
          </div>,
          document.body,
        )}
    </>
  );
}

/** Bubble's bot fields, as primitives so a settled row's memo holds across appends. */
function bubbleBot(bot: Bot) {
  // the folder this task's turns run in: pinned once a turn ran, else the bot's own
  const pinnedFolder = bot.tasks?.find((task) => task.threadId === bot.threadId)?.cwd;
  return {
    botId: bot.id,
    threadId: bot.threadId,
    botName: bot.name,
    botFolder: pinnedFolder === undefined ? bot.cwd : pinnedFolder,
    busy: Boolean(bot.busy),
    hasMore: Boolean(bot.hasMore),
  };
}

const userVersions = new WeakMap<Message[], Map<string | null, Message[]>>();

/** Every fork a user message belongs to, oldest first, as primitives. */
function versionProps(messages: Message[], message: Message) {
  let byParent = userVersions.get(messages);
  if (!byParent) {
    byParent = new Map();
    for (const m of messages) {
      if (m.role !== "user" || m.kind !== "text") continue;
      const parent = m.parentId ?? null;
      byParent.set(parent, [...(byParent.get(parent) ?? []), m]);
    }
    for (const list of byParent.values()) list.sort((a, b) => a.at - b.at);
    userVersions.set(messages, byParent);
  }
  const versions = message.role === "user" && message.kind === "text" ? (byParent.get(message.parentId ?? null) ?? []) : [message];
  const index = versions.findIndex((v) => v.id === message.id);
  return {
    versionIndex: index,
    versionCount: versions.length,
    prevVersionId: versions[index - 1]?.id,
    nextVersionId: versions[index + 1]?.id,
  };
}

const Bubble = memo(function Bubble({
  botId,
  threadId,
  botName,
  botFolder,
  busy,
  hasMore,
  pinned,
  message,
  laterAnswer = null,
  versionIndex,
  versionCount,
  prevVersionId,
  nextVersionId,
  editing,
  isLastBotText,
  streaming = false,
  pictured = false,
  peerReply = false,
  openingPage = false,
  importOffer = false,
  dock,
  sendsNext = false,
  sendsAfterSync = false,
  queuedActions,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRegenerate,
  replyTarget,
  onReply,
  onMessageMenu,
}: ReturnType<typeof bubbleBot> & ReturnType<typeof versionProps> & {
  pinned: boolean;
  message: Message;
  /** the first user text after this message, for an options reply */
  laterAnswer?: string | null;
  editing: boolean;
  isLastBotText: boolean;
  streaming?: boolean;
  pictured?: boolean;
  /** the bot's answer to another bot's message */
  peerReply?: boolean;
  openingPage?: boolean;
  /** the new-bot offer reply, proven by its thread: its prompt box gets provider buttons */
  importOffer?: boolean;
  dock?: ReplyDock;
  sendsNext?: boolean;
  sendsAfterSync?: boolean;
  queuedActions?: MessageMenuTarget["queued"];
  onStartEdit: (id: string) => void;
  onCancelEdit: () => void;
  onSubmitEdit: (id: string, text: string) => void;
  onRegenerate?: () => void;
  replyTarget?: Message;
  onReply: (message: Message) => void;
  onMessageMenu: (menu: MessageMenuRequest) => void;
}) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const quoted = useThreadMessage(threadId, hasMore ? message.replyToId : undefined, replyTarget);
  const members = useMemo(() => [{ id: botId, name: botName }], [botId, botName]);
  const user = message.role === "user";
  const quick = !user && message.quick?.state === "answer";
  const [expanded, setExpanded] = useState(false);
  const dockShown = useDockFade(dock?.live ?? false) && Boolean(dock);
  const text = message.text ?? "";
  const detectedOptions = !user && !streaming && message.kind === "text" ? detectChatOptions(text) : null;
  const answeredChoice = detectedOptions ? laterAnswer : null;
  const optionChoices =
    detectedOptions && (answeredChoice != null || isLastBotText) ? detectedOptions : null;
  const markdownText =
    optionChoices?.messagePrefix != null ? optionChoices.messagePrefix : text;
  const choicesOnly = Boolean(optionChoices) && !markdownText.trim() && !quoted && !dock;
  const said = shownAnswer(message);
  const webhookView = user ? webhookMessageView(said) : null;
  const attachedImages = user && !webhookView ? splitAttachedImages(said) : null;
  const visibleText = webhookView?.task ?? attachedImages?.display ?? said;
  const collapsible = user && !webhookView && !expanded && userTextFolds(visibleText);
  const callMark = message.call && <CallMark user={user} />;

  if (user && editing && !webhookView) {
    return (
      <div className="flex w-full justify-end">
        <BubbleEditor initial={text} onCancel={onCancelEdit} onSubmit={(text) => onSubmitEdit(message.id, text)} />
      </div>
    );
  }

  const markdown = <ChatMarkdown savedPictures={message.pictures} text={markdownText} streaming={streaming} whole={message.streamWhole} baseDir={botFolder} threadId={threadId} pictured={pictured} importOffer={importOffer} reply />;
  const hasReactions = !message.placeholder && Boolean(message.reactions?.length);
  const reactions = !message.placeholder &&
    <ReactionChips threadId={threadId} message={message} members={members} corner={user ? "right" : "left"} />;

  const menuTarget =
    message.kind === "text" && (!message.placeholder || user)
      ? {
        threadId,
        message,
        copyText: user ? visibleText : text,
        user: user && !message.from,
        pinned,
        canPin: !message.placeholder && ((user && !message.from) || (!streaming && !dock?.live)),
        queued: queuedActions,
      }
      : null;

  const menuProps = messageMenuProps(menuTarget, onMessageMenu);

  // a teammate's message lands as a user row; it reads as theirs, like the asker side's
  if (user && message.from && !openingPage) {
    return (
      <div data-orbit-message="peer" className="group flex w-full flex-col items-start outline-none focus-visible:outline-2 focus-visible:outline-accent" tabIndex={0} {...menuProps}>
        <div className="orbit-message-speaker hidden">{message.from.name}</div>
        <div className="relative w-full">
          <div data-orbit-message-content className="contents">
            {attachedImages && attachedImages.images.length > 0 && (
              <AttachedImageGallery paths={attachedImages.images} className="ml-3 max-w-[min(42rem,78%)] justify-start pl-3" />
            )}
            <PeerMessageBody text={visibleText} short />
            {attachedImages && <FileAttachmentRows files={attachedImages.files} threadId={threadId} className="mt-2 ml-3 max-w-[min(42rem,78%)] pl-3" />}
          </div>
          {!message.placeholder && <ReactionChips threadId={threadId} message={message} members={members} corner="left" className="static mt-1 ml-3 max-w-full translate-y-0" />}
        </div>
        <TimestampLabel at={message.at} />
      </div>
    );
  }

  return (
    <div
      data-orbit-message={user ? "user" : "bot"}
      className={cn("group flex w-full flex-col outline-none", user ? "animate-msg-in items-end" : "items-start")}
      tabIndex={-1}
      {...menuProps}
    >
      {/* Keep the action row below the reaction overhang. */}
      <div
        data-orbit-message-body
        data-strip={hasReactions || dockShown ? "" : undefined}
        className={bubbleBodyClass(user)}
        style={dock?.wrap && !hasReactions ? { paddingBottom: "2.5rem" } : undefined}
      >
        {!user && <div className="orbit-message-speaker hidden">{botName}</div>}
        {user && !message.from && (
          <MessageActions threadId={threadId} message={message} user text={visibleText}
            onEdit={message.kind === "text" && !webhookView && !busy && !message.placeholder ? () => onStartEdit(message.id) : undefined}
            onReply={message.placeholder ? undefined : () => onReply(message)} />
        )}
        {!choicesOnly && (
        <div
          data-orbit-message-content
          className={bubbleContentClass(user ? "user" : "bot", user && Boolean(webhookView))}
        >
          {quoted && (
            <div className="mb-2">
              <ReplyQuote
                message={quoted}
                fallbackName={botName}
                compact
                onJump={() =>
                  dispatch({ type: "focusMessage", threadId, messageId: quoted.id })
                }
              />
            </div>
          )}
          {user && webhookView ? (
            <div className="min-w-[300px] max-w-[520px]">
              <div className="flex items-center gap-2 border-b border-accent/15 bg-accent/[0.055] px-4 py-2.5 text-[11.5px] font-medium text-accent">
                <Webhook size={13} />
                <span>Webhook task</span>
              </div>
              <div className="px-4 py-3 whitespace-pre-wrap">{webhookView.task}</div>
              {webhookView.payload && (
                <details className="border-t border-hairline/30 bg-inset/25 px-4 py-2.5 text-[11.5px] text-ink-secondary">
                  <summary className="cursor-pointer select-none hover:text-ink">View event payload</summary>
                  <pre className="mt-2 max-h-48 overflow-auto rounded-lg border border-hairline/25 bg-black/25 p-3 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-ink-secondary">{webhookView.payload}</pre>
                </details>
              )}
            </div>
          ) : user ? (
            <>
              {attachedImages && attachedImages.images.length > 0 && (
                <AttachedImageGallery paths={attachedImages.images} />
              )}
              <div className={cn(collapsible && USER_FOLD_CLASS)}>
                {callMark}
                {openingPage && message.from
                  ? <ChatMarkdown text={visibleText} threadId={threadId} localLinks={false} />
                  : <LinkedText text={visibleText} />}
              </div>
              {attachedImages && <FileAttachmentRows files={attachedImages.files} threadId={threadId} className={cn(visibleText && "mt-2")} />}
              {message.steered && (
                <div className="mt-1 text-[11px]" title={t("chat.sentMidTurnHint")}>
                  {t("chat.sentMidTurn")}
                </div>
              )}
              {(collapsible || expanded) && <FoldToggle expanded={expanded} onToggle={() => setExpanded(!expanded)} />}
            </>
          ) : markdownText.trim() ? (
            <MessageBoundary fallbackText={markdownText}>
              {callMark}
              {peerReply ? <FoldClip>{markdown}</FoldClip> : markdown}
              {message.stopped && <div className="mt-1 text-[11px] text-ink-secondary/70">{t("chat.stoppedReply")}</div>}
            </MessageBoundary>
          ) : null}
        </div>
        )}
        {dock && dockShown && <DockedPresence {...dock} className="absolute bottom-0 left-0 min-h-[26px]" />}
        {!user && !streaming && !dock?.live && (
          <MessageActions threadId={threadId} message={message} user={false} text={text} reactions={message.kind === "text"}
            onRegenerate={isLastBotText && !busy ? onRegenerate : undefined}
            onReply={quick ? undefined : () => onReply(message)} />
        )}
        {openingPage && hasReactions ? <div data-wink-reactions="">{reactions}</div> : reactions}
      </div>
      {optionChoices && (
        <ChatOptionChips
          options={optionChoices.options}
          question={optionChoices.question}
          answeredText={answeredChoice}
          disabled={!answeredChoice && busy}
          onPick={(option) => dispatch({ type: "send", botId, text: option })}
        />
      )}
      <TimestampLabel at={message.at} hidden={streaming} />
      {(sendsNext || sendsAfterSync) && (
        <div className="mt-1 flex items-center gap-1 pr-1 text-[11px] text-ink-secondary/70">
          <Clock size={11} aria-hidden="true" />
          <span>{sendsAfterSync ? t("chat.queuedSendsAfterSync") : t("chat.queuedSendsNext")}</span>
        </div>
      )}
      {!message.placeholder && versionCount > 1 && (
        <MessageVersions {...{ botId, busy, versionIndex, versionCount, prevVersionId, nextVersionId }} />
      )}
    </div>
  );
});

export function MessageVersions({ botId, busy, versionIndex, versionCount, prevVersionId, nextVersionId }:
  ReturnType<typeof versionProps> & { botId: string; busy: boolean }) {
  const dispatch = useStoreDispatch();
  const { t } = useI18n();
  // "‹ 2/3 ›" under an edited message
  const switchTo = (messageId: string | undefined) => {
    if (messageId && !busy) dispatch({ type: "switchBranch", botId, messageId });
  };
  return (
    <div data-message-versions className="mt-1 flex items-center gap-0.5 pr-1 text-[12px] text-ink-secondary">
      <button
        onClick={() => switchTo(prevVersionId)}
        disabled={versionIndex <= 0 || busy}
        className="rounded p-0.5 hover:bg-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
        title={t("chat.previousVersion")}
      >
        <ChevronLeft size={14} />
      </button>
      <span className="tabular-nums">
        {versionIndex + 1}/{versionCount}
      </span>
      <button
        onClick={() => switchTo(nextVersionId)}
        disabled={versionIndex >= versionCount - 1 || busy}
        className="rounded p-0.5 hover:bg-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
        title={t("chat.nextVersion")}
      >
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

export { Bubble, bubbleBot, versionProps };
