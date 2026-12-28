// Bot and profile pictures on a phone: a failed one tries again once the PC answers, and the
// ones the bots and the profile use now are named to public/sw.js, which keeps them for the next open.

/** public/sw.js keeps the named pictures here; signing out deletes it. */
export const FACE_CACHE = "wink-faces-v1";
const FACE_PATH = /^\/(?:avatars|notify-icons|api\/attachments)\//;

let round = 0;
const listeners = new Set<() => void>();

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

/** Every picture the bots and the profile use now, after a hydrate; the worker keeps these and drops the rest. */
export function keepFaces(faces: Array<string | null | undefined>): void {
  const paths = faces.flatMap((face) => (face && facePath(face)) || []);
  globalThis.navigator?.serviceWorker?.controller?.postMessage({ type: "wink-faces", paths });
}

/** Signed out: the worker forgets the kept pictures. */
export async function dropAvatars(): Promise<void> {
  globalThis.navigator?.serviceWorker?.controller?.postMessage({ type: "wink-faces-drop" });
  await globalThis.caches?.delete(FACE_CACHE).catch(() => false);
}
