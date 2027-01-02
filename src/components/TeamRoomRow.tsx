// One renderer for team room lines, on the host and the teammate side.
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Languages, MessageSquareReply } from "lucide-react";

import { councilView, type LiveCouncil } from "../../shared/council";
import { translationNames } from "../../shared/message-language";
import { cn } from "@/lib/cn";
import { copyNumbered, selectedText } from "@/lib/selected-text";
import { BOTTOM_FOLLOW_THRESHOLD, captureTranscriptAnchor, captureTranscriptScroll, FINGER_LEAVES_BOTTOM, holdFollowForTouch, isBottomFollowScroll, keyLeavesBottom, newestBelowView, onStopFollow, readerLeavesBottom, restoreTranscriptAnchor, restoreTranscriptScroll, scrollToFollowBottom, shouldResumeBottomFollow, wheelLeavesBottom, type TranscriptAnchor, type TranscriptScroll } from "@/lib/bottom-follow";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { holdUnderStrip, rememberReadingPlace } from "@/lib/hold-under-strip";
import { CHAT_PEEK_WINDOW_SIZE, peekRows, useChatPeekRows, useChatPeekSettled, useChatPreview } from "@/lib/chat-preview";
import { useForwardWindow } from "@/lib/message-pages";
import { expandWindowStart, focusWindow, followedWindow, resolveTranscriptWindow, shiftForPrepend, tailWindowStart, TRANSCRIPT_TAIL_SIZE, TRANSCRIPT_WINDOW_SIZE } from "@/lib/transcript-window";
import { focusComposerOnActivation, shouldFocusComposerOnTranscriptClick } from "@/lib/focus-composer";
import { flashMessage, landInTranscript } from "@/lib/focus-message";
import { useI18n } from "@/lib/i18n";
import { fileOpen, openFile, tapOpen, type FileTap } from "@/lib/open-file";
import { useRoomFilesState } from "@/lib/room-files-state";
import { joinsOutsideCards, placeJoins } from "@/lib/room-joins";
import { isArcadeSkin, useSkin } from "@/lib/skins";
import { logLine } from "@/lib/terminal-skin";
import { useBubbleSwipe } from "@/lib/use-bubble-swipe";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { usePresence } from "@/lib/use-presence";
import { alreadyInLanguage, useRoomTranslation, useTranslationAvailable } from "@/lib/room-translate";
import type { PreviewImage } from "@/lib/media-viewer";
import { isRoomImage, isRoomPicture, roomCopy, sharedFileUrl } from "@/lib/chat-media";
import type { AttachedFile } from "@/lib/composer-attachments";
import { foldedLines, ownerName, roomMessage, type JoinedPerson, type RoomFile, type RoomLine } from "@/lib/team-rooms";
import { catalogModelLabel } from "@/lib/model-chip";
import { useStore } from "@/state/store";
import type { Message, RoomJoin } from "@/state/store-types";

import { AttachedImageGallery } from "./AttachmentPreview";
import { RoomBotAvatar, roomBotFace } from "./Avatar";
import { PlayButton } from "./PlayBar";
import { readingFor } from "@/lib/tts/reading";
import { CopyButton, TimestampLabel } from "./ChatBubble";
import { ChatMarkdown } from "./ChatMarkdown";
import { LinkedText } from "./LinkedText";
import { CouncilCard } from "./CouncilCard";
import { DaySeparator } from "./DaySeparator";
import { FileAttachmentRow } from "./FileAttachmentRow";
import { InlineAudio } from "./InlineAudio";
import { GroupJoinLine, PersonLabel } from "./GroupPeople";
import { JumpToLatest } from "./JumpToLatest";
import { MediaViewerProvider, useMediaViewer } from "./MediaViewerProvider";
import { MediaViewer } from "./MediaViewer";
import { contextClickKind, holdToOpen, isTouchPrimary, keepsNativeMenu, MessageMenu, SelectionMenu, type MessageMenuRequest } from "./MessageMenu";
import { PromptBanner } from "./PromptBanner";
import { hasReactions, ReactionBar, ReactionChips } from "./Reactions";
import { ReplyQuote } from "./ReplyQuote";
import { RoomNotice } from "./RoomNotice";
import { RoomPicture } from "./RoomPicture";
import { MessageBoundary } from "./TurnPresence";

export const roomPictures = (base: string, files: readonly RoomFile[]) =>
  files.filter((file) => !file.deleted && isRoomImage(file)).map((file) => ({ src: sharedFileUrl(base, file), name: file.name }));

