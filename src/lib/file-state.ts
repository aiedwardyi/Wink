import { useEffect, useEffectEvent, useState } from "react";

import type { FolderNews } from "../../shared/folders-pane";
import { useConnected } from "@/state/store";
import { useWhenBack } from "./use-when-back";

/** Tells which state an open file is in on its PC, at once and after each change; null once it is gone. */
export function useFileState(src: string | null, tell: (mark: string | null) => void) {
  const [backs, setBacks] = useState(0);
  const told = useEffectEvent(tell);
  useWhenBack(useConnected(), () => setBacks((count) => count + 1));
  useEffect(() => {
    if (!src) return;
    let open = true;
    const stream = new EventSource(src);
    stream.onmessage = (event) => told(JSON.parse(event.data));
    // Refused, not only dropped: the file may have gone while nobody watched it.
    stream.onerror = () => {
      if (stream.readyState === 2) void fetch(src, { headers: { Range: "bytes=0-0" } }).then((res) => { if (open && res.headers.has("x-file-gone")) told(null); }, () => {});
    };
    return () => {
      open = false;
      stream.close();
    };
  }, [src, backs]);
}

/** Tells what changed in a bot's folder, and null where that is not known: after each start, and after too much at once. */
export function useFolderNews(src: string | null, tell: (news: FolderNews | null) => void) {
  const [backs, setBacks] = useState(0);
  const told = useEffectEvent(tell);
  useWhenBack(useConnected(), () => setBacks((count) => count + 1));
  useEffect(() => {
    if (!src) return;
    const stream = new EventSource(src);
    stream.onopen = () => told(null);
    stream.onmessage = (event) => told(JSON.parse(event.data));
    return () => stream.close();
  }, [src, backs]);
}
