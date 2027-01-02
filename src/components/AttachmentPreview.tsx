// Saved paths resolve through the attachment route before loading.
import { useEffect, useMemo, useState } from "react";
import { ImageOff, Maximize2 } from "lucide-react";
import { CHAT_IMAGE, chatImageBox, rememberChatImage, rememberSentImage, sentImageBox } from "@/lib/chat-image";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { usePictureRetry } from "@/lib/use-picture-retry";
import { usePresence } from "@/lib/use-presence";
import { previewImage, type PreviewImage } from "@/lib/media-viewer";
import { MediaViewer } from "./MediaViewer";
import { useMediaViewer } from "./MediaViewerProvider";

export { previewImage, type PreviewImage };
export const AttachmentPreviewDialog = MediaViewer;

function Thumbnail({ image, onPreview }: { image: PreviewImage; onPreview: (opener: HTMLElement) => void }) {
  const { t } = useI18n();
  const retry = usePictureRetry(image.src);
  if (retry.failed) {
    return (
      <button
        type="button"
        onClick={retry.retryNow}
        className="flex size-[72px] items-center justify-center rounded-lg border border-hairline/40 bg-inset text-ink-secondary"
        aria-label={t("viewer.missing")}
      >
        <ImageOff size={16} />
      </button>
    );
  }
  const { width, aspectRatio } = sentImageBox(image.src);
  return (
    <button
      onClick={(event) => onPreview(event.currentTarget)}
      style={{ width }}
      className="group/image relative block max-w-[260px] overflow-hidden rounded-lg border border-hairline/40 bg-inset text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
      aria-label={t("viewer.previewAttached", { name: image.name })}
      title={t("viewer.preview", { name: image.name })}
    >
      <img
        src={retry.src}
        alt={image.name}
        loading="lazy"
        onLoad={(event) => rememberSentImage(image.src, event.currentTarget)}
        onError={retry.onError}
        style={{ aspectRatio }}
        className="block max-h-[220px] w-full object-cover transition-transform group-hover/image:scale-[1.015]"
      />
      <span className="absolute right-1.5 top-1.5 flex size-7 items-center justify-center rounded-full bg-black/55 text-white opacity-0 backdrop-blur-sm transition-opacity group-hover/image:opacity-100 group-focus-visible/image:opacity-100">
        <Maximize2 size={13} />
      </span>
    </button>
  );
}

export function AttachedImageGallery({ sent, pictures, className }: { sent?: { images: string[]; names: Record<string, string> }; pictures?: PreviewImage[]; className?: string }) {
  const viewer = useMediaViewer();
  const images = useMemo(() => pictures ?? (sent?.images ?? []).flatMap((path) => {
    const image = previewImage(path, sent?.names[path]);
    return image ? [image] : [];
  }), [sent, pictures]);
  const [selected, setSelected] = useState<PreviewImage | null>(null);
  const preview = usePresence(selected);
  if (images.length === 0) return null;
  return (
    <>
      <div className={cn("mb-2 flex flex-wrap justify-end gap-2", className)}>
        {images.map((image, index) => (
          <Thumbnail key={`${image.src}:${index}`} image={image} onPreview={(opener) => { if (viewer) viewer.open(image, opener); else { opener.focus({ preventScroll: true }); setSelected(image); } }} />
        ))}
      </div>
      {preview.value && <AttachmentPreviewDialog image={preview.value} closing={preview.closing} onClose={() => setSelected(null)} />}
    </>
  );
}

/** A show_image message. A synced row whose file never reached this machine keeps its caption. */
export function ShownImage({ name, picture, caption, messageId }: { name?: string; picture?: PreviewImage; caption?: string; messageId?: string }) {
  const viewer = useMediaViewer();
  const src = picture?.src;
  const pictureName = picture?.name;
  const image = useMemo(() => {
    const image = src && pictureName ? { src, name: pictureName } : name ? previewImage(name) : null;
    return image ? { ...image, caption } : null;
  }, [name, src, pictureName, caption]);
  useEffect(() => {
    if (!viewer || !src || !image || !messageId) return;
    return viewer.register({ ...image, messageId, id: `${messageId}:${image.src}` });
  }, [viewer, src, image, messageId]);
  const { t } = useI18n();
  const retry = usePictureRetry(image?.src ?? "");
  const [open, setOpen] = useState(false);
  const preview = usePresence(open && image);
  return (
    <div className="flex flex-col items-start gap-1">
      {image && !retry.failed ? (
        <button
          type="button"
          onClick={(event) => { if (viewer) viewer.open(image, event.currentTarget); else { event.currentTarget.focus({ preventScroll: true }); setOpen(true); } }}
          aria-label={t("viewer.openImage", { name: image.name })}
          title={t("viewer.openTitle", { name: image.name })}
          style={CHAT_IMAGE}
          className="block w-fit cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
        >
          <img
            src={retry.src}
            alt={caption || image.name}
            loading="lazy"
            onLoad={rememberChatImage}
            onError={retry.onError}
            style={chatImageBox(retry.src)}
            className="block rounded-2xl border border-hairline/40"
          />
        </button>
      ) : image ? (
        <button
          type="button"
          onClick={retry.retryNow}
          className="flex items-center gap-2 rounded-2xl border border-hairline/40 bg-inset px-3 py-2 text-[12.5px] text-ink-secondary"
        >
          <ImageOff size={14} />
          {t("viewer.missing")}
        </button>
      ) : (
        <div
          role="status"
          className="flex items-center gap-2 rounded-2xl border border-hairline/40 bg-inset px-3 py-2 text-[12.5px] text-ink-secondary"
        >
          <ImageOff size={14} />
          {t("viewer.missing")}
        </div>
      )}
      {caption && <p data-image-caption className="max-w-[min(42rem,78%)] px-1 text-[13px] text-ink-secondary">{caption}</p>}
      {preview.value && <AttachmentPreviewDialog image={preview.value} closing={preview.closing} onClose={() => setOpen(false)} />}
    </div>
  );
}