/** A sound plays under its name as one a bot links does: at once in a browser, on a tap in the desktop app. */
function RoomFileRow({ base, file, threadId, view }: { base: string; file: RoomFile; threadId?: string; view: (opener: HTMLElement) => (media: PreviewImage) => void }) {
  const [playing, setPlaying] = useState(false);
  const tap: FileTap = { threadId, path: file.name, src: sharedFileUrl(base, file), type: file.type };
  const open = tapOpen(tap);
  const row = <FileAttachmentRow file={{ path: file.id, name: file.name, size: file.bytes }} />;
  if (open === "audio" && (playing || !window.ogb)) return <div data-room-file className="flex flex-col gap-1.5">{row}<InlineAudio src={tap.src!} name={file.name} autoPlay={playing} /></div>;
  return (
    <button
      type="button"
      data-room-file
      onClick={(event) => openFile(tap, open === "video" ? { view: view(event.currentTarget) } : { play: () => setPlaying(true) })}
      className="block w-full rounded-lg text-left hover:bg-raised/50"
    >
      {row}
    </button>
  );
}

/** A line's deleted notes and file rows, below its words; a row opens by the one rule, a clip in the viewer, else in the chat's pane or downloads. */
export function RoomFileRows({ base, files, threadId, className }: { base: string; files: readonly RoomFile[]; threadId?: string; className?: string }) {
  const { t } = useI18n();
  const viewer = useMediaViewer();
  const [shown, setShown] = useState<PreviewImage | null>(null);
  const rows = files.filter((file) => !file.deleted && !isRoomImage(file));
  const view = (opener: HTMLElement) => (media: PreviewImage) => {
    if (viewer) return viewer.open(media, opener);
    opener.focus({ preventScroll: true });
    setShown(media);
  };
  return (
    <>
      {files.filter((file) => file.deleted).map((file) => <div key={file.id} className="text-[13px] text-ink-secondary">{t("teamRoom.fileDeleted")}</div>)}
      {rows.length > 0 && (
        <div className={cn("flex flex-col gap-1.5", className)}>
          {rows.map((file) => <RoomFileRow key={file.id} base={base} file={file} threadId={threadId} view={view} />)}
        </div>
      )}
      {shown && <MediaViewer image={shown} onClose={() => setShown(null)} />}
    </>
  );
}

/** The host's own attached files: each opens the room's copy, as for everyone else. A picture keeps this PC's row, and so does a line saved without copies; one still on its way has nothing to open yet. */
export function HostFileRows({ base, files, message, threadId, className }: { base: string; files: readonly AttachedFile[]; message: Pick<Message, "roomEntryId" | "roomCopies">; threadId: string; className?: string }) {
  if (!files.length) return null;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {files.map((file, index) => {
        const key = `${file.path}:${index}`;
        const copy = roomCopy(files, file, message.roomCopies);
        if (!copy || copy.deleted || isRoomPicture(copy)) {
          const kind = fileOpen(file.path);
          const opens = kind === "picture" || (kind === "pdf" && message.roomEntryId && !copy);
          return <FileAttachmentRow key={key} file={file} threadId={opens ? threadId : undefined} />;
        }
        if (isRoomImage(copy)) return <FileAttachmentRow key={key} file={file} drawing={sharedFileUrl(base, copy)} />;
        return <RoomFileRows key={key} base={base} files={[copy]} threadId={threadId} />;
      })}
    </div>
  );
}

type LineTranslation = ReturnType<typeof useRoomTranslation>;
const noNames = translationNames(null).without;

/** Hands a host row its translation, or null when the line can't be translated; the rows render in a loop. */
export function RoomLineTranslation({ base, entryId, text, withoutNames = noNames, author, canTranslate, children }: { base: string; entryId?: string; text: string; withoutNames?: typeof noNames; author?: string; canTranslate: boolean; children: (translation: LineTranslation | null) => ReactNode }) {
  const { locale } = useI18n();
  const foreign = Boolean(entryId) && Boolean(text.trim()) && !alreadyInLanguage(withoutNames(text, author), locale, text);
  const translation = useRoomTranslation(base, entryId ?? "", locale, text, foreign);
  return <>{children(foreign && (canTranslate || translation.text) ? translation : null)}</>;
}

export function RoomTranslateButton({ translation }: { translation: LineTranslation }) {
  const { t } = useI18n();
  const label = t(translation.visible ? "teamRoom.showOriginal" : "teamRoom.translate");
  return (
    <button
      type="button"
      data-room-translate
      aria-label={label}
      title={label}
      aria-pressed={translation.visible}
      onClick={translation.toggle}
      className="rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
    >
      <Languages size={14} />
    </button>
  );
}

/** `markdown` matches the original's renderer: bot lines are Markdown, person lines are linked text. */
export function RoomTranslationText({ translation, markdown, ...room }: { translation: LineTranslation; markdown: boolean; threadId?: string; roomLinks?: Message["roomLinks"]; roomBase?: string }) {
  const { t } = useI18n();
  if (!translation.visible) return null;
  const text = translation.text ?? "";
  return (
    <div data-room-translation role="status" className="mt-2 border-t border-hairline pt-2">
      {translation.pending ? t("teamRoom.translating") : translation.failed
        ? <button type="button" onClick={() => void translation.retry()} className="text-left text-ink-secondary hover:text-ink">{t("teamRoom.translationFailed")}</button>
        : markdown
          ? <MessageBoundary fallbackText={text}><ChatMarkdown text={text} localLinks={false} {...room} reply /></MessageBoundary>
          : <LinkedText text={text} />}
    </div>
  );
}

