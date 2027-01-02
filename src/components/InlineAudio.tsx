import { useState } from "react";
import { MediaFailure } from "./MediaFailure";

/** The chat's audio player; a tap on an audio file anywhere else plays it in one of these. */
export function InlineAudio({ src, name, autoPlay }: { src: string; name: string; autoPlay?: boolean }) {
  const [failed, setFailed] = useState<string>();
  if (failed === src) return <MediaFailure name={name} src={src} />;
  return <audio src={src} controls autoPlay={autoPlay} onError={() => setFailed(src)} data-phone-media="audio" className="max-w-full" />;
}
