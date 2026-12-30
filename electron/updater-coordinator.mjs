import { isTransientUpdateError } from "../shared/update-error.mjs";

// Quiet retries after a transient background failure, then the normal schedule resumes.
const RETRY_MS = [1, 5, 15].map((minutes) => minutes * 60_000);
const SURFACE_AFTER_MS = 24 * 60 * 60_000;
const UPDATE_WAIT_MS = 2 * 60_000;

function versionParts(version) {
  const [core, pre = ""] = String(version ?? "").split(/-(.*)/s);
  return { core: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre };
}

/** True when `candidate` is a later release than `current`; a prerelease sorts before its release. */
export function isNewerVersion(candidate, current) {
  if (!current) return true;
  const a = versionParts(candidate);
  const b = versionParts(current);
  for (let i = 0; i < Math.max(a.core.length, b.core.length); i += 1) {
    const diff = (a.core[i] ?? 0) - (b.core[i] ?? 0);
    if (diff) return diff > 0;
  }
  if (a.pre === b.pre) return false;
  if (!a.pre || !b.pre) return !a.pre;
  return a.pre.localeCompare(b.pre, undefined, { numeric: true }) > 0;
}

export function createUpdaterCoordinator(updater, report, {
  quitForInstall,
  beforeUpdate,
  onFailure = () => {},
  schedule = (run, ms) => setTimeout(run, ms).unref?.(),
  now = Date.now,
  // A found release downloads by itself; its states say background until it is ready.
  background = false,
} = {}) {
  const setState = background ? (patch) => report({ ...patch, background: Boolean(patch.background) }) : report;
  const quiet = (on) => (background && on ? { background: true } : {});
  let checkOperation = null;
  let downloadOperation = null;
  let installOperation = null;
  let downloadedVersion = null;
  let downloadedQuietly = false;
  // The release the last check offered, for when a background download fails.
  let offered = null;
  // The feed withdrew the staged build: it stays unusable until a new download lands.
  let withdrawn = false;
  let rechecks = 0;
  let transientFailures = 0;
  let failingSince = null;
  const routedErrors = new WeakSet();
  const manualOnly = new Set();

  const downloadedState = () => ({ status: "downloaded", version: downloadedVersion, ...quiet(downloadedQuietly) });

  const routeError = (manual, error) => {
    if (manual) onFailure();
    let surface = manual;
    const transient = isTransientUpdateError(String(error?.message ?? error));
    if (!manual && transient) {
      failingSince ??= now();
      if (transientFailures < RETRY_MS.length) schedule(() => void check(), RETRY_MS[transientFailures]);
      transientFailures += 1;
      surface = now() - failingSince >= SURFACE_AFTER_MS;
    }
    if (error instanceof Error) routedErrors.add(error);
    if (downloadOperation) downloadOperation.failed = true;
    if (checkOperation) checkOperation.failed = true;
    if (installOperation) {
      installOperation.failed = true;
      clearTimeout(installOperation.timer);
      installOperation = null;
    }
    // macOS refused this download after its ZIP had landed.
    if (downloadOperation?.downloadedInfo) downloadedVersion = null;
    if (!surface) {
      if (!transient && downloadOperation?.quiet && offered) manualOnly.add(offered);
      // Keep the offer in Settings while a transient failure retries quietly.
      const fallback = downloadOperation?.quiet && offered ? { status: "available", version: offered, ...quiet(transient) } : { status: "idle" };
      setState(downloadedVersion ? downloadedState() : fallback);
      return;
    }
    setState({ status: "error", message: String(error?.message ?? error) });
  };

  function handleRejectedOperation(manual, error) {
    if (installOperation?.saving || (error instanceof Error && routedErrors.has(error))) return;
    routeError(manual, error);
  }

  function checkOwnsState(version) {
    return !rechecks && !downloadOperation && !installOperation && !checkOperation?.supersededByDownload
      && (!downloadedVersion || (version && isNewerVersion(version, downloadedVersion)));
  }

  updater.on("checking-for-update", () => {
    if (checkOwnsState()) setState({ status: "checking" });
  });
  updater.on("update-available", (info) => {
    if (checkOwnsState(info?.version)) {
      offered = info?.version;
      // A newer release fetched in the background replaces the ready one without hiding it.
      if (background && downloadedVersion) return;
      setState({ status: "available", version: offered, message: undefined, ...quiet(!manualOnly.has(offered)) });
    }
  });
  updater.on("update-not-available", () => {
    if (checkOwnsState()) setState({ status: "idle", checked: true });
  });
  // downloadUpdate/checkForUpdates reject after most updater errors, but the
  // macOS native staging pass used by quitAndInstall is event-only. Without
  // this listener a Squirrel.Mac failure leaves the renderer on "Restarting"
  // forever because quitAndInstall itself returns void.
  updater.on("error", (error) => {
    // A failed re-check falls back to the known release instead of failing the click,
    // and until the backup is saved only a check can fail.
    if (rechecks || installOperation?.saving) return;
    const manual = Boolean(installOperation || (downloadOperation && !downloadOperation.quiet) || checkOperation?.manual);
    routeError(manual, error);
  });
  updater.on("download-progress", (progress) => {
    if (downloadOperation?.quiet && downloadedVersion) return;
    setState({ status: "downloading", percent: Math.round(progress?.percent ?? 0), ...quiet(downloadOperation?.quiet) });
  });
  updater.on("update-downloaded", (info) => {
    downloadedVersion = info?.version;
    downloadedQuietly = Boolean(downloadOperation?.quiet);
    withdrawn = false;
    // On macOS electron-updater emits this before Squirrel.Mac has finished
    // staging the ZIP. Keep the UI in downloading until downloadUpdate's
    // promise resolves, which updater.mjs holds until the native updater is ready.
    if (downloadOperation) {
      downloadOperation.downloadedInfo = info;
      return;
    }
    setState(downloadedState());
  });

  function check(manual = false, fresh = false) {
    // A running check read the feed before the caller changed it.
    if (checkOperation && fresh) return checkOperation.promise.then(() => check(manual));
    if (checkOperation) {
      // A manual caller upgrades the shared operation; a timer never downgrades it.
      if (manual) checkOperation.manual = true;
      return checkOperation.promise;
    }

    const operation = { manual, supersededByDownload: Boolean(downloadOperation), failed: false, promise: null };
    checkOperation = operation;
    try {
      operation.promise = Promise.resolve(updater.checkForUpdates())
        .then((result) => {
          if (!operation.failed) {
            transientFailures = 0;
            failingSince = null;
          }
          // checkOwnsState muted every event, so an earlier error card would never clear.
          const latest = result?.isUpdateAvailable ? result.updateInfo?.version : undefined;
          if (
            operation.manual && !operation.failed && !operation.supersededByDownload
            && !downloadOperation && !installOperation && downloadedVersion
          ) {
            if (!latest || !isNewerVersion(latest, downloadedVersion)) setState(downloadedState());
            else if (background && manualOnly.has(latest)) setState({ status: "available", version: latest, message: undefined });
          }
          if (
            background && latest && !manualOnly.has(latest) && !operation.failed && !downloadOperation && !installOperation
            && (!downloadedVersion || isNewerVersion(latest, downloadedVersion))
          ) {
            void download(true);
          }
        })
        .catch((error) => {
          if (!operation.supersededByDownload) handleRejectedOperation(operation.manual, error);
        })
        .finally(() => {
          if (checkOperation === operation) checkOperation = null;
        });
    } catch (error) {
      if (!operation.supersededByDownload) handleRejectedOperation(operation.manual, error);
      checkOperation = null;
      operation.promise = Promise.resolve();
    }
    return operation.promise;
  }

  // `checked`: the feed answered that nothing is available, which is a completed check.
  function withdraw(checked = false) {
    downloadedVersion = null;
    withdrawn = true;
    setState(checked ? { status: "idle", checked: true } : { status: "idle" });
  }

  // install runs whatever downloaded last, so a channel switch drops it first.
  function reset() {
    if (downloadOperation || installOperation) return false;
    withdraw();
    return true;
  }

  // downloadUpdate acts on the last check's result, which can be an hour stale.
  // Resolves null when the re-check failed, so callers fall back to the known release.
  function recheck() {
    if (checkOperation) checkOperation.supersededByDownload = true;
    rechecks += 1;
    let promise;
    try {
      promise = Promise.resolve(updater.checkForUpdates());
    } catch {
      promise = Promise.resolve(null);
    }
    return promise
      .catch(() => null)
      .finally(() => {
        rechecks -= 1;
      });
  }

  function download(quietly = false) {
    if (checkOperation) checkOperation.supersededByDownload = true;
    if (downloadOperation) {
      // A click joins a background download and shows its progress.
      if (!quietly && downloadOperation.quiet) {
        downloadOperation.quiet = false;
        setState({ status: "downloading" });
      }
      return downloadOperation.promise;
    }

    const operation = { downloadedInfo: null, failed: false, quiet: quietly, promise: null };
    downloadOperation = operation;
    // Own the state before the request goes out: the first "download-progress"
    // can be seconds away (connection setup, redirects), and until then the
    // renderer would still show an untouched "Download" button. No percent yet
    // — the UI reads a missing percent as "starting".
    if (!(quietly && downloadedVersion)) setState({ status: "downloading", ...quiet(quietly) });
    operation.promise = recheck()
      .then((check) => {
        if (check && !check.isUpdateAvailable) {
          // The feed withdrew the release: the updater's cached metadata must not be downloaded.
          withdraw(true);
          return undefined;
        }
        const latest = check?.updateInfo?.version;
        if (latest) offered = latest;
        if (latest && (!isNewerVersion(latest, downloadedVersion) || (operation.quiet && manualOnly.has(latest)))) {
          setState(downloadedVersion ? downloadedState() : { status: "available", version: latest });
          return undefined;
        }
        return updater.downloadUpdate();
      })
      .then((result) => {
        if (!operation.failed && operation.downloadedInfo) {
          downloadedQuietly = operation.quiet;
          setState(downloadedState());
        }
        return result;
      })
      .catch((error) => handleRejectedOperation(!operation.quiet, error))
      .finally(() => {
        if (downloadOperation === operation) downloadOperation = null;
      });
    return operation.promise;
  }

  function install() {
    if (installOperation) return installOperation.promise;
    const operation = { failed: false, timer: null, promise: null };
    installOperation = operation;
    setState({ status: "installing" });
    operation.promise = recheck().then((result) => {
      if (installOperation !== operation) return;
      if (result ? !result.isUpdateAvailable : withdrawn) {
        installOperation = null;
        withdraw(Boolean(result));
        return;
      }
      const latest = result?.isUpdateAvailable ? result.updateInfo?.version : undefined;
      if (!latest || !isNewerVersion(latest, downloadedVersion)) return quit(operation);
      // A newer release went live after this one downloaded: fetch it, then install that.
      installOperation = null;
      return download().then(() => {
        if (downloadedVersion === latest) return install();
      });
    });
    return operation.promise;
  }

  /** `held`: the quit already waits on a question, maybe for longer than the timer below. */
  function keep(held = false) {
    if (!held && !installOperation) return;
    clearTimeout(installOperation?.timer);
    installOperation = null;
    setState(downloadedState());
  }

  async function quit(operation) {
    if (beforeUpdate) {
      let timer;
      const deadline = new Promise((resolve) => { timer = schedule(resolve, UPDATE_WAIT_MS); });
      operation.saving = true;
      try {
        await Promise.race([beforeUpdate(), deadline]);
      } catch {}
      operation.saving = false;
      clearTimeout(timer);
      if (installOperation !== operation) return;
    }
    try {
      // Windows NSIS (and any before-quit preventDefault cleanup) must run
      // *before* quitAndInstall spawns the installer. The app quit path
      // calls quitAndInstall only after that cleanup settles.
      if (typeof quitForInstall === "function") quitForInstall();
      else updater.quitAndInstall(true, true);
    } catch (error) {
      routeError(true, error);
      return;
    }
    // quitAndInstall is void. If neither a quit nor an updater error arrives,
    // recover the UI instead of spinning for the lifetime of the process.
    if (installOperation === operation) {
      operation.timer = setTimeout(() => {
        if (installOperation !== operation) return;
        installOperation = null;
        routeError(true, new Error("The update could not be staged. Quit the app and try again."));
      }, UPDATE_WAIT_MS);
      operation.timer.unref?.();
    }
  }

  return { check, download, install, keep, reset, underway: () => installOperation?.promise };
}