/** No `set` hides Pin; `canUnpin` covers the current notice only. */
export interface RoomNoticeControl {
  entryId?: string;
  text?: string;
  canUnpin: boolean;
  set?: (entryId: string | null) => void;
}

export function TeamRoomRow({ threadId, paneId = threadId, ownerSeat, line, mine, named, newDay = false, settled = false, logfile = false, base, authorName, canTranslate = false, quote, onJump, onMenu, onReply, notice, reactionNames, withoutNames = noNames, onReact }: {
  threadId?: string;
  ownerSeat?: boolean;
  /** the chat whose side pane shows a file a line links */
  paneId?: string;
  line: RoomLine; mine: boolean; named: boolean; newDay?: boolean; settled?: boolean; logfile?: boolean; base: string; authorName?: string; canTranslate?: boolean; quote?: RoomLine;
  onJump: (id: string) => void; onMenu: (request: MessageMenuRequest) => void; onReply: (message: Message) => void;
  notice?: RoomNoticeControl; reactionNames?: ReadonlyMap<string, string>; withoutNames?: typeof noNames; onReact?: (message: Message, emoji: string) => void;
}) {
  const { t, locale } = useI18n();
  const foreign = !mine && Boolean(line.text.trim()) && !alreadyInLanguage(withoutNames(line.text, line.author.name), locale, line.text);
  const translation = useRoomTranslation(base, line.entryId ?? line.id, locale, line.text, foreign);
  const showTranslate = foreign && (canTranslate || Boolean(translation.text));
  const pictures = roomPictures(base, line.files);
  const files = line.files.filter((file) => !file.deleted && !isRoomImage(file));
  const rowRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const swiping = useBubbleSwipe({ row: rowRef, bubble: bubbleRef, canReply: true, canTranslate: showTranslate, onReply: () => onReply(roomMessage(line)), onTranslate: translation.toggle });
  const entryId = line.entryId ?? line.id;
  const pinned = notice?.entryId === entryId;
  const message = roomMessage(line);
  const reading = line.author.kind === "bot" ? readingFor(message, threadId ?? base, line.author.name,
    roomBotFace({ name: line.author.name, color: line.color, portrait: line.portrait, mascotStyle: line.mascotStyle })) : undefined;
  const target = { threadId: base, reading, message, copyText: line.text, user: mine, pinned, canPin: Boolean(notice?.set) && (!pinned || notice!.canUnpin), notice: true };
  const content = (
    <>
      {newDay && <DaySeparator at={line.at} />}
      {named && line.author.kind === "bot" ? (
        <div className="mt-1 flex items-center gap-1.5 pl-0.5" data-team-room-bot>
          <RoomBotAvatar bot={{ name: line.author.name, color: line.color, mascotStyle: line.mascotStyle, portrait: line.portrait }} state="happy" size={16} motion="none" motionKey={0} animated={false} />
          <span data-room-speaker className="text-[11px] font-medium text-ink-secondary">{authorName ?? line.author.name}</span>
        </div>
      ) : named && <PersonLabel author={line.author} name={authorName} />}
      <div
        ref={rowRef}
        data-mid={line.id}
        data-team-room-line={mine ? "mine" : "theirs"}
        data-orbit-message={mine ? "user" : line.author.kind === "bot" ? "bot" : "peer"}
        className={cn("group relative flex w-full flex-col outline-none", mine ? "animate-msg-in items-end" : "items-start")}
        tabIndex={-1}
        {...holdToOpen((x, y, opener) => onMenu({ kind: "message", x, y, opener, target }))}
        onContextMenu={(event) => {
          if (isTouchPrimary() || !(event.target instanceof Element)) return;
          const kind = contextClickKind(event.target, event.clientX, event.clientY);
          if (kind === "native") return;
          event.preventDefault();
          event.stopPropagation();
          const point = { x: event.clientX, y: event.clientY, opener: event.currentTarget };
          onMenu(kind === "selection" ? { kind, ...point, text: selectedText() } : { kind, ...point, target });
        }}
        onKeyDown={(event) => {
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          if (event.target instanceof Element && keepsNativeMenu(event.target)) return;
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          onMenu({ kind: "message", x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, opener: event.currentTarget, target });
        }}
      >
        {swiping && <MessageSquareReply aria-hidden size={18} className="pointer-events-none absolute top-1/2 left-1 -translate-y-1/2 text-ink-secondary opacity-0 transition-transform group-data-[swipe=right]:opacity-[var(--bubble-swipe)] group-data-[armed=right]:scale-125 group-data-[armed=right]:text-accent" />}
        {swiping && !mine && <Languages aria-hidden size={18} className="pointer-events-none absolute top-1/2 right-1 -translate-y-1/2 text-ink-secondary opacity-0 transition-transform group-data-[swipe=left]:opacity-[var(--bubble-swipe)] group-data-[armed=left]:scale-125 group-data-[armed=left]:text-accent" />}
        <div ref={bubbleRef} data-orbit-message-body data-strip={hasReactions(message) ? "" : undefined} className="relative w-fit max-w-[min(42rem,78%)] pb-8">
          <div
            data-message-hover-actions
            className={cn("pointer-events-none absolute bottom-0 z-20 flex items-center gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100", mine ? "right-0" : "left-0")}
          >
            {!mine && onReact && <ReactionBar threadId={base} message={message} onPick={(emoji) => onReact(message, emoji)} />}
            {line.text && <CopyButton text={line.text} className="opacity-100" />}
            <PlayButton item={reading} />
            <button
              type="button"
              onClick={() => onReply(roomMessage(line))}
              aria-label={t("chat.replyToMessage")}
              className="rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
              title={t("chat.replyToMessage")}
            >
              <MessageSquareReply size={14} />
            </button>
            {showTranslate && <RoomTranslateButton translation={translation} />}
          </div>
          <div
            data-orbit-message-content
            className={cn(
              "w-fit max-w-full rounded-2xl px-4 py-2.5 text-[15px] leading-relaxed break-words",
              line.author.kind !== "bot" && "whitespace-pre-wrap",
              mine ? "bg-bubble-user text-ink" : "bg-card text-ink",
            )}
          >
            {quote && <div className="mb-2"><ReplyQuote compact message={roomMessage(quote)} fallbackName={quote.author.name} onJump={() => onJump(quote.id)} /></div>}
            <div data-team-room-content>
              {pictures.length > 0 && <AttachedImageGallery pictures={pictures} className={cn(!mine && "justify-start", !line.text && !files.length && "mb-0")} />}
              {line.author.kind === "bot" && line.text.trim()
                ? <MessageBoundary fallbackText={line.text}><ChatMarkdown text={line.text} localLinks={false} localPages={ownerSeat && !line.author.owner} row={line.id} threadId={paneId} roomLinks={line.links} roomBase={base} reply /></MessageBoundary>
                : <LinkedText text={line.text} />}
              {showTranslate && <RoomTranslationText translation={translation} markdown={line.author.kind === "bot"} threadId={paneId} roomLinks={line.links} roomBase={base} />}
              <RoomFileRows base={base} files={line.files} threadId={paneId} className={cn(line.text && "mt-2")} />
            </div>
          </div>
          {(onReact || hasReactions(message)) && <ReactionChips threadId={base} message={message} corner={mine ? "right" : "left"} names={reactionNames} onToggle={(emoji) => onReact?.(message, emoji)} className={cn(!onReact && "pointer-events-none")} />}
        </div>
        <TimestampLabel at={line.at} />
      </div>
    </>
  );
  // Contain the clock and message together so a settled row keeps their shared baseline.
  return (
    <div className="contents" data-room-row data-team-room-row data-settled={settled ? "" : undefined}>
      {logfile ? <div {...logLine(true, line.at, [{ kind: "text", role: line.author.kind === "bot" ? "bot" : "user" }])}>{content}</div> : content}
    </div>
  );
}

