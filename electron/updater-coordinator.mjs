import { existsSync } from "node:fs";
import { isTransientUpdateError } from "../shared/update-error.mjs";

// Quiet retries after a transient background failure, then the normal schedule resumes.
const RETRY_MS = [1, 5, 15].map((minutes) => minutes * 60_000);
const SURFACE_AFTER_MS = 24 * 60 * 60_000;
const RECHECK_MS = 3_000;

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
  onFailure = () => {},
  schedule = (run, ms) => setTimeout(run, ms).unref?.(),
  now = Date.now,
  hasDownloadedFile = (file) => !file || existsSync(file),
  isDownloadedFileIntact = () => true,
  // A found release downloads by itself; its states say background until it is ready.
  background = false,
} = {}) {
  const setState = background ? (patch) => report({ ...patch, background: Boolean(patch.background), failed: patch.failed }) : report;
  const quiet = (on) => (background && on ? { background: true } : {});
  let checkOperation = null;
  let downloadOperation = null;
  let installOperation = null;
  let downloadedVersion = null;
  let downloadedFile = null;
  let downloadedQuietly = false;
  // The release the last check offered, for when a background download fails.
  let offered = null;
  // The feed withdrew the staged build: it stays unusable until a new download lands.
  let withdrawn = false;
  // A staged installer was removed from disk (e.g. antivirus quarantine): never quit until a fresh file lands.
  let vanished = false;
  let rechecks = 0;
  let recheckInFlight = 0;
  let transientFailures = 0;
  let failingSince = null;
  // The feed can answer while every download breaks off: then only a landed one ends that wait.
  let breakingOff = false;
  const routedErrors = new WeakSet();
  const recheckErrors = new WeakSet();
  const manualOnly = new Set();
  const lostOnce = new Set();

  const downloadedState = () => ({ status: "downloaded", version: downloadedVersion, ...quiet(downloadedQuietly) });
  const fileReady = (file = downloadedFile) => hasDownloadedFile(file || null);

  function noteLoss(version) {
    if (!version) return;
    if (lostOnce.has(version)) manualOnly.add(version);
    else lostOnce.add(version);
  }

  function forgive() {
    transientFailures = 0;
    failingSince = null;
    breakingOff = false;
  }

  function dropMissing(refetch = false) {
    if (!downloadedVersion || fileReady()) return false;
    const lost = downloadedVersion;
    const version = offered ?? lost;
    downloadedVersion = null;
    downloadedFile = null;
    vanished = true;
    noteLoss(lost);
    if (!downloadOperation && !installOperation) {
      setState(version ? { status: "available", version, ...quiet(!manualOnly.has(version)) } : { status: "idle" });
      if (refetch && background && !checkOperation && !manualOnly.has(version)) void check();
    }
    return true;
  }

  const routeError = (manual, error) => {
    if (manual) onFailure();
    const failed = installOperation ? "install" : downloadOperation ? "download" : undefined;
    let surface = manual;
    const transient = isTransientUpdateError(String(error?.message ?? error));
    if (!manual && transient) {
      failingSince ??= now();
      breakingOff = Boolean(downloadOperation);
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
    setState({ status: "error", message: String(error?.message ?? error), ...(failed && { failed }) });
  };

  function handleRejectedOperation(manual, error) {
    if (error instanceof Error && routedErrors.has(error)) return;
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
    // A failed or timed-out re-check falls back to the known release instead of failing the click.
    if (recheckInFlight) {
      const operation = installOperation;
      // Once the install began an error is its own, unless the re-check rejects with it in the same turn.
      if (operation?.quitting) setImmediate(() => { if (installOperation === operation && !recheckErrors.has(error)) routeError(true, error); });
      return;
    }
    const manual = Boolean(installOperation || (downloadOperation && !downloadOperation.quiet) || checkOperation?.manual);
    routeError(manual, error);
  });
  updater.on("download-progress", (progress) => {
    if (downloadOperation?.quiet && downloadedVersion) return;
    setState({ status: "downloading", percent: Math.round(progress?.percent ?? 0), ...quiet(downloadOperation?.quiet) });
  });
  updater.on("update-downloaded", (info) => {
    const file = info?.downloadedFile ?? null;
    if (!fileReady(file)) {
      downloadedVersion = null;
      downloadedFile = null;
      vanished = true;
      if (downloadOperation) {
        downloadOperation.missingFile = true;
        downloadOperation.missingVersion = info?.version;
      } else {
        noteLoss(info?.version);
      }
      return;
    }
    downloadedVersion = info?.version;
    downloadedFile = file;
    downloadedQuietly = Boolean(downloadOperation?.quiet);
    withdrawn = false;
    vanished = false;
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
    dropMissing(false);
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
          // checkOwnsState muted every event, so an earlier error card would never clear.
          const latest = result?.isUpdateAvailable ? result.updateInfo?.version : undefined;
          const wanted = background && latest && !manualOnly.has(latest) && (!downloadedVersion || isNewerVersion(latest, downloadedVersion));
          if (!operation.failed && !(wanted && breakingOff)) forgive();
          if (
            operation.manual && !operation.failed && !operation.supersededByDownload
            && !downloadOperation && !installOperation && downloadedVersion
          ) {
            if (!latest || !isNewerVersion(latest, downloadedVersion)) setState(downloadedState());
            else if (background && manualOnly.has(latest)) setState({ status: "available", version: latest, message: undefined });
          }
          if (wanted && !operation.failed && !downloadOperation && !installOperation) void download(true);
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
    downloadedFile = null;
    withdrawn = true;
    vanished = false;
    setState(checked ? { status: "idle", checked: true } : { status: "idle" });
  }

  // install runs whatever downloaded last, so a channel switch drops it first.
  function reset() {
    if (downloadOperation || installOperation) return false;
    withdraw();
    return true;
  }

  // downloadUpdate acts on the last check's result, which can be an hour stale.
  // Resolves null when the re-check fails or stalls, so callers fall back to the known release.
  function recheck(timeoutMs = RECHECK_MS) {
    if (checkOperation) checkOperation.supersededByDownload = true;
    rechecks += 1;
    recheckInFlight += 1;
    let promise;
    try {
      promise = Promise.resolve(updater.checkForUpdates());
    } catch {
      promise = Promise.resolve(null);
    }
    const settled = promise
      .catch((error) => {
        if (error instanceof Error) recheckErrors.add(error);
        return null;
      })
      .finally(() => {
        recheckInFlight -= 1;
      });
    let timer;
    const bounded = timeoutMs
      ? Promise.race([
          settled,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
            timer.unref?.();
          }),
        ])
      : settled;
    return bounded.finally(() => {
      clearTimeout(timer);
      rechecks -= 1;
    });
  }

  function download(quietly = false) {
    dropMissing(false);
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
        if (!operation.failed && (operation.missingFile || (operation.downloadedInfo && !fileReady(operation.downloadedInfo.downloadedFile)))) {
          const version = operation.downloadedInfo?.version ?? operation.missingVersion ?? offered;
          downloadedVersion = null;
          downloadedFile = null;
          vanished = true;
          noteLoss(version);
          if (!operation.quiet) routeError(true, new Error("The downloaded update is missing from disk. Try again."));
          else setState(version ? { status: "available", version, ...quiet(!manualOnly.has(version)) } : { status: "idle" });
          return result;
        }
        if (!operation.failed && operation.downloadedInfo) {
          forgive();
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

  function install(refetched = false) {
    if (installOperation) return installOperation.promise;
    const operation = { failed: false, timer: null, promise: null };
    installOperation = operation;
    setState({ status: "installing" });
    operation.promise = recheck().then(async (result) => {
      const intact = await isDownloadedFileIntact();
      if (installOperation !== operation) return;
      if (result ? !result.isUpdateAvailable : withdrawn) {
        installOperation = null;
        withdraw(Boolean(result));
        return;
      }
      const latest = result?.isUpdateAvailable ? result.updateInfo?.version : undefined;
      const missing = vanished || !intact || !fileReady();
      if (missing) {
        if (downloadedVersion && !fileReady()) noteLoss(downloadedVersion);
        downloadedVersion = null;
        downloadedFile = null;
        vanished = true;
      }
      // A newer release can fetch after the restart; never block Restart on a fresh download.
      if (!missing && (downloadedVersion || !latest)) return quit(operation);
      if (!intact && refetched) return routeError(true, new Error("The downloaded update is missing from disk. Try again."));
      // Nothing is staged (reset, or the installer vanished or changed): fetch it, then install that.
      installOperation = null;
      return download().then(() => {
        if (downloadedVersion && fileReady() && (!latest || downloadedVersion === latest)) return install(true);
      });
    });
    return operation.promise;
  }

  /** `held`: the quit already waits on a question, maybe for longer than the timer below. */
  function keep(held = false) {
    if (!held && !installOperation) return;
    clearTimeout(installOperation?.timer);
    installOperation = null;
    if (!dropMissing(true)) setState(downloadedState());
  }

  function quit(operation) {
    operation.quitting = true;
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
        routeError(true, new Error("The update could not be staged. Quit the app and try again."));
      }, 2 * 60 * 1000);
      operation.timer.unref?.();
    }
  }

  return { check, download, install, keep, reset, verify: () => dropMissing(true), underway: () => installOperation?.promise };
}
