import { existsSync } from "node:fs";

import { putWindowAway } from "./window-state.cjs";

/** Finish Electron's deferred quit. `quitAndInstall` must not run until
 * `before-quit` cleanup has completed: NSIS otherwise races the still-running
 * exe, and `preventDefault` would drop the install if we called it first. */
export function completeQuitAfterCleanup({ pendingUpdateInstall, quitAndInstall, relaunch, quit }) {
  if (pendingUpdateInstall) {
    try {
      if (quitAndInstall() !== false) return "install";
    } catch {}
    relaunch?.();
  }
  quit();
  return "quit";
}

/** An update quit keeps the main window up with one line until the installer's banner takes over. */
export function hideWindowsForQuit(windows, main, updatingPage) {
  for (const window of windows) {
    if (window.isDestroyed()) continue;
    if (updatingPage && window === main) window.loadURL(updatingPage).catch(() => {});
    else putWindowAway(window);
  }
}

/** Vendored `BaseUpdater.quitAndInstall` reports install() failures by
 * emitting `error` and returning, without throwing. */
export function callQuitAndInstall(updater) {
  // The Mac updater would wait for macOS to prepare an update, with no end when it already refused.
  if (updater.squirrelDownloadedUpdate === false) return false;
  // The Windows updater reports nothing when its file is gone, as when an antivirus took it.
  if (updater.installerPath && !existsSync(updater.installerPath)) return false;
  let failed = false;
  const onError = () => {
    failed = true;
  };
  updater.once("error", onError);
  try {
    if (updater.quitAndInstall(false, true) === false) return false;
  } finally {
    updater.removeListener("error", onError);
  }
  return !failed;
}
