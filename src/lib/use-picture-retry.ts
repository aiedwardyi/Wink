import { useEffect, useRef, useState } from "react";
import { attachmentPictureName } from "../../shared/markdown-pictures";

const LANDED = "orbit:picture-landed";

function pictureSrc(src: string, attempt: number): string {
  if (attempt <= 0) return src;
  return `${src}${src.includes("?") ? "&" : "?"}retry=${attempt}`;
}

/** A picture's file is here. Without a name, news may have been missed, so every picture still waiting asks again. */
export function pictureLanded(name?: string): void {
  window.dispatchEvent(new CustomEvent(LANDED, { detail: name }));
}

export function usePictureRetry(src: string) {
  const [attempt, setAttempt] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const [seen, setSeen] = useState(src);
  const landed = useRef(false);
  if (seen !== src) {
    landed.current = false;
    setSeen(src);
    setAttempt(0);
    setWaiting(false);
  }
  const retryNow = () => {
    setWaiting(false);
    setAttempt((current) => current + 1);
  };
  const onError = () => {
    // The file landed while this request was still out, so its failure is stale.
    if (landed.current) {
      landed.current = false;
      retryNow();
    } else setWaiting(true);
  };
  // The other PC's picture can land long after its message: the server says when the file is here.
  const name = attachmentPictureName(src.split("?")[0]!);
  useEffect(() => {
    if (!name) return;
    const onLanded = (event: Event) => {
      if (!(event instanceof CustomEvent) || (event.detail ?? name) !== name) return;
      if (waiting) retryNow();
      else landed.current = true;
    };
    window.addEventListener(LANDED, onLanded);
    return () => window.removeEventListener(LANDED, onLanded);
  }, [name, waiting]);
  return { src: pictureSrc(src, attempt), failed: waiting, onError, retryNow };
}
