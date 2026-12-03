/** Copy key and vars for the close prompt, or null when closing loses nothing. */
export function closePrompt({ workers, botBusy, unsaved }) {
  if (unsaved) return { key: "close.unsaved" };
  if (workers > 0 && botBusy) return { key: "close.both" };
  if (workers > 1) return { key: "close.workerMany", vars: { count: workers } };
  if (workers === 1) return { key: "close.workerOne" };
  if (botBusy) return { key: "close.bot" };
  return null;
}

const SESSION_END_WAIT_MS = 30_000;

/** Ask before the main window closes while work is running or typed text would be lost. macOS keeps the app and its work alive on close, so there it asks only about typed text. */
export function createCloseGuard({ platform, workerCount, botBusy, unsaved, confirm, reveal }) {
  let leaving = false;
  let briefly = null;
  let asking = false;
  let confirmed = false;
  return {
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
      if (confirmed) {
        confirmed = false;
        return "close";
      }
      const mac = platform === "darwin";
      const prompt = closePrompt({ workers: mac ? 0 : workerCount(), botBusy: !mac && botBusy(), unsaved: unsaved() });
      if (!prompt) return "close";
      event.preventDefault();
      if (asking) return "ignored";
      asking = true;
      try {
        reveal?.();
        if (!(await confirm(prompt))) return "keep";
        confirmed = true;
        closeWindow();
        return "close";
      } finally {
        asking = false;
      }
    },
  };
}
