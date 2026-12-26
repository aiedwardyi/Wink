import { useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { FileText, Globe, Image as ImageIcon, PanelRight, Play } from "lucide-react";

import { useI18n } from "@/lib/i18n";
import { usePictureRetry } from "@/lib/use-picture-retry";
import { useThumb } from "@/lib/media-thumbs";
import { fileOpen, openFile, openInApp, paneKind, type FileHands } from "@/lib/open-file";
import { linkedFileSrc, showKind, showName, useShowItem } from "@/lib/show-pane";

import { InlineAudio } from "./InlineAudio";
import { FileMenu, type FileMenuAt } from "./MediaMenu";
import { useMediaViewer } from "./MediaViewerProvider";

export const BADGE = "absolute flex size-5 items-center justify-center rounded-full bg-black/55 text-white";

export function useSeen(ref: RefObject<HTMLElement | null>, watch: boolean): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!watch || seen || !node) return;
    if (typeof IntersectionObserver === "undefined") return setSeen(true);
    // a page that moves in its first frames reports twice at once: off screen, then on it
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setSeen(true); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, watch, seen]);
  return seen;
}

/** A bot's file in chat; lit while the pane shows it. A tap opens it by the one rule, or hands that to `onOpen`; a clip with no frame to show skips the viewer. `bare` leaves out a picture the chat already shows. */
export function ShowCard({ threadId, path, note, room, pictureSrc, onOpen, bare = false }: { threadId: string; path: string; /** tells it from another file of its name */ note?: string; /** a group's copy: its address and sniffed type */ room?: { src: string; type: string }; pictureSrc?: string; onOpen?: (hands: FileHands) => void; bare?: boolean }) {
  const { t } = useI18n();
  const shown = useShowItem();
  const kind = pictureSrc ? "image" : paneKind(path);
  const named = pictureSrc ? "image" : showKind(path);
  const name = showName(path);
  const lit = shown?.threadId === threadId && shown.path === path && (!room || shown.src === room.src);
  const [menuAt, setMenuAt] = useState<FileMenuAt | null>(null);
  const [playing, setPlaying] = useState("");
  const viewer = useMediaViewer();
  const box = useRef<HTMLSpanElement>(null);
  const source = room?.src ?? linkedFileSrc(threadId, path);
  const clip = !pictureSrc && fileOpen(name) === "video" ? source : "";
  const seen = useSeen(box, Boolean(clip));
  const thumb = useThumb(clip, true, !clip || !seen);
  const poster = clip && thumb !== clip ? thumb : undefined;
  const menu = (event: MouseEvent<HTMLElement>) => {
    if (room || !window.ogb?.openFile) return;
    event.preventDefault();
    event.stopPropagation();
    setMenuAt({ x: event.clientX, y: event.clientY, opener: event.currentTarget });
  };
  if (playing) return <InlineAudio src={playing} autoPlay />;
  return (
    <>
      <button
        type="button"
        data-show-card
        data-showing={lit || undefined}
        aria-pressed={kind ? lit : undefined}
        aria-label={t(kind ? "show.card" : "show.openCard", { name })}
        title={path}
        onClick={(event) => {
          const opener = event.currentTarget;
          const hands: FileHands = { view: viewer && (!clip || poster) ? (media) => viewer.open(media, opener) : undefined, play: setPlaying, opener };
          if (onOpen) onOpen(hands);
          else openFile({ threadId, path, ...room }, hands);
        }}
        onContextMenu={menu}
        className="my-0.5 flex w-full max-w-[320px] min-w-0 items-center gap-2.5 rounded-xl border border-hairline/40 bg-raised/50 p-1.5 pr-2.5 text-left align-middle hover:bg-raised data-showing:border-accent/70 data-showing:bg-raised data-showing:ring-1 data-showing:ring-accent/40"
      >
        <span ref={box} className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-inset text-ink-secondary">
          {named === "image" && !bare ? (pictureSrc ? <SavedCardPicture src={pictureSrc} /> : <img src={source} alt="" loading="lazy" className="size-full object-cover" />)
            : poster ? <>
              <img src={poster} alt="" decoding="async" className="size-full object-cover" />
              <span data-play-badge className={BADGE}>
                <Play size={9} aria-hidden="true" className="ml-px fill-current" />
              </span>
            </>
            : named === "page" ? <Globe size={18} /> : named === "image" ? <ImageIcon size={18} /> : <FileText size={18} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-ink">{name}</span>
          <span className="block truncate text-[11.5px] text-ink-secondary">{named ? t(`show.kind.${named}`) : name.slice(name.lastIndexOf(".") + 1).toUpperCase()}{note && ` · ${note}`}</span>
        </span>
        {kind && <PanelRight data-show-icon size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
      </button>
      <FileMenu at={menuAt} path={path} src={pictureSrc} onOpen={() => pictureSrc ? openFile({ threadId, path, src: pictureSrc, picture: true }) : void openInApp(path).catch(() => {})} onClose={() => setMenuAt(null)} />
    </>
  );
}

function SavedCardPicture({ src }: { src: string }) {
  const retry = usePictureRetry(src);
  return <img src={retry.src} onError={retry.onError} alt="" loading="lazy" className="size-full object-cover" />;
}
