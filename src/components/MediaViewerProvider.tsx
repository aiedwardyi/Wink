import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CHAT_IMAGE, chatImageBox, rememberChatImage } from "@/lib/chat-image";
import { adjacentMedia, markdownImage, mediaList, type MediaMessage, type MediaReference, type PreviewImage } from "@/lib/media-viewer";
import { useI18n } from "@/lib/i18n";
import { MediaViewer } from "./MediaViewer";
import { MediaFailure } from "./MediaFailure";

const MediaContext = createContext<{
  open: (image: PreviewImage, opener: HTMLElement) => void;
  register: (image: MediaReference) => () => void;
} | null>(null);

export function MediaViewerProvider({ threadId, messages, children }: { threadId: string; messages: readonly MediaMessage[]; children: ReactNode }) {
  const [selected, setSelected] = useState<PreviewImage | null>(null);
  const [rendered, setRendered] = useState<MediaReference[]>([]);
  const [images, setImages] = useState<MediaReference[]>([]);
  const [seenThread, setSeenThread] = useState(threadId);
  if (seenThread !== threadId) {
    setSeenThread(threadId);
    setSelected(null);
    setRendered([]);
  }
  const source = useRef({ messages, rendered });
  source.current = { messages, rendered };
  const open = useCallback((image: PreviewImage, opener: HTMLElement) => {
    opener.focus({ preventScroll: true });
    const list = mediaList(source.current.messages, source.current.rendered, threadId);
    const order = new Map<string, number>();
    document.querySelectorAll<HTMLImageElement>("[data-mid] img").forEach((img, index) => {
      const id = `${img.closest("[data-mid]")?.getAttribute("data-mid")}:${img.getAttribute("src")}`;
      if (!order.has(id)) order.set(id, index);
    });
    const mounted = list.filter((item) => order.has(item.id)).sort((a, b) => a.messageId === b.messageId ? order.get(a.id)! - order.get(b.id)! : 0);
    let index = 0;
    const ordered = list.map((item) => order.has(item.id) ? mounted[index++] : item);
    setImages(ordered);
    const messageId = opener.closest("[data-mid]")?.getAttribute("data-mid");
    setSelected(list.find((item) => item.messageId === messageId && item.src === image.src)
      ?? list.find((item) => item.src === image.src) ?? image);
  }, [threadId]);
  const register = useCallback((image: MediaReference) => {
    setRendered((items) => [...items, image]);
    return () => setRendered((items) => items.filter((item) => item !== image));
  }, []);
  const context = useMemo(() => ({ open, register }), [open, register]);
  useEffect(() => {
    if (!selected) return;
    const sameOrigin = (src: string) => {
      try { return new URL(src, window.location.href).origin === window.location.origin; } catch { return false; }
    };
    for (const direction of [-1, 1]) {
      const adjacent = adjacentMedia(images, selected, direction);
      if (adjacent && sameOrigin(adjacent.src)) new Image().src = adjacent.src;
    }
  }, [images, selected]);
  return <MediaContext.Provider value={context}>
    {children}
    {selected && <MediaViewer image={selected} onClose={() => setSelected(null)}
      previous={Boolean(adjacentMedia(images, selected, -1))} next={Boolean(adjacentMedia(images, selected, 1))}
      onNavigate={(direction) => setSelected((current) => current && (adjacentMedia(images, current, direction) ?? current))} />}
  </MediaContext.Provider>;
}

export function useMediaViewer() {
  return useContext(MediaContext);
}

/** `name`: the file's own, when its address does not carry it. `onOpen` takes the click in place of the viewer; `badge` is drawn over the picture, inside its button. */
export function ReadableImage({ src, displaySrc = src, name, retryPicture, alt = "", onOpen, badge, ...props }: { src?: string; displaySrc?: string; name?: string; retryPicture?: boolean; alt?: string; className?: string; loading?: "lazy"; "data-phone-media"?: string; onOpen?: () => void; onError?: () => void; badge?: ReactNode }) {
  const { t } = useI18n();
  const viewer = useMediaViewer();
  const ref = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] = useState(false);
  const [linked, setLinked] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [restored, setRestored] = useState<{ from: string; url: string }>();
  useEffect(() => {
    if (!failed || failed !== displaySrc) return;
    const shown = (event: Event) => {
      if (!(event instanceof CustomEvent) || event.detail?.src !== src) return;
      setRestored({ from: failed, url: event.detail.url });
      setFailed(undefined);
    };
    window.addEventListener("orbit:picture-shown", shown);
    return () => window.removeEventListener("orbit:picture-shown", shown);
  }, [failed, displaySrc, src]);
  const image = useMemo(() => {
    const found = markdownImage(src, alt);
    return found && { ...found, ...(name && { name }), ...(retryPicture && { retryPicture }) };
  }, [src, alt, name, retryPicture]);
  useLayoutEffect(() => {
    if (ref.current?.closest("a, [data-file-link]")) setLinked(true);
  }, []);
  useEffect(() => {
    const messageId = ref.current?.closest("[data-mid]")?.getAttribute("data-mid");
    if (!viewer || !image || !messageId || linked) return;
    return viewer.register({ ...image, messageId, id: `${messageId}:${image.src}` });
  }, [viewer, image, linked]);
  if (!image || linked) return <img src={displaySrc} alt={alt} {...props} style={chatImageBox(src)} onLoad={rememberChatImage} />;
  return <>
    {failed === displaySrc && <MediaFailure name={image.name} src={image.src} />}
    <button ref={ref} type="button" style={CHAT_IMAGE} className={`${badge ? "relative " : ""}inline-block rounded-lg text-left focus-visible:outline-2 focus-visible:outline-accent`}
      aria-label={t("viewer.open", { name: image.name })}
      onClick={(event) => { event.preventDefault(); event.stopPropagation(); if (onOpen) onOpen(); else if (viewer) viewer.open(image, event.currentTarget); else { event.currentTarget.focus({ preventScroll: true }); setSelected(true); } }}>
      <img key={restored?.url} src={restored && restored.from === displaySrc ? restored.url : displaySrc} alt={alt} {...props} style={chatImageBox(src)} onLoad={(event) => { rememberChatImage(event); setFailed(undefined); }} onError={() => { props.onError?.(); setFailed(displaySrc); }} />
      {badge}
    </button>
    {selected && <MediaViewer image={image} onClose={() => setSelected(false)} />}
  </>;
}
