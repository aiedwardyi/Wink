import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { attachmentPictureName } from "../../shared/markdown-pictures";

const PICTURE_RETRY_MS = [5_000, 15_000, 45_000];

function pictureSrc(src: string, attempt: number): string {
  if (attempt <= 0) return src;
  return `${src}${src.includes("?") ? "&" : "?"}retry=${attempt}`;
}

export function usePictureRetry(src: string) {
  const [attempt, setAttempt] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const [seen, setSeen] = useState(src);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const landed = useRef(false);
  if (seen !== src) {
    landed.current = false;
    setSeen(src);
    setAttempt(0);
    setWaiting(false);
  }
  useLayoutEffect(() => () => clearTimeout(timer.current), [src]);
  const onError = () => {
    clearTimeout(timer.current);
    // The file landed while this request was still out, so its failure is stale.
    if (landed.current) {
      landed.current = false;
      setAttempt((current) => current + 1);
      return;
    }
    const delay = PICTURE_RETRY_MS[attempt];
    setWaiting(true);
    if (delay === undefined) return;
    timer.current = setTimeout(() => {
      setWaiting(false);
      setAttempt((current) => current + 1);
    }, delay);
  };
  const retryNow = () => {
    clearTimeout(timer.current);
    setWaiting(false);
    setAttempt((current) => current + 1);
  };
  // The other PC's picture can land long after its message: the server says when the file is here.
  const name = attachmentPictureName(src.split("?")[0]!);
  useEffect(() => {
    if (!name) return;
    const onLanded = (event: Event) => {
      if (!(event instanceof CustomEvent && name && event.detail === name)) return;
      if (waiting) retryNow();
      else landed.current = true;
    };
    window.addEventListener("orbit:picture-landed", onLanded);
    return () => window.removeEventListener("orbit:picture-landed", onLanded);
  }, [name, waiting, retryNow]);
  return { src: pictureSrc(src, attempt), failed: waiting, onError, retryNow };
}
