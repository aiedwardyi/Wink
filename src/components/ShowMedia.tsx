import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { File as FileIcon, FileArchive, FileAudio, FileCode, FileSpreadsheet, FileText, Play, Presentation, type LucideIcon } from "lucide-react";

import { formatSize } from "@/lib/composer-attachments";
import { localeTag, useI18n, type MessageKey } from "@/lib/i18n";
import { followJoinedFiles, heldJoinedFiles, useJoinedFileMark } from "@/lib/joined-rooms";
import { FILE_ROW, GAP, HEAD, useMediaGrid, type GridLayout, type GridMonth } from "@/lib/media-grid";
import { heldMedia, loadMedia, mediaMonths, pickKind, pickedKind, withLive, type MediaKind } from "@/lib/media-index";
import { usePictureRetry } from "@/lib/use-picture-retry";
import { useThumb } from "@/lib/media-thumbs";
import { openFile } from "@/lib/open-file";
import { chatMedia, roomMedia, type MediaFile, type MediaSource } from "@/lib/show-media";
import type { KeptTab } from "@/lib/show-pane";
import { joinedRoomIdOf } from "@/lib/team-rooms";
import { InlineAudio } from "./InlineAudio";
import { MediaScrollThumb } from "./MediaScrollThumb";
import { MediaClip } from "./MediaClip";
import { MediaMenu } from "./MediaMenu";
import { MediaViewer } from "./MediaViewer";
import { RoomFilesNotice, RoomMedia, useRoomFilesRemoved, type RoomFiles } from "./RoomMedia";
import { isRealTime } from "../../shared/real-time";

const ROW = "flex w-full min-w-0 items-center gap-3 rounded-lg px-2 text-left text-[13.5px] text-ink hover:bg-raised/60 focus-visible:outline-2 focus-visible:outline-accent";
const KINDS: MediaKind[] = ["photos", "files"];
const ICONS: Array<[RegExp, LucideIcon]> = [
  [/\.(pdf|docx?|txt|md|rtf|odt)$/i, FileText],
  [/\.(xlsx?|csv|ods)$/i, FileSpreadsheet],
  [/\.(pptx?|odp|key)$/i, Presentation],
  [/\.(zip|rar|7z|tar|gz)$/i, FileArchive],
  [/\.(html?|css|jsx?|tsx?|json|py|xml|ya?ml)$/i, FileCode],
  [/\.(mp3|wav|m4a|flac|ogg)$/i, FileAudio],
];

/** The last message that brought room files, and how many of them the room has deleted since. */
function roomFilesMark(messages: MediaSource["messages"]): string | undefined {
  let last: string | undefined;
  let deleted = 0;
  for (const message of messages) {
    if (!message.roomFiles?.length && !message.roomLinks) continue;
    last = message.id;
    for (const file of message.roomFiles ?? []) if (file.deleted) deleted++;
  }
  return last && `${last}:${deleted}`;
}

