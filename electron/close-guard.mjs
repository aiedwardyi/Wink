/** Copy key and vars for the close prompt, or null when nothing is running. */
export function closePrompt({ workers, botBusy }) {
  if (workers > 0 && botBusy) return { key: "close.both" };
  if (workers > 1) return { key: "close.workerMany", vars: { count: workers } };
  if (workers === 1) return { key: "close.workerOne" };
  if (botBusy) return { key: "close.bot" };
  return null;
}

const SESSION_END_WAIT_MS = 30_000;

/** Ask before the main window closes while work is running or typed text would be lost. macOS keeps the app and its work alive on close, so there it asks only about typed text.
 * Typed text also holds a Reload (`allowUnload`), a quit (`holdQuit`) and a Start Fresh (`confirmQuit`). */
export function createCloseGuard({ platform, workerCount, botBusy, unsaved, confirm, confirmNow, reveal }) {
  let leaving = false;
  let briefly = null;
  let asking = false;
  let confirmed = false;
  const leave = () => {
    // Final on purpose: a quit that reached here is never cancelled.
    leaving = true;
    clearTimeout(briefly);
    briefly = null;
  };
  return {
    /** A quit that goes on (one with no typed text or one confirmed, signals, shutdown) reaches here via `before-quit` or session end. */
    leave,
    /** Windows `query-session-end`: no cancel event exists, so the pause lapses unless `session-end` calls `leave`. */
    leaveBriefly() {
      if (leaving) return;
      clearTimeout(briefly);
      briefly = setTimeout(() => (briefly = null), SESSION_END_WAIT_MS);
      briefly.unref?.();
    },
    async handleClose(event, closeWindow) {
      if (leaving || briefly) return "close";
      if (confirmed) {
        confirmed = false;
        return "close";
      }
      const work = () => platform === "darwin" ? null : closePrompt({ workers: workerCount(), botBusy: botBusy() });
      const edits = unsaved();
      const prompt = edits ? { key: "close.unsaved" } : work();
      if (!prompt) return "close";
      event.preventDefault();
      if (asking) return "ignored";
      asking = true;
      try {
        reveal?.();
        if (!(await confirm(prompt))) return "keep";
        const running = edits && work();
        if (running && !(await confirm(running))) return "keep";
        confirmed = true;
        closeWindow();
        return "close";
      } finally {
        asking = false;
      }
    },
    /** The page holds typed text and is about to unload (Reload, or a close or quit): true lets it go. It waits on the answer, so ask now. */
    allowUnload(closeConfirmed) {
      if (leaving || briefly || closeConfirmed) return true;
      reveal?.();
      return confirmNow({ key: "close.unsaved", title: "reload.title", button: "reload.confirm" });
    },
    /** `before-quit` (File > Exit, Cmd+Q, the tray, an update restart): with typed text, holds the quit before anything shuts down and asks; Leave quits again, Cancel calls `kept`. True while held. */
    holdQuit(event, quit, kept) {
      if (leaving) return false;
      if (asking) {
        event.preventDefault();
        kept?.();
        return true;
      }
      if (!unsaved()) {
        leave();
        return false;
      }
      event.preventDefault();
      asking = true;
      reveal?.();
      void (async () => {
        try {
          if (!(await confirm({ key: "close.unsaved" }))) return kept?.();
        } finally {
          asking = false;
        }
        leave();
        quit();
      })();
      return true;
    },
    /** A quit that first changes something on disk (Start Fresh): with typed text, asks before that change, so Cancel leaves nothing done. */
    async confirmQuit() {
      if (leaving || !unsaved()) return true;
      if (asking) return false;
      asking = true;
      reveal?.();
      try {
        return await confirm({ key: "close.unsaved" });
      } finally {
        asking = false;
      }
    },
  };
}
