// Bot and profile pictures on a phone: a failed one tries again once the PC answers, and the
// ones this page showed are named to public/sw.js, which keeps them for the next open.

/** public/sw.js keeps the named pictures here; signing out deletes it. */
export const FACE_CACHE = "wink-faces-v1";
const FACE_PATH = /^\/(?:avatars|api\/attachments)\//;

let round = 0;
const listeners = new Set<() => void>();
const shown = new Set<string>();
/** The photos the bots and the profile use now; null until the first hydrate, when the list may still be partial. */
let inUse: Set<string> | null = null;
let signedOut = false;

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

function facePath(src: string): string | undefined {
  const url = new URL(src, location.href);
  return url.origin === location.origin && FACE_PATH.test(url.pathname) ? url.pathname + url.search : undefined;
}

/** The worker that keeps the pictures: none in the desktop app, and none once signed out. */
function worker(): ServiceWorker | undefined {
  return signedOut || globalThis.window?.ogb ? undefined : (globalThis.navigator?.serviceWorker?.controller ?? undefined);
}

/** A picture loaded. */
export function avatarShown(src: string): void {
  if (!worker()) return;
  const path = facePath(src);
  if (!path || shown.has(path)) return;
  shown.add(path);
  if (inUse) nameFaces();
}

/** The photos the bots and the profile use now, after a hydrate. */
export function avatarsInUse(photos: Array<string | null | undefined>): void {
  inUse = new Set(photos.flatMap((photo) => (photo && facePath(photo)) || []));
  nameFaces();
}

/** Signed out: the worker forgets the kept pictures, and this page names none again. */
export async function dropAvatars(): Promise<void> {
  worker()?.postMessage({ type: "wink-faces-drop" });
  signedOut = true;
  shown.clear();
  await globalThis.caches?.delete(FACE_CACHE).catch(() => false);
}

// A replaced photo is never named again, so the worker drops it before it keeps the current ones.
function nameFaces(): void {
  const paths = [...shown].filter((path) => path.startsWith("/avatars/") || inUse?.has(path));
  worker()?.postMessage({ type: "wink-faces", paths });
}