/** Mounts only while the Media tab is open, so nothing here loads on a keystroke. */
function useMediaFiles({ threadId, messages, roomId, hostedRoomId, joined, filesMark }: MediaSource) {
  const away = joined && joinedRoomIdOf(threadId);
  const [index, setIndex] = useState(() => away ? { files: roomMedia(threadId, away, heldJoinedFiles(away)) } : heldMedia(threadId, roomId));
  const joinedFile = useJoinedFileMark(away && roomId ? roomId : undefined);
  const latest = useMemo(() => joinedFile ?? (roomId || hostedRoomId ? roomFilesMark(messages) : undefined), [roomId, hostedRoomId, messages, joinedFile]);
  const removed = useRoomFilesRemoved(roomId ?? hostedRoomId);

  // A room, or a hosted group's chat, lists again when a new message brings files or the room deletes one.
  useEffect(() => {
    const local = (id: string) => followJoinedFiles(id, files => setIndex({
      files: roomMedia(threadId, id, files), list: roomId ? { files: [], error: "offline" } : undefined,
    }));
    if (away && !roomId) return local(away);
    let stop: (() => void) | undefined;
    let alive = true;
    const mark = roomId ? `${latest}:${removed}:${filesMark}` : undefined;
    loadMedia(threadId, roomId, mark).then((got) => { if (alive) setIndex(got); }, () => {
      if (!alive) return;
      if (away) stop = local(away);
      setIndex((was) => filesMark ? { files: was?.files ?? [], list: { files: [], error: "offline" } } : was ?? { files: [], list: roomId ? { files: [], error: "unreachable" } : undefined });
    });
    return () => { alive = false; stop?.(); };
  }, [threadId, roomId, away, latest, removed, filesMark]);

  const files = useMemo(() => {
    if (roomId || away) return index?.files ?? null;
    const recent = chatMedia(threadId, messages, hostedRoomId);
    return index ? withLive(index.files, recent) : recent.length ? recent : null;
  }, [threadId, roomId, away, hostedRoomId, index, messages]);
  return { files, room: index?.list ?? null };
}

export const ShowMedia = memo(function ShowMedia({ source, maximized, kept }: { source: MediaSource; maximized: boolean; kept?: KeptTab }) {
  const { t } = useI18n();
  const { files, room } = useMediaFiles(source);
  return (
    <div className="verify-watch-frame show-media" data-show-media data-maximized={maximized || undefined} data-kept={kept} inert={kept ? true : undefined} aria-busy={!files || undefined}>
      {files ? <MediaFiles files={files} room={room} pickFor={source.threadId} roomId={source.roomId} /> : <p role="status" className="show-media-empty">{t("show.loading")}</p>}
    </div>
  );
});

/** The Photos and Files list, for a chat's Media tab or a linked folder in Show. `pickFor` keeps its own Photos or Files pick. */
export function MediaFiles({ files, room = null, pickFor, roomId, empty = "show.empty", children }: { files: MediaFile[] | null; room?: RoomFiles | null; pickFor: string; roomId?: string; empty?: MessageKey; children?: ReactNode }) {
  const { t, locale } = useI18n();
  const photos = useMemo(() => files?.filter((file) => file.image || file.video) ?? [], [files]);
  const others = useMemo(() => files?.filter((file) => !file.image && !file.video) ?? [], [files]);
  const [, repaint] = useReducer((n: number) => n + 1, 0);
  const kind: MediaKind = others.length && (!photos.length || pickedKind(pickFor, roomId) === "files") ? "files" : "photos";
  const months = useMemo(() => mediaMonths(kind === "photos" ? photos : others, locale), [kind, photos, others, locale]);
  const day = useMemo(() => new Intl.DateTimeFormat(localeTag(locale), { month: "short", day: "numeric" }), [locale]);
  const images = useMemo(() => photos.filter((file) => file.image || (file.video && file.src)), [photos]);
  // by key: a room's list reloads as new objects whenever someone posts a file
  const [openKey, setOpenKey] = useState<string | null>(null);
  const at = openKey === null ? -1 : images.findIndex((file) => file.key === openKey);
  const open = at >= 0 ? images[at]! : null;
  const openFile = useCallback((file: MediaFile) => setOpenKey(file.key), []);
  const keepFiles = useCallback(() => pickKind(pickFor, roomId, "files"), [pickFor, roomId]);
  const scroller = useRef<HTMLDivElement>(null);
  const { layout, viewport, from, to } = useMediaGrid(scroller, months);
  const choose = (next: MediaKind) => {
    if (next === kind) return;
    pickKind(pickFor, roomId, next);
    scroller.current!.scrollTop = 0;
    repaint();
  };

  return (
    <>
      {room && <RoomFilesNotice list={room} />}
      {photos.length > 0 && others.length > 0 && (
        <div role="tablist" data-media-kinds className="show-media-kinds">
          {KINDS.map((each) => <button key={each} type="button" role="tab" aria-selected={kind === each} onClick={() => choose(each)}>{t(each === "photos" ? "show.photos" : "show.files")}</button>)}
        </div>
      )}
      <div className="show-media-body">
        <div ref={scroller} className="show-media-scroll">
          {files?.length === 0 && <p className="show-media-empty">{t(empty)}</p>}
          {layout.height > 0 && (
            <div data-media-grid style={{ height: layout.height }}>
              {layout.months.map((month) => month.top < to && month.top + month.height > from && (
                <MediaMonthRows key={month.key} month={month} layout={layout} from={from - month.top} to={to - month.top} day={day} onOpen={openFile} onPlay={keepFiles} />
              ))}
            </div>
          )}
          {children}
        </div>
        <MediaScrollThumb scroller={scroller} layout={layout} viewport={viewport} />
      </div>
      {open && (
        <MediaViewer image={{ src: open.preview ?? open.src!, original: open.preview && open.src, name: open.name, video: open.video, retryPicture: open.retryPicture }} onClose={() => setOpenKey(null)} previous={at > 0} next={at < images.length - 1}
          onNavigate={(step) => setOpenKey(images[at + step]?.key ?? open.key)} />
      )}
      <MediaMenu frame={scroller} files={files} roomId={roomId} joined={joinedRoomIdOf(pickFor) === roomId} readOnly={Boolean(room?.error)} />
      {roomId && room && <RoomMedia list={room} />}
    </>
  );
}

