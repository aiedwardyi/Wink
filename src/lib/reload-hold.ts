import { RELOADS_ITSELF } from "../../shared/stale-reload.ts";

let held = 0;
let working = 0;
const releaseListeners = new Set<() => void>();
Object.assign(globalThis, { [RELOADS_ITSELF]: true });

/** Keeps the update reload waiting until `work` settles, so a send or upload is not cut off. */
export function holdReload<T>(work: Promise<T>): Promise<T> {
  return hold(work, true);
}

function hold<T>(work: Promise<T>, inFlight: boolean): Promise<T> {
  held += 1;
  if (inFlight) working += 1;
  const release = () => {
    held -= 1;
    if (inFlight) working -= 1;
    if (held === 0 || (inFlight && working === 0)) [...releaseListeners].forEach((listener) => listener());
  };
  work.then(release, release);
  return work;
}

export function reloadHeld(): boolean {
  return held > 0;
}

/** True while a send or upload is in flight; an open view's hold does not count. */
export function workHeld(): boolean {
  return working > 0;
}

export function onHoldReleased(listener: () => void): () => void {
  releaseListeners.add(listener);
  return () => releaseListeners.delete(listener);
}

/** Holds the update reload until the returned release runs. */
export function holdReloadOpen(): () => void {
  let release!: () => void;
  void hold(new Promise<void>((resolve) => (release = resolve)), false);
  return release;
}
