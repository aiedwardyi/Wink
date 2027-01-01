import { PlayButton } from "./PlayBar";
import { readingFor } from "@/lib/tts/reading";
import { useLiveReply } from "@/lib/thread-stream";
import { botFace } from "./Avatar";
import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Clock, Copy, GitPullRequest, MessageSquareReply, Pencil, Phone, RefreshCw, Zap } from "lucide-react";
import { useStoreDispatch, formatDateTime, formatTime, type Bot, type Message } from "@/state/store";
import { DockedPresence, MessageBoundary, useDockFade, type ReplyDock } from "./TurnPresence";
import { ChatMarkdown } from "./ChatMarkdown";
import { MessageSurface } from "./MessageSurface";
import { LinkedText } from "./LinkedText";
import { ReplyQuote } from "./ReplyQuote";
import { AttachedImageGallery } from "./AttachmentPreview";
import { FileAttachmentRows } from "./FileAttachmentRow";
import { ComposerAttachments } from "./ComposerAttachments";
import { hasReactions, ReactionBar, ReactionChips } from "./Reactions";
import { messageMenuProps, type MessageMenuRequest, type MessageMenuTarget } from "./MessageMenu";
import { CARD_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { useCopyText } from "@/lib/clipboard";
import { useThreadMessage } from "@/lib/message-pages";
import { chatFolder } from "@/lib/folder-row-drop";
import { detectChatOptions } from "@/lib/chat-options";
import { ChatOptionChips } from "./ChatOptionChips";
import { PeerMessageBody } from "./PeerMessage";
import { Fold } from "./Fold";
import { FOLD_FADE, FoldClip, FoldToggle } from "./FoldClip";
import { ROW } from "./MemorySaveChip";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { webhookMessageView, type WebhookMessageView } from "@/lib/webhook-message";
import { editedMessageText, noteInput, sentAttachments, sentPastes, splitAttachedImages, TAPPED, trackPastes, type PasteSpan } from "@/lib/composer-attachments";
import { typeEdit, type EditDraft } from "@/lib/drafts";
import { placeTooltip } from "@/lib/tooltip-position";
import { PLAIN_TOOLTIP_CLASS } from "@/lib/tooltips";
import { localeTag, useI18n } from "@/lib/i18n";
import { shownAnswer } from "@/lib/open-question";
import { withoutNotices } from "@/lib/shown-message";
import { composerEnterIntent } from "@/lib/composer-enter";

/** Why a task started without the person; what came with the start opens under it. */
function StartLine({ started, payload }: WebhookMessageView) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const details = useRef<HTMLPreElement>(null);
  const why = <><Zap size={13} className="shrink-0" aria-hidden /><span className="min-w-0 truncate">{t(started ?? "chat.startedItself")}</span></>;
  return (
    <div className="flex w-full flex-col [align-items:inherit]">
      {payload ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`${ROW} rounded-lg hover:bg-control focus-visible:bg-control`}>
          {why}
          <ChevronDown size={13} aria-hidden className={cn("shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-180")} />
        </button>
      ) : <div className={ROW}>{why}</div>}
      <Fold open={open} className="max-w-[min(42rem,78%)]" onOpened={() => revealOnOpen(details.current)}>
        <pre ref={details} className="mb-1.5 max-h-48 overflow-auto rounded-xl border border-hairline/40 bg-inset px-3 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-secondary">{payload}</pre>
      </Fold>
    </div>
  );
}

/** Long user messages collapse behind a fade so pasted walls of text don't
 * bury the conversation; bots get full markdown. */
const USER_COLLAPSE_CHARS = 600;
const USER_COLLAPSE_LINES = 8;
export const USER_FOLD_CLASS = `max-h-40 overflow-hidden ${FOLD_FADE}`;
export { FoldToggle };

export function userTextFolds(text: string): boolean {
  return text.length > USER_COLLAPSE_CHARS || text.split("\n").length > USER_COLLAPSE_LINES;
}

/** Hover/focus-revealed copy control shared by user + bot bubbles. */
export function CopyButton({ text, className }: { text: string; className?: string }) {
  const { t } = useI18n();
  const copyText = useCopyText();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!await copyText(text)) return;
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
      {copied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
    </button>
  );
}

