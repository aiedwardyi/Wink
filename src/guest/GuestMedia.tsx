import { FileText, Play, RotateCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { VisitorMedia, VisitorMediaKind, VisitorMediaRow } from "../../shared/visitors";
import { MediaScrollThumb } from "@/components/MediaScrollThumb";
import { FILE_ROW, GAP, HEAD, groupMedia, useMediaGrid } from "@/lib/media-grid";
import type { Door } from "./door";
import type { Feed } from "./feed";
import { usePage } from "./pages";
import { isPicture, usePicture } from "./parts";
import type { Room } from "./room";
import type { Shown } from "./Viewer";
import { locale, say, times } from "./words";

const kinds = ["photos", "files"] as const;
const day = times({ month: "short", day: "numeric" });

export function filesFor(rows: VisitorMediaRow[], feed: Feed, kind: VisitorMediaKind) {
  const bySeq = new Map(rows.map((row) => [row.seq, row]));
  for (const line of feed.lines) {
    if (line.files || bySeq.has(line.seq)) bySeq.set(line.seq, { ...line, files: line.files ?? [] });
  }
  const seen = new Set<string>();
  return [...bySeq.values()].sort((a, b) => b.seq - a.seq).flatMap(({ at, files }) => files.flatMap((file) => {
    if (file.deleted || feed.deleted?.has(file.id) || seen.has(file.id)) return [];
    const image = isPicture(file);
    const video = file.type.startsWith("video/");
    if ((image || video) !== (kind === "photos")) return [];
    seen.add(file.id);
    return [{ ...file, at, image, video }];
  }));
}

type File = ReturnType<typeof filesFor>[number];
type MediaProps = { door: Door; feed: Feed; room: Room; onShow: (shown: Shown) => void };

function Tile({ file, style, room, onShow }: Pick<MediaProps, "room" | "onShow"> & { file: File; style: CSSProperties }) {
  const { url, failed, again } = usePicture(room.pictures, file.image ? `thumb/${file.id}` : undefined);
  const [error, setError] = useState(false);
  const open = async () => {
    setError(false);
    try {
      const address: (id: string, how: "play") => Promise<string> = room.openFile;
      const url = file.video ? await address(file.id, "play") : await room.pictures.get(`files/${file.id}`);
      onShow({ file, url });
    } catch { setError(true); }
  };
  return (
    <button type="button" className="guest-tile" title={file.name} aria-label={say("picture", { name: file.name })} style={style} onClick={failed ? again : open}>
      {file.video ? <><Play size={22} aria-hidden /><span>{file.name}</span></> : url && <img src={url} alt="" onLoad={(event) => event.currentTarget.dataset.loaded = ""} />}
      {(failed || error) && <RotateCw size={18} aria-label={say("pictureFailed")} />}
    </button>
  );
}

function FileRow({ file, top, room }: { file: File; top: number; room: Room }) {
  const [failed, setFailed] = useState(false);
  const page = usePage(file);
  const size = file.bytes < 1024 * 1024 ? `${Math.max(1, Math.round(file.bytes / 1024))} KB` : `${(file.bytes / 1024 / 1024).toFixed(1)} MB`;
  return (
    <button type="button" className="guest-file" data-media-file style={{ top }} onClick={page ?? (() => room.openFile(file.id).then((url) => location.assign(url), () => setFailed(true)))}>
      <FileText size={32} aria-hidden /><span>{file.name}<small>{failed ? say("downloadFailed") : `${size} · ${day.format(file.at)}`}</small></span>
    </button>
  );
}

function useRows(door: Door, kind: VisitorMediaKind, connected: boolean) {
  const [pages, setPages] = useState<VisitorMedia>({ rows: [], more: false });
  const [before, setBefore] = useState<number>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!connected) return;
    let gone = false;
    door.media(kind, before).then((page) => {
      if (!gone) setPages((held) => before ? { ...page, rows: [...held.rows, ...page.rows] } : page);
    }, () => { if (!gone) setFailed(true); });
    return () => void (gone = true);
  }, [door, kind, before, connected]);
  return { ...pages, failed, older: () => setBefore(pages.rows.at(-1)?.seq) };
}

export function GuestMedia({ feed, room, door, onShow }: MediaProps) {
  const [pick, setPick] = useState<VisitorMediaKind>("photos");
  const scroller = useRef<HTMLDivElement>(null);
  const photos = useRows(door, "photos", room.now().link === "live");
  const other = useRows(door, "files", room.now().link === "live");
  const pictures = useMemo(() => filesFor(photos.rows, feed, "photos"), [photos.rows, feed]);
  const files = useMemo(() => filesFor(other.rows, feed, "files"), [other.rows, feed]);
  const kind = files.length && (!pictures.length || pick === "files") ? "files" : "photos";
  const months = useMemo(() => groupMedia(kind === "photos" ? pictures : files, locale), [kind, pictures, files]);
  const { layout, viewport, from, to } = useMediaGrid(scroller, months);
  const { columns, cell } = layout;
  const pitch = cell + GAP;
  const page = kind === "photos" ? photos : other;
  useEffect(() => {
    if (page.more && viewport && to >= layout.height) page.older();
  }, [page, viewport, to, layout.height]);
  return (
    <>
      {pictures.length > 0 && files.length > 0 && (
        <div role="tablist" className="show-media-kinds">
          {kinds.map((each) => <button key={each} type="button" role="tab" aria-selected={kind === each} onClick={() => {
            setPick(each);
            scroller.current!.scrollTop = 0;
          }}>{say(each)}</button>)}
        </div>
      )}
      <div className="show-media-body">
        <div className="show-media-scroll" ref={scroller}>
          <div data-media-grid style={{ height: layout.height }}>
            {layout.months.map((month) => {
              if (month.top >= to || month.top + month.height <= from) return null;
              const rows = kind === "photos" ? month.images : month.files;
              const count = kind === "photos" ? columns : 1;
              const height = kind === "photos" ? pitch : FILE_ROW;
              const first = Math.max(0, Math.floor((from - month.top - HEAD) / height)) * count;
              const end = Math.max(first, Math.ceil((to - month.top - HEAD) / height) * count);
              return (
                <section key={month.key} style={{ top: month.top, height: month.height }}>
                  <h3 className="show-media-month">{month.label}</h3>
                  {rows.slice(first, end).map((file, i) => {
                    const top = HEAD + Math.floor((first + i) / count) * height;
                    return kind === "photos"
                      ? <Tile key={file.id} file={file} room={room} onShow={onShow} style={{ top, left: (i % columns) * pitch, width: cell, height: cell }} />
                      : <FileRow key={file.id} file={file} top={top} room={room} />;
                  })}
                </section>
              );
            })}
          </div>
        </div>
        <MediaScrollThumb scroller={scroller} layout={layout} viewport={viewport} />
      </div>
    </>
  );
}