const MediaMonthRows = memo(function MediaMonthRows({ month, layout, from, to, day, onOpen, onPlay }: { month: GridMonth<MediaFile>; layout: GridLayout; from: number; to: number; day: Intl.DateTimeFormat; onOpen: (file: MediaFile) => void; onPlay: () => void }) {
  const { columns, cell } = layout;
  const pitch = cell + GAP;
  const rows = Math.ceil(month.images.length / columns);
  const firstCell = Math.max(0, Math.floor((from - HEAD) / pitch)) * columns;
  const endCell = Math.min(rows, Math.ceil((to - HEAD) / pitch)) * columns;
  const filesTop = HEAD + rows * pitch;
  const firstFile = Math.max(0, Math.floor((from - filesTop) / FILE_ROW));
  const endFile = Math.min(month.files.length, Math.ceil((to - filesTop) / FILE_ROW));
  return (
    <section style={{ top: month.top, height: month.height }}>
      <h3 data-media-month className="show-media-month">{month.label}</h3>
      {month.images.slice(firstCell, Math.max(firstCell, endCell)).map((file, n) => {
        const top = HEAD + Math.floor((firstCell + n) / columns) * pitch;
        const left = ((firstCell + n) % columns) * pitch;
        return file.video ? <MediaVideo key={file.key} file={file} top={top} left={left} size={cell} onOpen={onOpen} /> : <MediaCell key={file.key} file={file} top={top} left={left} size={cell} onOpen={onOpen} />;
      })}
      {month.files.slice(firstFile, Math.max(firstFile, endFile)).map((file, n) => <MediaRow key={file.key} file={file} top={filesTop + (firstFile + n) * FILE_ROW} day={day} onPlay={onPlay} />)}
    </section>
  );
});

function MediaCell({ file, top, left, size, onOpen }: { file: MediaFile; top: number; left: number; size: number; onOpen: (file: MediaFile) => void }) {
  const { t } = useI18n();
  const src = file.preview ?? file.src!;
  return (
    <button type="button" data-media-key={file.key} title={file.name} aria-label={t("viewer.open", { name: file.name })} onClick={() => onOpen(file)} style={{ top, left, width: size, height: size }}
      className="absolute overflow-hidden rounded-lg bg-raised focus-visible:outline-2 focus-visible:outline-accent">
      {file.thumb ? <JoinedThumb key={file.thumb} src={file.thumb} name={file.name} />
        : file.retryPicture ? <AttachmentMediaThumb key={src} src={src} /> : <MediaThumb key={src} src={src} />}
    </button>
  );
}