const RoomRow = memo(TeamRoomRow);
const lastEntry = (line: RoomLine) => line.message?.roomParts?.at(-1) ?? line.entryId ?? line.id;

function RoomCard({ card, live, opened, renderAnswer, onJump }: { card: NonNullable<RoomLine["card"]>; live?: LiveCouncil; opened?: string; renderAnswer: (id: string) => ReactNode; onJump: (id: string) => void }) {
  const { state } = useStore(["instances"]);
  const rows = card.answers.map(({ id, botId, vote }) => ({ id, turnLineId: card.id, from: { botId }, vote }));
  return (
    <CouncilCard
      view={councilView(card.id, card.council, rows, live)}
      live={live}
      opened={card.answers.find((answer) => answer.id === opened)?.botId}
      renderAnswer={renderAnswer}
      modelName={({ engine, vote }) => vote?.model && catalogModelLabel(state.instances.find((instance) => instance.driverKind === engine), vote.model)}
      onJump={onJump}
    />
  );
}

// Two pages fit in a single measured tail when the window advances.
const ROOM_JUMP_SIZE = TRANSCRIPT_TAIL_SIZE / 2;

export interface RoomEmpty {
  name: string;
  members: readonly string[];
  picture?: string;
  retry?: unknown;
}

/** Follows the newest line while the reader is at the bottom, or just sent one. */
export function TeamRoomTranscript({ threadId, paneId, ownerSeat, lines: given, joins, photoBase, councils, mine, base, label, loading = false, hasMore = false, loadOlder, people = [], hostName, onReply, onReact, reactionNames, notice, empty, heldRef, presence, jumpRef, atEndRef, working = false }: {
  joins?: RoomJoin[]; photoBase?: string;
  threadId?: string;
  paneId?: string;
  ownerSeat?: boolean;
  lines: RoomLine[]; councils?: readonly LiveCouncil[]; mine: (line: RoomLine) => boolean; base: string; label: string; loading?: boolean; hasMore?: boolean; loadOlder?: (beforeCommit: () => void, onFail?: () => void) => void; people?: JoinedPerson[]; hostName?: string; onReply: (message: Message) => void;
  onReact?: (message: Message, emoji: string) => void; reactionNames?: ReadonlyMap<string, string>; notice?: RoomNoticeControl; empty?: RoomEmpty; heldRef?: (slot: HTMLDivElement | null) => void; presence?: ReactNode;
  /** Set to this transcript's jump, for a line tapped outside it. */
  jumpRef?: RefObject<((id: string | null) => void) | null>;
  /** Tells whoever loads the lines whether the reader follows the newest one. */
  atEndRef?: RefObject<boolean>;
  /** A bot of this room works and the room is on screen. */
  working?: boolean;
}) {
  const preview = useChatPreview();
  const ownEnd = useRef(true);
  const atEnd = atEndRef ?? ownEnd;
  // After a restart the first page alone comes in: a reader further up keeps the rows above it until those pages are here again.
  const drawn = useRef(given);
  const kept = hasMore && !atEnd.current ? drawn.current.findIndex((line) => line.id === given[0]?.id) : -1;
  const all = useMemo(() => (kept > 0 ? [...drawn.current.slice(0, kept), ...given] : given), [given, kept]);
  useLayoutEffect(() => { drawn.current = all; });
  const withoutNames = useMemo(() => translationNames(null, [...reactionNames?.values() ?? []]).without, [reactionNames]);
  const folded = useMemo(() => foldedLines(all), [all]);
  const lines = useMemo(() => (folded.size ? all.filter((line) => !folded.has(line.id)) : all), [all, folded]);
  const shownRows = useChatPeekRows();
  const peekSettled = useChatPeekSettled();
  const phone = useIsPhone();
  const skin = useSkin();
  const arcadeBanner = !preview && !loading && isArcadeSkin(skin);
  const arcadeBackdrop = arcadeBanner && (hasMore || lines.length > 0);
  const [emptyIntro, setEmptyIntro] = useState<HTMLDivElement | null>(null);
  const { t } = useI18n();
  const [menu, setMenu] = useState<MessageMenuRequest | null>(null);
  const { value: shownMenu, closing: menuClosing } = usePresence(menu);
  const byId = useMemo(() => new Map(all.map((line) => [line.id, line])), [all]);
  const fileState = useRoomFilesState(base);
  const canTranslate = useTranslationAvailable(base);
  const scrollRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const [behind, setBehind] = useState(false);
  const media = useMemo(() => lines.map((line) => {
    const message = roomMessage(line);
    if (!line.files.length) return message;
    const files = line.files.filter((file) => !fileState.deleted.includes(file.id));
    return { ...message, roomPictures: roomPictures(base, files) };
  }), [lines, base, fileState.deleted]);
  const previousTop = useRef(0);
  const touchY = useRef(0);
  // A finger, wheel or key asking for older lines. It breaks follow only through a scroll that leaves the end.
  const reaching = useRef(false);
  // A finger that went up the chat last; back at the very end it follows again.
  const pulled = useRef(false);
  const [compactWindow, setCompactWindow] = useState(preview || phone);
  const [target, setTarget] = useState<string | null>(null);
  const first = lines[0]?.id;
  const tailSize = compactWindow ? CHAT_PEEK_WINDOW_SIZE : TRANSCRIPT_TAIL_SIZE;
  const pageSize = compactWindow ? CHAT_PEEK_WINDOW_SIZE : TRANSCRIPT_WINDOW_SIZE;
  const full = !compactWindow && !base.startsWith("/api/joined/rooms/") && lines.length <= 2 * TRANSCRIPT_WINDOW_SIZE;
  const opening = { key: base, first, start: full ? 0 : tailWindowStart(lines.length, tailSize), end: null as number | null };
  const [range, setWindow] = useState(opening);
  const beforePage = useRef<TranscriptAnchor | TranscriptScroll | null>(null);
  const remember = useCallback(() => { beforePage.current = captureTranscriptAnchor(scrollRef.current) ?? captureTranscriptScroll(scrollRef.current); }, []);
  useEffect(() => { if (kept > 0) loadOlder?.(remember); }, [kept, loadOlder, remember]);
  if (first !== range.first) {
    const count = range.first ? lines.findIndex(line => line.id === range.first) : -1;
    setWindow(count > 0 ? { ...shiftForPrepend(range, count, !target, pageSize), first } : opening);
  } else if ((range.end ?? lines.length) - range.start > 2 * TRANSCRIPT_WINDOW_SIZE) {
    setWindow(atEnd.current && range.end === null ? followedWindow(range, lines.length) : { ...range, end: range.start + 2 * TRANSCRIPT_WINDOW_SIZE });
  }
  const { visible, startIndex, endIndex, laterCount } = resolveTranscriptWindow(lines, range.start, tailSize, range.end);
  const shownLines = peekRows(visible, shownRows);
  const placed = joins?.length ? placeJoins(joinsOutsideCards(joins, all, folded, lastEntry),
    shownLines.map((line) => ({ id: lastEntry(line), at: line.at })), !hasMore && shownLines[0] === lines[0], !laterCount) : undefined;
  const joinLine = (group?: RoomJoin[]) => group?.length ? <GroupJoinLine joins={group} people={people} photoBase={photoBase} /> : null;
  useLayoutEffect(() => {
    if (preview || phone || !compactWindow) return;
    if (!atEnd.current) remember();
    setCompactWindow(false);
    setWindow(current => ({ ...current, start: base.startsWith("/api/joined/rooms/") || lines.length > 2 * TRANSCRIPT_WINDOW_SIZE
      ? Math.min(current.start, tailWindowStart(lines.length, TRANSCRIPT_TAIL_SIZE)) : 0 }));
  }, [preview, phone, compactWindow, base, lines.length, remember]);
  const loadPage = useCallback((size = pageSize) => {
    if (startIndex > 0) {
      remember();
      setWindow(current => ({ ...current, start: expandWindowStart(startIndex, size) }));
    } else if (!preview && hasMore) loadOlder?.(remember);
  }, [loadOlder, hasMore, preview, startIndex, pageSize, remember]);
  const fill = useCallback(() => {
    const el = scrollRef.current;
    if (peekSettled && !target && el && el.clientHeight > 0 && el.scrollHeight - el.clientHeight < 48) {
      loadPage(Math.min(pageSize, endIndex - startIndex));
    }
  }, [loadPage, peekSettled, pageSize, startIndex, endIndex, target]);
  const advance = useForwardWindow({
    key: base, window: range, shown: media, startIndex, endIndex, scrollRef, previousScrollTop: previousTop,
    setWindow, size: ROOM_JUMP_SIZE, pauseFollow: () => { atEnd.current = false; },
  });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && beforePage.current) {
      if ("id" in beforePage.current) restoreTranscriptAnchor(el, beforePage.current);
      else restoreTranscriptScroll(el, beforePage.current);
      previousTop.current = el.scrollTop;
    }
    beforePage.current = null;
  }, [lines, range]);
  const lastId = lines.at(-1)?.id;
  const landing = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => () => landing.current?.(), []);
  const jump = useCallback((id: string) => setTarget(id), []);
  const jumpToLatest = () => {
    landing.current?.();
    landing.current = undefined;
    setTarget(null);
    atEnd.current = true;
    setBehind(false);
    // what is on the phone's screen stays mounted
    setWindow({ ...opening, start: tailWindowStart(lines.length, compactWindow && laterCount <= tailSize ? Math.min(TRANSCRIPT_TAIL_SIZE, endIndex - startIndex) : tailSize) });
  };
  useLayoutEffect(() => {
    if (jumpRef) jumpRef.current = id => id === null ? jumpToLatest() : jump(id);
  });
  // A box opened in a row holds follow off until the reader scrolls or it closes.
  const revealing = useRef(false);
  useEffect(() => onStopFollow(scrollRef.current, () => { atEnd.current = false; revealing.current = true; }, () => {
    revealing.current = false;
    // a closed box is still in the page here; with it gone the chat may be back at its end
    queueMicrotask(() => {
      const el = scrollRef.current;
      if (!el || atEnd.current || revealing.current || laterCount) return;
      atEnd.current = !newestBelowView(el);
      setBehind(!atEnd.current);
    });
  }), [atEnd, laterCount]);
  const fingerSlack = phone ? FINGER_LEAVES_BOTTOM : BOTTOM_FOLLOW_THRESHOLD;
  const backAtEnd = (el: HTMLElement, within = BOTTOM_FOLLOW_THRESHOLD) => !atEnd.current && !laterCount && !revealing.current && el.scrollHeight - el.scrollTop - el.clientHeight < within;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && atEnd.current) {
      previousTop.current = scrollToFollowBottom(el);
    }
  }, [range.start, range.end, lastId, compactWindow, behind]);
  const place = target && (folded.get(target) ?? target);
  const index = place ? lines.findIndex(line => line.id === place) : -1;
  useLayoutEffect(() => {
    if (!target || index >= 0) return;
    const stop = () => setTarget(current => current === target ? null : current);
    if (hasMore && loadOlder) loadOlder(remember, stop);
    else stop();
  }, [target, index, hasMore, loadOlder, remember]);
  useLayoutEffect(() => {
    if (!target || index < 0) return;
    atEnd.current = false;
    setBehind(true);
    const next = focusWindow(range, lines.length, index, ROOM_JUMP_SIZE);
    if (next !== range) {
      setWindow({ ...range, ...next });
      return;
    }
    const rows = [...(logRef.current?.querySelectorAll<HTMLElement>("[data-mid]") ?? [])];
    const row = rows.find(el => el.dataset.mid === target) ?? rows.find(el => el.dataset.mid === place);
    if (!row?.parentElement || !scrollRef.current) return;
    landing.current?.();
    const unland = landInTranscript(scrollRef.current, row.parentElement, row);
    const unflash = flashMessage(row);
    landing.current = () => { unland(); unflash(); };
    previousTop.current = scrollRef.current.scrollTop;
    row.focus({ preventScroll: true });
    setTarget(null);
  }, [target, place, index, range, lines.length, shownRows]);
  useEffect(fill, [fill, lines]);
  useLayoutEffect(() => { if (startIndex > 0) fill(); }, [fill, startIndex]);
  // Layout scrolls must not disarm follow before pictures finish growing.
  useEffect(() => {
    const el = scrollRef.current;
    const log = logRef.current;
    if (!el || !log || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (atEnd.current) previousTop.current = scrollToFollowBottom(el);
      else if (revealing.current) setBehind(newestBelowView(el));
      if (holdUnderStrip(el, !atEnd.current)) previousTop.current = el.scrollTop;
      fill();
    });
    observer.observe(log);
    observer.observe(el);
    return () => observer.disconnect();
  }, [fill]);
  return (
    <MediaViewerProvider threadId={base} messages={media}>
      {shownMenu?.kind === "message" && <MessageMenu
        key={`${shownMenu.x},${shownMenu.y}`}
        {...shownMenu}
        closing={menuClosing}
        onReply={onReply}
        onPin={(message) => notice?.set?.(notice.entryId === (message.roomEntryId ?? message.id) ? null : message.roomEntryId ?? message.id)}
        onReact={onReact && ((emoji) => onReact(shownMenu.target.message, emoji))}
        onClose={() => setMenu(null)}
      />}
      {notice?.entryId && <RoomNotice base={base} line={lines.find((line) => (line.entryId ?? line.id) === notice.entryId)} text={notice.text} onJump={jump} />}
      {shownMenu?.kind === "selection" && <SelectionMenu key={`${shownMenu.x},${shownMenu.y}`} {...shownMenu} closing={menuClosing} onClose={() => setMenu(null)} />}
      <div data-arcade-banner={arcadeBanner || undefined} data-arcade-backdrop={arcadeBackdrop || undefined} className="relative flex min-h-0 flex-1 flex-col">
      {arcadeBanner && <PromptBanner key={base} transcriptKey={base} cell={phone ? 12 : 14} backdrop={arcadeBackdrop} intro={arcadeBackdrop ? null : emptyIntro} working={working} />}
      <div
        ref={scrollRef}
        data-team-room-transcript
        data-room-transcript={skin === "logfile" || undefined}
        data-orbit-transcript
        // Only a jump's own window is measured: doing it when a reader leaves the bottom grew the rows above and moved the view.
        data-compact-transcript={compactWindow && atEnd.current || laterCount > 0 && visible.length <= TRANSCRIPT_TAIL_SIZE || undefined}
        className={cn("min-h-0 flex-1 overflow-x-hidden overflow-y-auto", arcadeBanner && "isolate")}
        style={{ overflowAnchor: behind ? "auto" : "none" }}
        onWheel={(event) => {
          if (target) setTarget(null);
          reaching.current = event.deltaY < 0 && event.currentTarget.scrollHeight > event.currentTarget.clientHeight;
          if (reaching.current && !event.currentTarget.scrollTop) loadPage();
          reaching.current &&= wheelLeavesBottom(event.currentTarget, event.nativeEvent);
          if (event.deltaY > 0 && backAtEnd(event.currentTarget)) jumpToLatest();
          if (laterCount) advance(event.deltaY > 0);
        }}
        onTouchStart={(event) => {
          const el = event.currentTarget;
          holdFollowForTouch(el, event.nativeEvent, (waited) => { if (waited && atEnd.current) previousTop.current = scrollToFollowBottom(el); });
          touchY.current = event.touches[0]?.clientY ?? 0;
          reaching.current = pulled.current = false;
        }}
        onTouchMove={(event) => {
          if (target) setTarget(null);
          const y = event.touches[0]?.clientY ?? touchY.current;
          const turn = y - touchY.current;
          if (turn > 0) reaching.current = pulled.current = true;
          else if (turn < -4) {
            pulled.current = false;
            if (backAtEnd(event.currentTarget, fingerSlack)) jumpToLatest();
          }
          // a slow finger's small steps down add up before the mark moves along
          if (turn > 0 || turn < -4) touchY.current = y;
        }}
        onTouchEnd={() => { reaching.current = pulled.current = false; }}
        onTouchCancel={() => { reaching.current = pulled.current = false; }}
        onKeyDown={(event) => {
          if (target && ["ArrowUp", "PageUp", "Home", "ArrowDown", "PageDown", "End"].includes(event.key)) setTarget(null);
          if (keyLeavesBottom(event)) reaching.current = event.currentTarget.scrollHeight > event.currentTarget.clientHeight;
        }}
        tabIndex={0}
        onClick={(e) => {
          if (!shouldFocusComposerOnTranscriptClick(e.target, e, window.getSelection()?.isCollapsed ?? true, e.currentTarget)) return;
          focusComposerOnActivation();
        }}
        onCopy={copyNumbered}
        onScroll={(e) => {
          isBottomFollowScroll(e.nativeEvent);
          const left = readerLeavesBottom(e);
          if (keyLeavesBottom(e)) reaching.current = true;
          const el = e.currentTarget;
          const up = el.scrollTop < previousTop.current;
          if (target && el.scrollTop !== previousTop.current) setTarget(null);
          if (laterCount) advance(el.scrollTop > previousTop.current);
          if (reaching.current ? el.scrollHeight - el.scrollTop - el.clientHeight > 0 : left) atEnd.current = false;
          reaching.current = false;
          const held = pulled.current && el.scrollHeight - el.scrollTop - el.clientHeight >= 1;
          if (!laterCount && !revealing.current && !held && shouldResumeBottomFollow({ following: atEnd.current, previousScrollTop: previousTop.current, scrollTop: el.scrollTop, distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight, within: fingerSlack })) atEnd.current = true;
          previousTop.current = el.scrollTop;
          if (!atEnd.current) rememberReadingPlace(el);
          setBehind(!atEnd.current && (!revealing.current || newestBelowView(el)));
          if (!target && el.scrollTop < 80 && (!laterCount || !landing.current || up)) loadPage();
        }}
      >
        <div ref={logRef} data-swipe-list role="log" aria-live="polite" aria-label={label} className={cn("flex w-full flex-col gap-3 px-5 pb-4", CHAT_COLUMN_CLASS)}>
          {fileState.error && <div role="alert" className="text-[13px] text-danger">{t("teamRoom.folderError")}</div>}
          {!preview && empty && !lines.length && !hasMore && (
            <div ref={arcadeBanner ? setEmptyIntro : undefined} data-room-empty className="flex flex-1 flex-col items-center justify-center gap-3 py-24 text-center">
              <RoomPicture src={empty.picture} size={64} retry={empty.retry} />
              <div className="text-[17px] font-semibold text-ink">{empty.name}</div>
              <div className="max-w-[360px] text-[14px] text-ink-secondary">{empty.members.join(", ")}</div>
            </div>
          )}
          {shownLines.map((line, index) => {
            const own = mine(line);
            const before = lines[startIndex + index - 1];
            const named = !own && (!before || before.author.id !== line.author.id || before.author.kind !== line.author.kind);
            const owner = ownerName(line.author, people);
            const authorName = owner ? t("teamRoom.botOwner", { name: line.author.name, owner }) : line.author.kind === "host" ? hostName : people.find((person) => person.id === line.author.id)?.name;
            const visible = !line.files.length ? line : { ...line, files: line.files.map((file) => fileState.deleted.includes(file.id) ? { ...file, deleted: true } : file) };
            const quote = line.replyToId ? byId.get(line.replyToId) : undefined;
            const newDay = !before || new Date(before.at).toDateString() !== new Date(line.at).toDateString();
            const row = <RoomRow logfile={skin === "logfile"} threadId={threadId} paneId={paneId} ownerSeat={ownerSeat} key={line.id} line={visible} mine={own} named={named} newDay={newDay} settled={index < shownLines.length - 1} onReply={onReply} base={base} authorName={authorName} canTranslate={canTranslate} quote={quote} onJump={jump} onMenu={setMenu} notice={notice} reactionNames={reactionNames} withoutNames={withoutNames} onReact={onReact} />;
            const joined = placed?.at.get(index);
            return line.card || joined ? (
              <Fragment key={line.id}>
                {joinLine(joined)}
                {row}
                {line.card && <RoomCard card={line.card} live={councils?.find((asked) => asked.id === line.id)} opened={target ?? undefined} onJump={jump} renderAnswer={(id) => {
                  const answer = byId.get(id);
                  return answer && <RoomRow logfile={skin === "logfile"} threadId={threadId} paneId={paneId} ownerSeat={ownerSeat} line={answer} mine={false} named={false} settled onReply={onReply} base={base} canTranslate={canTranslate} onJump={jump} onMenu={setMenu} notice={notice} reactionNames={reactionNames} withoutNames={withoutNames} onReact={onReact} />;
                }} />}
              </Fragment>
            ) : row;
          })}
          {joinLine(placed?.tail)}
          {heldRef && <div ref={heldRef} className="contents" />}
          {presence}
        </div>
      </div>
      {(behind || laterCount > 0) && <JumpToLatest bottom={8} onJump={jumpToLatest} />}
      </div>
    </MediaViewerProvider>
  );
}
