// After a corner card closes, cards that open by themselves wait this long, or until Wink starts again.
import { useSyncExternalStore } from "react";

export const HEADS_UP_GAP_MS = 60 * 60 * 1000;

let quietUntil = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function publish(until: number) {
  quietUntil = until;
  clearTimeout(timer);
  if (until) timer = setTimeout(() => publish(0), until - Date.now());
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const quiet = () => Date.now() < quietUntil;

/** A corner card was closed, by the user or by itself. */
export function startHeadsUpGap() {
  publish(Date.now() + HEADS_UP_GAP_MS);
}

/** A tap that opens a card ends the quiet hour. */
export function endHeadsUpGap() {
  publish(0);
}

/** True while cards that open by themselves wait. */
export function useHeadsUpGap(): boolean {
  return useSyncExternalStore(subscribe, quiet, quiet);
}
