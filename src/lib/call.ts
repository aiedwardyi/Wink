// Which conversation is on a call, window-wide.
//
// It lives in lib rather than inside the call UI because two very
// different places need it: the overlay that renders the call, and the SSE
// fold that decides whether a settled reply should be read aloud. Call
// mode does its own speaking, in order, around its own microphone — so
// auto-speak has to stand down for the bot that is on the line, and the
// two would deadlock over the speaker otherwise.
import { useSyncExternalStore } from "react";

import { holdReloadOpen } from "./reload-hold";
import { speaker } from "./tts";
import { pauseReading } from "./tts/reading";
import { trackFeature, trackScreen } from "./usage-stats";

let current: string | null = null;
const watchers = new Set<() => void>();

function notify() {
  for (const fn of [...watchers]) fn();
}

const turnWatchers = new Set<(threadId: string) => void>();

/** Told when a turn ends on any thread, shown or not. */
export function watchTurns(fn: (threadId: string) => void): () => void {
  turnWatchers.add(fn);
  return () => { turnWatchers.delete(fn); };
}

export function turnCompleted(threadId: string) {
  for (const fn of turnWatchers) fn(threadId);
}

/** The bot or room on a call, or null. Safe to read outside React. */
export function currentCall(): string | null {
  return current;
}

let startedAt = 0;
let releaseReload: (() => void) | null = null;

export function startCall(targetId: string) {
  if (current === targetId) return;
  pauseReading();
  // Switching calls must silence both halves before ownership changes; the
  // old overlay may not unmount until React's next render.
  speaker.stop();
  void window.ogb?.speechStop();
  current = targetId;
  releaseReload ??= holdReloadOpen();
  startedAt = performance.now();
  trackScreen("call");
  trackFeature("call.start");
  notify();
}

/** End the current call. A targetId makes cleanup ownership-safe: an async
 * teardown from call A cannot hang up a newer call B. */
export function endCall(targetId?: string): boolean {
  if (targetId && current !== targetId) return false;
  if (current === null) return false;
  current = null;
  releaseReload?.();
  releaseReload = null;
  trackFeature("call.end", { ms: performance.now() - startedAt });
  speaker.stop();
  void window.ogb?.speechStop();
  notify();
  return true;
}

/** React StrictMode probes effects with setup -> cleanup -> setup in
 * development. Defer ownership cleanup so that probe can remount first;
 * a genuine unmount remains inactive and releases the call. */
export function deferCallCleanup(targetId: string, isMounted: () => boolean): void {
  queueMicrotask(() => {
    if (!isMounted()) endCall(targetId);
  });
}

export function useOnCall(): string | null {
  return useSyncExternalStore(
    (fn) => {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
    () => current,
    () => current,
  );
}
