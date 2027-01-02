import { useState, type ReactNode } from "react";
import { File as FileIcon } from "lucide-react";

import { showKind, linkedFileSrc } from "@/lib/chat-media";
import { cn } from "@/lib/cn";
import { formatSize, pictureOriginal, savedPictureUrl, type AttachedFile } from "@/lib/composer-attachments";
import { useI18n } from "@/lib/i18n";
import { useThumb } from "@/lib/media-thumbs";
import { openFile, fileOpen } from "@/lib/open-file";
import { usePictureRetry } from "@/lib/use-picture-retry";
import { usePresence } from "@/lib/use-presence";
import { AttachmentPreviewDialog, type PreviewImage } from "./AttachmentPreview";
import { InlineAudio } from "./InlineAudio";
import { useMediaViewer } from "./MediaViewerProvider";

function pictureSrc(file: AttachedFile, threadId?: string): string | null {
  return savedPictureUrl(file) ?? (threadId && showKind(file.path) === "image" ? linkedFileSrc(threadId, file.path) : null);
}

/** A picture shows a thumbnail that opens the viewer; a PC without the file shows the plain row. `drawing` is a room's copy of one. */
export function FileAttachmentRow({ file, threadId, drawing }: { file: AttachedFile; threadId?: string; drawing?: string }) {
  const { t } = useI18n();
  const src = drawing ?? pictureSrc(file, threadId);
  const retry = usePictureRetry(src ?? "");
  const picture = src && !retry.failed ? retry.src : null;
  const size = file.size === undefined ? "" : formatSize(file.size);
  const label = size ? t("chat.fileRow", { name: file.name, size }) : file.name;
  const row = (
    <>
      {picture ? (
        <Thumb src={picture} name={file.name} onError={retry.onError} />
      ) : (
        <FileIcon size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      )}
      <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{file.name}</span>
      {size && <span className="shrink-0 text-[11.5px] text-ink-secondary">{size}</span>}
    </>
  );
  const className = "flex min-w-0 items-center gap-2 rounded-lg border border-hairline/40 px-2.5 py-1.5 whitespace-nowrap";
  const kind = fileOpen(file.path);
  if (!picture && !(threadId && (kind === "pdf" || kind === "audio" || kind === "video" || /\.csv$/i.test(file.path)))) {
    return (
      <div data-file-row aria-label={label} className={className}>
        {row}
      </div>
    );
  }
  return <OpenRow file={file} threadId={threadId} picture={picture} label={label} className={className}>{row}</OpenRow>;
}

function Thumb({ src, name, onError }: { src: string; name: string; onError: () => void }) {
  const thumb = useThumb(src);
  return thumb ? (
    <img src={thumb} alt={name} loading="lazy" onError={onError} className="size-10 shrink-0 rounded-md border border-hairline/40 bg-inset object-cover" />
  ) : (
    <span aria-hidden="true" className="size-10 shrink-0 rounded-md border border-hairline/40 bg-inset" />
  );
}

function OpenRow({ file, threadId, picture, label, className, children }: { file: AttachedFile; threadId?: string; picture: string | null; label: string; className: string; children: ReactNode }) {
  const viewer = useMediaViewer();
  const [open, setOpen] = useState<PreviewImage | null>(null);
  const [playing, setPlaying] = useState("");
  const preview = usePresence(open);
  const tap = (opener: HTMLElement) => {
    const view = (image: PreviewImage) => {
      if (viewer) return viewer.open(image, opener);
      opener.focus({ preventScroll: true });
      setOpen(image);
    };
    if (!picture) return openFile({ path: file.path, threadId }, { view, play: setPlaying });
    const original = threadId && pictureOriginal(file) ? linkedFileSrc(threadId, file.path) : undefined;
    view({ src: picture, original, name: file.name });
  };
  if (playing) return <InlineAudio src={playing} name={file.name} autoPlay />;
  return (
    <>
      <button
        type="button"
        data-file-row
        aria-label={label}
        title={file.name}
        onClick={(event) => tap(event.currentTarget)}
        className={cn(className, "w-full text-left hover:bg-raised/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50")}
      >
        {children}
      </button>
      {preview.value && <AttachmentPreviewDialog image={preview.value} closing={preview.closing} onClose={() => setOpen(null)} />}
    </>
  );
}

export function FileAttachmentRows({ files, threadId, className }: { files: AttachedFile[]; threadId?: string; className?: string }) {
  if (files.length === 0) return null;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {files.map((file, index) => (
        <FileAttachmentRow key={`${file.path}:${index}`} file={file} threadId={threadId} />
      ))}
    </div>
  );
}
