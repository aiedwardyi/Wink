/** Copy key and vars for the close prompt, or null when nothing is running. */
export function closePrompt({ workers, botBusy }) {
  if (workers > 0 && botBusy) return { key: "close.both" };
  if (workers > 1) return { key: "close.workerMany", vars: { count: workers } };
  if (workers === 1) return { key: "close.workerOne" };
  if (botBusy) return { key: "close.bot" };
  return null;
}

const SESSION_END_WAIT_MS = 30_000;

/** Ask before work that is running ends: at the main window's close, and on macOS at the quit, because a close there only puts the window away. */
export function createCloseGuard({ platform, workerCount, closingScript, botBusy, confirm, reveal, putAway, keepUpdate, updateUnderway }) {
  let leaving = false;
  let briefly = null;
  let asking = false;
  let confirmed = false;
  const runningPrompt = () => closingScript?.() ? { key: "close.both" } : closePrompt({ workers: workerCount(), botBusy: botBusy() });
  return {
    holdUpdate(event) {
      if (!asking || confirmed || leaving || briefly) return false;
      event.preventDefault();
      return true;
    },
    /** Deliberate quits (update install, start fresh, signals, shutdown) reach here via `before-quit` or session end. */
    leave() {
      // Final on purpose: a quit that reached here is never cancelled.
      leaving = true;
      clearTimeout(briefly);
      briefly = null;
    },
    /** Windows `query-session-end`: no cancel event exists, so the pause lapses unless `session-end` calls `leave`. */
    leaveBriefly() {
      if (leaving) return;
      clearTimeout(briefly);
      briefly = setTimeout(() => (briefly = null), SESSION_END_WAIT_MS);
      briefly.unref?.();
    },
    async handleClose(event, closeWindow) {
      if (leaving || briefly) return "close";
      if (platform === "darwin") {
        event.preventDefault();
        if (asking) return "ignored";
        putAway();
        return "hidden";
      }
      if (confirmed) {
        confirmed = asking = false;
        return "close";
      }
      const prompt = runningPrompt();
      if (!prompt) return "close";
      event.preventDefault();
      if (asking) return "ignored";
      asking = true;
      try {
        reveal?.();
        if (!(await confirm(prompt))) {
          keepUpdate?.();
          return "keep";
        }
        await updateUnderway?.();
        confirmed = true;
        closeWindow();
        return "close";
      } finally {
        asking = false;
      }
    },
    /** `before-quit`. Everywhere but macOS the window has already asked. */
    async handleQuit(event, quit) {
      const prompt = platform === "darwin" && !leaving && !briefly ? runningPrompt() : null;
      if (!prompt) {
        this.leave();
        return "quit";
      }
      event.preventDefault();
      if (asking) return "ignored";
      asking = true;
      try {
        reveal?.();
        if (!(await confirm(prompt))) {
          keepUpdate?.();
          return "keep";
        }
        await updateUnderway?.();
        this.leave();
        quit();
        return "quit";
      } finally {
        asking = false;
      }
    },
  };
}
