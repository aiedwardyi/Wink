import { useEffect, useState } from "react";

import { request } from "./api-request";
import { useChatPreview } from "./chat-preview";

export function useRoomFilesState(base: string) {
  const preview = useChatPreview();
  const [state, setState] = useState<{ deleted: string[]; error: string | null }>({ deleted: [], error: null });
  useEffect(() => {
    setState({ deleted: [], error: null });
    if (preview || !base.startsWith("/api/rooms/")) return;
    let alive = true;
    let deleted: string[] = [];
    let sent = 0;
    let applied = 0;
    const refresh = () => {
      const id = ++sent;
      const prior = deleted;
      return request(`${base}/files-state?seen=${prior.length}`).then((next: { deleted: string[]; count?: number; error: string | null }) => {
        if (!alive || id < applied) return;
        applied = id;
        // Older hosts always send the full list. A restarted room can have fewer deletions.
        const current = next.count === undefined || next.count < prior.length ? next.deleted
          : next.deleted.length ? prior.concat(next.deleted) : prior;
        deleted = current;
        setState(state => state.deleted === current && state.error === next.error ? state : { deleted: current, error: next.error });
      }, () => {});
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [base, preview]);
  return state;
}
