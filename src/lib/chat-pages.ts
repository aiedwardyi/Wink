import { useCallback, useEffect, useState } from "react";
import type { Bot } from "@/state/store";

// Each additional desktop page costs about 57 MiB of private memory.
const desktopLimit = 6;

export function useChatPages(bot: Bot, bots: Bot[], phone: boolean, hidden: boolean) {
  const [recent, setRecent] = useState([bot.threadId]);
  const [ready, setReady] = useState<string[]>([]);
  const desktop = !phone && !!window.ogb;
  const limit = desktop ? desktopLimit : 2;
  const pages = recent.filter(id => id !== bot.threadId && bots.some(b => b.threadId === id && !b.hidden));
  pages.unshift(bot.threadId);
  pages.length = Math.min(pages.length, limit);
  if (recent[0] !== bot.threadId || recent.length !== pages.length) {
    setRecent(pages);
    setReady(ready.filter(id => pages.includes(id)));
  }

  const loaded = useCallback((id: string) => {
    setReady(ids => ids.includes(id) ? ids : [...ids, id]);
  }, []);
  const next = desktop && !hidden && pages.length < limit && ready.includes(bot.threadId) &&
    pages.filter(id => !ready.includes(id)).length < 2
    ? bots.find(b => !b.hidden && !b.busy && !pages.includes(b.threadId))?.threadId : undefined;

  useEffect(() => {
    if (!next || !window.requestIdleCallback) return;
    const idle = window.requestIdleCallback(() => setRecent(ids => ids.includes(next) ? ids : [...ids, next]));
    return () => window.cancelIdleCallback(idle);
  }, [next]);

  // Reordering mounted iframes reloads their documents.
  return { pages: pages.toSorted(), loaded };
}