/** Inline editor a user bubble turns into: Enter sends (forking the
 * conversation), Esc cancels. Enter keys follow the message box's rules. */
function BubbleEditor({
  edit,
  initial,
  onCancel,
  onSubmit,
}: {
  edit: EditDraft;
  initial: string;
  onCancel: () => void;
  onSubmit: (text: string, pasted?: PasteSpan[]) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(edit.text);
  const [files, setFiles] = useState(() => sentAttachments(edit.tags.join("\n\n")));
  const ref = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);
  // built again under the person's hands (a newer version, another part of the chat), it goes on where they were
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (edit.cursor) {
      el.focus();
      el.setSelectionRange(...edit.cursor);
    }
    return () => {
      edit.cursor = document.activeElement === el ? [el.selectionStart, el.selectionEnd] : undefined;
    };
  }, [edit]);
  // one built later leaves the cursor alone: the person has it somewhere else by then
  useEffect(() => () => void (edit.cursor = undefined), [edit]);
  const keep = (text: string, left = files) => {
    setDraft(text);
    setFiles(left);
    typeEdit(edit, text, left.flatMap((file) => file.tags));
  };
  const submit = () => {
    const text = editedMessageText(initial, draft, edit.tags);
    const pasted = sentPastes(edit.pastes, text);
    if (text) onSubmit(text, ...(pasted ? [pasted] : []));
  };
  return (
    <div className="w-full max-w-[min(42rem,78%)] rounded-2xl border border-hairline/40 bg-bubble-user px-4 py-3">
      {files.length > 0 && (
        <ComposerAttachments
          disabled
          items={files.map((file) => file.attachment)}
          onRemove={(id) => keep(draft, files.filter((file) => file.attachment.id !== id))}
          onAdd={() => {}}
          onDisplayInChatBox={() => {}}
          onNotice={() => {}}
        />
      )}
      <textarea
        ref={ref}
        value={draft}
        onChange={(e) => {
          noteInput(edit.pastes, e);
          trackPastes(edit.pastes, e.target.value, e.target.selectionEnd);
          keep(e.target.value);
        }}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData("text/plain");
          if (pasted) edit.pastes.coming = [pasted, ""];
        }}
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
          className={cn(CARD_BUTTON, "px-3 py-1 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink")}
        >
          {t("createBot.cancel")}
        </button>
        <button
          onClick={submit}
          disabled={!draft.trim() && !files.length}
          className={cn(CARD_BUTTON, "bg-accent px-3 py-1 text-[13px] font-medium text-accent-ink disabled:opacity-40")}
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
      const anchor = anchorRef.current?.getBoundingClientRect();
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
    const transcript = anchorRef.current?.closest("[data-orbit-transcript]");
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
  return {
    botId: bot.id,
    threadId: bot.threadId,
    botName: bot.name,
    picture: botFace(bot),
    botFolder: chatFolder(bot),
    hasMore: Boolean(bot.hasMore),
  };
}

/** Whether the chat's bot works, and if in another chat: read by the few controls that wait for it, so a send redraws no message. */
export const ChatBusyContext = createContext<boolean | "elsewhere">(false);

function WhileIdle({ children }: { children: ReactNode }) {
  return useContext(ChatBusyContext) ? null : children;
}

/** An edit stops the reply of its own chat, never work in another one; a waiting line stops nothing. */
function WhileEditable({ waiting, children }: { waiting?: boolean; children: ReactNode }) {
  return useContext(ChatBusyContext) === "elsewhere" && !waiting ? null : children;
}

function OptionChips(props: Omit<ComponentProps<typeof ChatOptionChips>, "disabled">) {
  const busy = Boolean(useContext(ChatBusyContext));
  return <ChatOptionChips {...props} disabled={!props.answeredText && busy} />;
}

