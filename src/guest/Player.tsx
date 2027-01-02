import { Download, Play } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { VisitorFile } from "../../shared/visitors";
import "./player.css";
import type { Room } from "./room";
import { say } from "./words";

/** Closes the one that plays: each open player holds one of the browser's six ways to the PC, and the chat needs one. */
let closeOther: (() => void) | undefined;

/** A video or a sound in the browser's own player. Nothing of it is loaded before the tap; `children` stands there when the browser cannot play it. */
export function Player({ file, room, size, children }: { file: VisitorFile; room: Room; size: string; children: ReactNode }) {
  const [url, setUrl] = useState<string>();
  const [problem, setProblem] = useState<"playFailed" | "downloadFailed" | "unplayable">();
  useEffect(() => {
    if (!url) return;
    const close = () => setUrl(undefined);
    closeOther?.();
    closeOther = close;
    return () => { if (closeOther === close) closeOther = undefined; };
  }, [url]);
  if (file.deleted || problem === "unplayable") return children;
  const open = (how: "open" | "play", go: (url: string) => void) => {
    setProblem(undefined);
    room.openFile(file.id, how).then(go, () => setProblem(how === "play" ? "playFailed" : "downloadFailed"));
  };
  const failed = (code: number | undefined) => {
    setUrl(undefined);
    setProblem(code === MediaError.MEDIA_ERR_NETWORK ? "playFailed" : "unplayable");
  };
  const player = { src: url, controls: true, autoPlay: true, "aria-label": file.name };
  if (url && file.type.startsWith("audio/")) return <figure className="player player-sound"><figcaption>{file.name}</figcaption><audio {...player} onError={(event) => failed(event.currentTarget.error?.code)} /></figure>;
  // Sound without a picture: this browser does not know the video's format.
  if (url) return <video className="player" {...player} playsInline onError={(event) => failed(event.currentTarget.error?.code)} onLoadedMetadata={(event) => { if (!event.currentTarget.videoWidth) failed(undefined); }} />;
  return (
    <div className="file media">
      <button type="button" className="media-play" aria-label={say("play", { name: file.name })} onClick={() => open("play", setUrl)}>
        <i><Play size={17} fill="currentColor" aria-hidden /></i>
        <span><b>{file.name}</b><small>{problem ? say(problem) : size}</small></span>
      </button>
      <button type="button" className="media-save" aria-label={say("download", { name: file.name })} title={say("download", { name: file.name })} onClick={() => open("open", (at) => location.assign(at))}><Download size={17} aria-hidden /></button>
    </div>
  );
}
