// One live stream per bot's Map, handed from tab to tab: each new one has the server read git for every helper.
import { useEffect, useState } from "react";
import type { MapSnapshot } from "../../shared/map-pane";
import { mapWorkerColor, mapWorkerSlots } from "./map-worker-colors";

interface Seen { snapshot: MapSnapshot | null; failed: boolean; live: boolean; slots: ReadonlyMap<string, number> }
interface Feed { url: string; seen: Seen; readers: Set<(seen: Seen) => void>; stream?: EventSource; reopen?: ReturnType<typeof setTimeout> }

const RECONNECT = 5_000;
const NONE: Seen = { snapshot: null, failed: false, live: false, slots: new Map() };
const feeds = new Map<string, Feed>();

function feedOf(url: string): Feed {
  let feed = feeds.get(url);
  if (!feed) feeds.set(url, feed = { url, seen: NONE, readers: new Set() });
  return feed;
}

function tell(feed: Feed, next: Partial<Seen>) {
  feed.seen = { ...feed.seen, ...next };
  for (const hear of feed.readers) hear(feed.seen);
}

function close(feed: Feed) {
  clearTimeout(feed.reopen);
  feed.stream?.close();
  feed.stream = undefined;
}

function connect(feed: Feed) {
  close(feed);
  const stream = feed.stream = new EventSource(feed.url);
  stream.onmessage = event => {
    try {
      const snapshot: MapSnapshot = JSON.parse(event.data);
      tell(feed, { snapshot, failed: Boolean(snapshot.error), live: true, slots: mapWorkerSlots(feed.seen.slots, snapshot.workers.map(worker => worker.id)) });
    } catch { tell(feed, { failed: true }); }
  };
  stream.onerror = () => {
    tell(feed, { failed: true, live: false });
    // A refused stream stays closed: only a dropped one reconnects by itself.
    if (stream.readyState === 2) feed.reopen = setTimeout(connect, RECONNECT, feed);
  };
}

export function useSnapshot(base: string, active: boolean, helpersOnly = false, project = "") {
  const url = `${base}/live${helpersOnly ? "?helpers=1" : project ? "?" + project : ""}`;
  const [seen, setSeen] = useState(NONE);
  useEffect(() => {
    if (!active) return;
    const feed = feedOf(url);
    const hear = (next: Seen) => setSeen(last => ({ ...next, snapshot: next.snapshot ?? last.snapshot }));
    feed.readers.add(hear);
    if (feed.stream) hear(feed.seen);
    else connect(feed);
    return () => {
      feed.readers.delete(hear);
      setSeen(last => ({ ...last, live: false }));
      // The tab taking over joins in this same commit.
      queueMicrotask(() => {
        if (feed.readers.size) return;
        close(feed);
        if (project) feeds.delete(url);
        feed.seen = { ...NONE, slots: feed.seen.slots };
      });
    };
  }, [url, active, project]);
  const { slots, ...rest } = seen;
  // The server knows a helper only while a stream is open: reads wait for its first snapshot.
  return { ...rest, retry: () => connect(feedOf(url)), color: (id: string) => mapWorkerColor(slots.get(id) ?? -1) };
}