/** "‹ 2/3 ›" under a message with another version behind it */
function VersionSwitch({ botId, versionIndex, versionCount, prevVersionId, nextVersionId }: { botId: string } & ReturnType<typeof versionProps>) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const busy = Boolean(useContext(ChatBusyContext));
  const switchTo = (messageId: string | undefined) => {
    if (messageId && !busy) dispatch({ type: "switchBranch", botId, messageId });
  };
  return (
    <div className="mt-1 flex items-center gap-0.5 pr-1 text-[12px] text-ink-secondary">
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

const userVersions = new WeakMap<Message[], Map<string | null, Message[]>>();
const spokenBelow = new WeakMap<Message[], Set<string>>();

/** An edit and a rerun are saved with none of these. */
const sentByItself = (m: Message) => Boolean(m.sendId || m.queueId || m.from || m.comm || m.origin || m.webhook);

/** The versions without those an edit replaced. All of them while a replaced one is open or has lines below it, or when a second line of its own is among them: nobody chose to leave that one. */
function openVersions(versions: Message[], id: string, spoken?: Set<string>) {
  if (versions.slice(1).some(sentByItself) || versions.slice(0, -1).some((m) => spoken?.has(m.id))) return versions;
  // a rerun repeats the words of a version before it, and its first answer can stand above the last edit
  const seen = new Map<string | undefined, number>();
  const first = versions.map((m, i) => seen.get(m.text) ?? (seen.set(m.text, i), i));
  const start = Math.min(...first.slice(first.findLastIndex((at, i) => at === i)));
  return versions.findIndex((m) => m.id === id) < start ? versions : versions.slice(start);
}

/** Every fork a user message belongs to, oldest first, as primitives. */
function versionProps(messages: Message[], message: Message) {
  let byParent = userVersions.get(messages);
  if (!byParent) {
    byParent = new Map();
    const spoken = new Set<string>();
    const parents = new Map(messages.map((m) => [m.id, m.parentId]));
    for (const m of withoutNotices(messages)) {
      if (m.role !== "user" || m.kind !== "text") continue;
      const parent = m.parentId ?? null;
      byParent.set(parent, [...(byParent.get(parent) ?? []), m]);
      for (let up = m.parentId; up && !spoken.has(up); up = parents.get(up)) spoken.add(up);
    }
    for (const list of byParent.values()) list.sort((a, b) => a.at - b.at);
    userVersions.set(messages, byParent);
    spokenBelow.set(messages, spoken);
  }
  const versions = message.role === "user" && message.kind === "text" ? openVersions(byParent.get(message.parentId ?? null) ?? [], message.id, spokenBelow.get(messages)) : [message];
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
  picture,
  botFolder,
  hasMore,
  pinned,
  message: row,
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
  importOffer = false,
  dock,
  sendsNext = false,
  roomFull = false,
  sendsAfterSync = false,
  queuedModel,
  queuedFiles,
  queuedActions,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRegenerate,
  replyTarget,
  onReply,
  onMessageMenu,
}: Omit<ReturnType<typeof bubbleBot>, "picture"> & ReturnType<typeof versionProps> & {
  picture?: string;
  pinned: boolean;
  message: Message;
  /** the first user text after this message, for an options reply */
  laterAnswer?: string | null;
  editing: EditDraft | false;
  isLastBotText: boolean;
  streaming?: boolean;
  pictured?: boolean;
  /** the bot's answer to another bot's message */
  peerReply?: boolean;
  /** the new-bot offer reply, proven by its thread: its prompt box gets provider buttons */
  importOffer?: boolean;
  dock?: ReplyDock;
  sendsNext?: boolean;
  roomFull?: boolean;
  sendsAfterSync?: boolean;
  queuedModel?: string;
  queuedFiles?: ReactNode;
  queuedActions?: MessageMenuTarget["queued"];
  onStartEdit: (message: Message) => void;
  onCancelEdit: (edit: EditDraft) => void;
  onSubmitEdit: (id: string, text: string, pasted?: PasteSpan[]) => void;
  onRegenerate?: () => void;
  replyTarget?: Message;
  onReply: (message: Message) => void;
  onMessageMenu: (menu: MessageMenuRequest) => void;
}) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const message = useLiveReply(streaming && !row.peerTyped ? row : null, threadId) ?? row;
  const quoted = useThreadMessage(threadId, hasMore ? message.replyToId : undefined, replyTarget);
  const members = useMemo(() => [{ id: botId, name: botName }], [botId, botName]);
  const user = message.role === "user";
  const midTurn = message.steered ? t("chat.sentMidTurn") : null;
  const timing = roomFull ? t("teamRoom.askLimit") : sendsAfterSync ? t("chat.queuedSendsAfterSync") : sendsNext ? t("chat.queuedSendsNext") : undefined;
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
  // floated beside markdown: shorter than a line, so only the first line makes room
  const callMark = message.call && (
    <Phone size={12} className={cn("mr-1.5", user ? "inline align-[-1px] text-current opacity-70" : "float-left mt-[calc((1lh-12px)/2)] text-ink-secondary/70")} />
  );

  if (user && editing && !webhookView) {
    return (
      <div className="flex w-full justify-end">
        <BubbleEditor key={editing.key} edit={editing} initial={editing.said} onCancel={() => onCancelEdit(editing)} onSubmit={(...sent) => onSubmitEdit(message.id, ...sent)} />
      </div>
    );
  }

  const markdown = <ChatMarkdown savedPictures={message.pictures} text={markdownText} streaming={streaming} whole={message.streamWhole} baseDir={botFolder} threadId={threadId} pictured={pictured} importOffer={importOffer} row={message.id} reply />;
  const reacted = !message.placeholder && hasReactions(message);

  const reading = readingFor(message, threadId, botName, picture, streaming || dock?.live);
  const menuTarget =
    message.kind === "text" && (!message.placeholder || user || message.peerTyped === "ended")
      ? {
        threadId,
        message,
        copyText: user ? visibleText : text,
        reading,
        user: user && !message.from,
        pinned,
        canPin: (!message.placeholder || message.peerTyped === "ended") && ((user && !message.from) || (!streaming && !dock?.live)),
        queued: queuedActions,
      }
      : null;

  const menuProps = messageMenuProps(menuTarget, onMessageMenu);

  // a teammate's message lands as a user row; it reads as theirs, like the asker side's
  if (user && message.from) {
    return (
      <div data-orbit-message="peer" className="group flex w-full flex-col items-start outline-none focus-visible:outline-2 focus-visible:outline-accent" tabIndex={0} {...menuProps}>
        <div className="orbit-message-speaker hidden">{message.from.name}</div>
        <div className="relative w-full">
          <div data-orbit-message-content className="contents">
            {attachedImages && attachedImages.images.length > 0 && (
              <AttachedImageGallery sent={attachedImages} className="ml-3 max-w-[min(42rem,78%)] justify-start pl-3" />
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
      {webhookView && !webhookView.pull && <StartLine {...webhookView} />}
      {/* Keep the action row below the reaction overhang. */}
      <div
        data-orbit-message-body
        data-strip={reacted || dockShown ? "" : undefined}
        className={cn("relative w-fit max-w-[min(42rem,78%)] pb-8", !user && "max-sm:max-w-full!")}
        style={dock?.wrap && !reacted ? { paddingBottom: "2.5rem" } : undefined}
      >
        {!user && <div className="orbit-message-speaker hidden">{botName}</div>}
        {user && (
          <div
            data-message-hover-actions
            className="pointer-events-none absolute right-0 bottom-0 z-20 flex items-center gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
          >
            {message.kind === "text" && !webhookView && (!message.placeholder || queuedActions?.editable) && (
              <WhileEditable waiting={message.placeholder}>
                <button
                  data-one-press=""
                  onClick={() => onStartEdit(message)}
                  aria-label={t("chat.editMessage")}
                  className="rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
                  title={t("chat.editMessage")}
                >
                  <Pencil size={14} />
                </button>
              </WhileEditable>
            )}
            <CopyButton text={visibleText} className="opacity-100" />
            {!message.placeholder && (
              <button
                type="button"
                onClick={() => onReply(message)}
                aria-label={t("chat.replyToMessage")}
                className="rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
                title={t("chat.replyToMessage")}
              >
                <MessageSquareReply size={14} />
              </button>
            )}

          </div>
        )}
        {!choicesOnly && (
        <MessageSurface user={user}>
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
            <>
              <div>{webhookView.task}</div>
              {webhookView.pull && <a href={webhookView.pull.url} target="_blank" rel="noopener noreferrer" className={cn("mt-[7px] flex min-w-0 cursor-default items-center gap-2 whitespace-nowrap border border-ink/14 px-2.5 py-1.5 text-[13px] leading-5 text-ink no-underline", CARD_BUTTON)}>
                <GitPullRequest size={14} className="flex-none text-ink-secondary" aria-hidden />
                <span className="min-w-0 truncate">{webhookView.pull.title}</span>
                <small className="ml-auto flex-none text-[12.5px] text-ink-secondary">#{webhookView.pull.number}</small>
              </a>}
            </>
          ) : user ? (
            <>
              {attachedImages && attachedImages.images.length > 0 && (
                <AttachedImageGallery sent={attachedImages} />
              )}
              <div className={cn(collapsible && USER_FOLD_CLASS)}>
                {callMark}
                <LinkedText text={visibleText} />
              </div>
              {attachedImages && <FileAttachmentRows files={attachedImages.files} threadId={threadId} className={cn(visibleText && "mt-2")} />}
              {queuedFiles}
              {midTurn && (!message.stopped && message.steerRead ? (
                <div className="mt-1 text-[11px]" title={t("chat.sentMidTurnHint")}>{midTurn}</div>
              ) : (
                <div className="mt-1 text-[11px]">{midTurn}</div>
              ))}
              {(collapsible || expanded) && <FoldToggle expanded={expanded} onToggle={() => setExpanded(!expanded)} />}
            </>
          ) : markdownText.trim() ? (
            <MessageBoundary fallbackText={markdownText}>
              {callMark}
              {peerReply ? <FoldClip>{markdown}</FoldClip> : markdown}
              {message.stopped && <div className="mt-1 text-[11px] text-ink-secondary/70">{t("chat.stoppedReply")}</div>}
            </MessageBoundary>
          ) : null}
        </MessageSurface>
        )}
        {dock && dockShown && <DockedPresence {...dock} className="absolute bottom-0 left-0 min-h-[26px]" />}
        {!user && !streaming && !dock?.live && (
          <div
            data-message-hover-actions
            // left, not right: the row is wider than a short bot bubble, and
            // the wrapper is w-fit, so right-0 would grow it off the left edge
            className="pointer-events-none absolute bottom-0 left-0 z-20 flex items-center gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100"
          >
            {message.kind === "text" && !message.placeholder && <ReactionBar threadId={threadId} message={message} />}
            <CopyButton text={text} className="opacity-100" />
            <PlayButton item={reading} />
            {isLastBotText && onRegenerate && (
              <WhileIdle>
                <button
                  onClick={onRegenerate}
                  aria-label={t("chat.regenerate")}
                  title={t("chat.regenerate")}
                  className="rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
                >
                  <RefreshCw size={14} />
                </button>
              </WhileIdle>
            )}
            {!quick && !message.placeholder && (
              <button
                type="button"
                onClick={() => onReply(message)}
                aria-label={t("chat.replyToMessage")}
                className="rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
                title={t("chat.replyToMessage")}
              >
                <MessageSquareReply size={14} />
              </button>
            )}

          </div>
        )}
        {!message.placeholder && (
          <ReactionChips
            threadId={threadId}
            message={message}
            members={members}
            corner={user ? "right" : "left"}
          />
        )}
      </div>
      {optionChoices && (
        <OptionChips
          options={optionChoices.options}
          question={optionChoices.question}
          answeredText={answeredChoice}
          onPick={(option) => dispatch({ type: "send", botId, text: option, pasted: TAPPED })}
        />
      )}
      <TimestampLabel at={message.at} hidden={streaming} />
      {(timing || queuedModel) && (
        <div className="mt-1 flex items-center gap-1 pr-1 text-[11px] text-ink-secondary/70">
          {timing && <Clock size={11} aria-hidden="true" />}
          <span>{queuedModel && timing ? t("chat.queuedModel", { model: queuedModel, timing }) : queuedModel ?? timing}</span>
        </div>
      )}
      {!message.placeholder && versionCount > 1 && (
        <VersionSwitch botId={botId} versionIndex={versionIndex} versionCount={versionCount} prevVersionId={prevVersionId} nextVersionId={nextVersionId} />
      )}
    </div>
  );
});

export { Bubble, bubbleBot, versionProps };
