import { Download, X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { VisitorFile } from "../../shared/visitors";
import type { Room } from "./room";
import { say } from "./words";

export interface Shown { file: VisitorFile; url: string }

export function PictureViewer({ shown, room, onClose }: { shown: Shown; room: Room; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = () => dialog.current?.close();
  useEffect(() => {
    dialog.current?.showModal();
    // The phone's back button closes the picture, not the page.
    history.pushState({ picture: true }, "");
    window.addEventListener("popstate", close);
    return () => {
      window.removeEventListener("popstate", close);
      if ((history.state as { picture?: boolean } | null)?.picture) history.back();
    };
  }, []);
  return (
    <dialog ref={dialog} className="viewer" aria-label={shown.file.name} onClose={onClose} onClick={close}>
      {shown.file.type.startsWith("video/")
        ? <video src={shown.url} aria-label={shown.file.name} controls playsInline autoPlay onClick={(event) => event.stopPropagation()} />
        : <img src={shown.url} alt={shown.file.name} />}
      <div onClick={(event) => event.stopPropagation()}>
        <button type="button" className="icon" aria-label={say("save")} title={say("save")} onClick={() => void room.openFile(shown.file.id).then((url) => location.assign(url), () => {})}><Download size={20} aria-hidden /></button>
        <button type="button" className="icon" aria-label={say("close")} title={say("close")} onClick={close}><X size={22} aria-hidden /></button>
      </div>
    </dialog>
  );
}
