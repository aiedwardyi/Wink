let visibleThread: string | undefined;

export function showPointThread(threadId: string) {
  visibleThread = threadId;
  return () => { visibleThread = undefined; };
}

/** The question box lies on top of everything and shows this chat's answer. */
export function pointShows(threadId: string) {
  return visibleThread === threadId;
}

// A minimized chat can stop getting animation frames even while the card is visible.
export function needsPointFlush(threadId: string) {
  return pointShows(threadId) && document.hidden;
}
