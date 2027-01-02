import { useEffect, useRef, useState } from "react";

import { api, useStoreSource, type Action, type AppState } from "@/state/store";
import type { SearchHit } from "./search-hit";
import { serverWords } from "./server-error-text";
import { listedGroups, listedSearchHits, searchChannels } from "./sidebar-order";
import { useAskAgain } from "./use-when-back";

function changed(hits: SearchHit[], action: Action, before: AppState) {
  if (action.type === "hydrate") return before.hydrated;
  if (action.type === "messagePatched") return hits.some(hit => hit.threadId === action.threadId && hit.messageId === action.message.id);
  if (action.type === "deleteBot") return hits.some(hit => hit.botId === action.botId);
  if (action.type === "groupDeleted") return hits.some(hit => hit.groupId === action.groupId);
  if (action.type !== "botPatched" && action.type !== "groupPatched") return false;
  const { id, threadId, tasks } = action.type === "botPatched" ? action.bot : action.group;
  if (!tasks) return false;
  const previous = (action.type === "botPatched" ? before.bots : before.groups).find(row => row.id === id);
  return hits.some(hit => (hit.botId ?? hit.groupId) === id && hit.threadId !== threadId
    && (previous?.threadId === hit.threadId || previous?.tasks?.some(task => task.threadId === hit.threadId))
    && !tasks.some(task => task.threadId === hit.threadId));
}

export function useMessageSearch(query: string, first: number) {
  const { get, subscribe } = useStoreSource();
  const [page, setPage] = useState<{ query: string; hits: SearchHit[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const run = useRef<((expand?: boolean) => void) | null>(null);
  const asking = useAskAgain(() => run.current?.());

  useEffect(() => {
    setPage(null);
    setMore(false);
    setError(null);
    if (!query) return;
    const request = new AbortController();
    let groups = get().groups;
    let shown: SearchHit[] | undefined;
    let limit = first, loaded = first;
    let busy = false, pending = false;
    const search = async (expand = false) => {
      if (expand) { limit = 100; setMore(false); }
      if (busy) { pending = true; return; }
      busy = true;
      do {
        pending = false;
        setError(null);
        const settled = asking();
        try {
          const result = await api(`/api/search?q=${encodeURIComponent(query)}&limit=${limit}${searchChannels(groups)}`, { signal: request.signal });
          if (request.signal.aborted) return;
          if (pending) continue;
          const hits: SearchHit[] = result.hits ?? [];
          shown = listedSearchHits(hits, groups);
          loaded = limit;
          setPage({ query, hits });
          setMore(limit === first && Boolean(result.more));
        } catch (error) {
          if (request.signal.aborted) return;
          if (pending) continue;
          if (limit !== loaded) { limit = loaded; setMore(true); }
          setError(serverWords(error));
          settled();
        }
      } while (pending);
      busy = false;
    };
    run.current = search;
    void search();
    const off = subscribe((state, action, before) => {
      const channelsChanged = groups !== state.groups && state.groups.some((group, i) => {
        if (!group.dm || group === groups[i]) return false;
        const was = groups[i]?.id === group.id ? groups[i] : groups.find(row => row.id === group.id);
        return was !== group && listedGroups([group]).length && (!was || !listedGroups([was]).length);
      });
      groups = state.groups;
      if (channelsChanged || (shown && action && before && changed(shown, action, before))) void search();
    });
    return () => {
      off();
      run.current = null;
      request.abort();
    };
  }, [query, first, asking, get, subscribe]);

  return { hits: page?.query === query ? page.hits : null, error, more, showMore: () => run.current?.(true) };
}