/** Already small on the group's PC. An older PC has only the original, for the tap. */
function JoinedThumb({ src, name }: { src: string; name: string }) {
  const [loaded, setLoaded] = useState<boolean>();
  if (loaded === false) return <span className="block truncate px-2 text-[11px] text-ink-secondary">{name}</span>;
  return <img src={src} alt="" decoding="async" data-loaded={loaded} className="size-full object-cover"
    onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />;
}

/** For a picture that may still be on its way to disk. */
export function AttachmentMediaThumb({ src, lost }: { src: string; lost?: ReactNode }) {
  const retry = usePictureRetry(src);
  return <MediaThumb src={retry.src} lost={lost} onError={retry.onError} />;
}

/** A small preview that fades in; a clip's is its first frame, or nothing. `lost` stands in for a picture that does not load. */
export function MediaThumb({ src, clip, lost, onError }: { src: string; clip?: boolean; lost?: ReactNode; onError?: () => void }) {
  const thumb = useThumb(src, clip);
  const [loaded, setLoaded] = useState("");
  const [failed, setFailed] = useState(false);
  if (!thumb || (clip && thumb === src)) return null;
  return <>
    <img src={thumb} alt="" decoding="async" data-loaded={loaded === thumb || undefined}
      onLoad={() => setLoaded(thumb)} onError={() => { setFailed(true); onError?.(); }} className="size-full object-cover" />
    {failed && loaded !== thumb && lost}
  </>;
}

function MediaVideo({ file, top, left, size, onOpen }: { file: MediaFile; top: number; left: number; size: number; onOpen: (file: MediaFile) => void }) {
  const tile = <><Play size={22} aria-hidden="true" /><span className="w-full truncate text-center text-[11px]">{file.name}</span></>;
  return (
    <MediaOpen file={file} style={{ top, left, width: size, height: size }} view={file.src ? () => onOpen(file) : undefined}
      className="absolute flex flex-col items-center justify-center gap-1.5 overflow-hidden rounded-lg bg-raised px-2 text-ink-secondary focus-visible:outline-2 focus-visible:outline-accent">
      {file.src && file.thumb !== null ? <MediaClip src={file.src} name={file.name}>{tile}</MediaClip> : tile}
    </MediaOpen>
  );
}

function MediaRow({ file, top, day, onPlay }: { file: MediaFile; top: number; day: Intl.DateTimeFormat; onPlay: () => void }) {
  const Icon = ICONS.find(([type]) => type.test(file.name))?.[1] ?? FileIcon;
  const about = [file.size !== undefined && formatSize(file.size), file.sender, isRealTime(file.at) && day.format(file.at)].filter(Boolean).join(" · ");
  return (
    <MediaOpen file={file} style={{ top }} className={ROW} row onPlay={onPlay}>
      <Icon aria-hidden="true" className="size-8 shrink-0 rounded-md bg-raised p-2 text-ink-secondary" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{file.name}</span>
        <span className="block truncate text-[11.5px] text-ink-secondary">{about}</span>
      </span>
    </MediaOpen>
  );
}

/** A tap opens the file by the one rule: a clip in this list's viewer, audio in its row. */
function MediaOpen({ file, style, className, row, view, onPlay, children }: { file: MediaFile; style: CSSProperties; className: string; row?: boolean; view?: () => void; onPlay?: () => void; children: ReactNode }) {
  const [playing, setPlaying] = useState("");
  const props = { "data-media-file": row || undefined, "data-media-key": file.key, style, className };
  const tap = file.tap;
  if (playing) return <div {...props} title={file.name}><InlineAudio src={playing} name={file.name} autoPlay /></div>;
  if (!tap) return <div {...props} title={file.name}>{children}</div>;
  const play = (src: string) => { onPlay?.(); setPlaying(src); };
  return <button type="button" {...props} title={window.ogb && !tap.src ? file.path : file.name} onClick={() => openFile(tap, { view, play })}>{children}</button>;
}
