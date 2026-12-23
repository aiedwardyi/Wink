/** Keeps the screen on; the browser drops the lock whenever the page hides, so take it again once it is back. */
export function screenLock() {
  let lock: WakeLockSentinel | null = null;
  let asking = false;
  let off = false;
  const take = () => {
    if (off || asking || (lock && !lock.released)) return;
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    asking = true;
    navigator.wakeLock.request("screen").then(
      (next) => {
        asking = false;
        if (off) {
          void next.release().catch(() => {});
          return;
        }
        if (lock && lock !== next) void lock.release().catch(() => {});
        lock = next;
        next.addEventListener("release", () => {
          if (lock === next) lock = null;
        });
      },
      () => (asking = false),
    );
  };
  take();
  return {
    take,
    release: () => {
      off = true;
      void lock?.release().catch(() => {});
    },
  };
}

/** Keeps the screen on through every hide and return of the page, until the returned release runs. */
export function keepScreenOn(): () => void {
  const lock = screenLock();
  document.addEventListener("visibilitychange", lock.take);
  return () => {
    document.removeEventListener("visibilitychange", lock.take);
    lock.release();
  };
}
