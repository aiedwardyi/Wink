// Bot and profile pictures on a phone: a failed one tries again once the PC answers, and the
// ones this page showed are named to public/sw.js, which keeps them for the next open.

/** public/sw.js keeps the named pictures here; signing out deletes it. */
export const FACE_CACHE = "wink-faces-v1";
const FACE_PATH = /^\/(?:avatars|api\/attachments)\//;

let round = 0;
const listeners = new Set<() => void>();
const shown = new Set<string>();
let hydrated = false;

export function avatarRound(): number {
  return round;
}

export function subscribeAvatarRound(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The PC answers again: pictures that failed load once more. */
export function retryAvatars(): void {
  round += 1;
  for (const listener of listeners) listener();
}

/** A picture loaded. Until the first hydrate the list may be partial, and naming it would drop the rest. */
export function avatarShown(src: string): void {
  const url = new URL(src, location.href);
  if (url.origin !== location.origin || !FACE_PATH.test(url.pathname)) return;
  const path = url.pathname + url.search;
  if (shown.has(path)) return;
  shown.add(path);
  if (hydrated) nameFaces();
}

/** The chat snapshot landed. */
export function avatarsHydrated(): void {
  hydrated = true;
  nameFaces();
  retryAvatars();
}

function nameFaces(): void {
  navigator.serviceWorker?.controller?.postMessage({ type: "wink-faces", paths: [...shown] });
}
