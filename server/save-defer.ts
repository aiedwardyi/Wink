// Keeps store saves off the reply path: a turn's last frame leaves first, and
// the bookkeeping saves behind it share one write per tick.
import type { ServerResponse } from "node:http";

function saveFailed(error: Error) {
  console.error("store: save failed, the next one retries", error);
}

export function saveOnStartup(save: () => void): boolean {
  try {
    save();
    return true;
  } catch (error) {
    saveFailed(error instanceof Error ? error : new Error(String(error)));
    return false;
  }
}

/** `soon` owes one write this tick, `now` writes at once and throws, `flush` writes what `soon` still owes. */
export function coalescedSave(write: (background: boolean | "publish") => void | Promise<void>) {
  let due: NodeJS.Immediate | null = null;
  let owed = false;
  let saving: Promise<void> | undefined;
  const failed = (error: unknown) => {
    owed = true;
    saveFailed(error instanceof Error ? error : new Error(String(error)));
  };
  const save = (background: boolean | "publish") => {
    if (due) clearImmediate(due);
    due = null;
    owed ||= !!saving || background === "publish";
    saving = undefined;
    const work = write(background);
    owed = false;
    saving = work || undefined;
    if (work) void work.then(() => {
      if (saving === work) saving = undefined;
    }, (error) => {
      if (saving !== work) return;
      saving = undefined;
      failed(error instanceof Error ? error : new Error(String(error)));
    });
  };
  const flush = (background = false) => {
    if (!owed && !saving) return;
    try {
      save(background);
    } catch (error) {
      failed(error instanceof Error ? error : new Error(String(error)));
    }
  };
  return {
    failed,
    get pending() { return owed || !!saving; },
    soon() {
      owed = true;
      due ??= setImmediate(flush, true);
    },
    now: () => save(false),
    start: () => save(true),
    publish: () => save("publish"),
    flush,
  };
}

/** http holds a response write until the next tick; this sends it before the caller's next line. */
export function sendNow(res: ServerResponse): void {
  // Node 24.22 holds the write on the response, older Node on its socket
  if (res.writableCorked) res.uncork();
  else res.socket?.uncork();
}
