let visibleThread: string | undefined;

export function showPointThread(threadId: string) {
  visibleThread = threadId;
  return () => { visibleThread = undefined; };
}

// A minimized chat can stop getting animation frames even while the card is visible.
export function needsPointFlush(threadId: string) {
  return visibleThread === threadId && document.hidden;
}
