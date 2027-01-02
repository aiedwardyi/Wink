import { app, BrowserWindow, Notification, clipboard, desktopCapturer, dialog, ipcMain, Menu, MenuItem, nativeImage, nativeTheme, powerMonitor, powerSaveBlocker, protocol, safeStorage, screen, session, shell, systemPreferences, utilityProcess } from "electron";
import { pointDevicePreferences, watchPointDevice } from "./point-device.mjs";
import { installPointAsk } from "./point-ask.mjs";
import { createPointCard } from "./point-card.mjs";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fileGone, localMediaFile, registerMediaImageIpc, registerRoomThumbs } from "./media-file.mjs";
import { startCua, stopCua, registerCuaIpc, setCuaStateListener } from "./cua.mjs";
import { assemblyAICredential, mintAssemblyAIStreamingToken } from "./assemblyai.mjs";
import { finishSpeech, startSpeech, stopSpeech } from "./speech.mjs";
import { openBlankTerminal } from "./terminal-launch.mjs";
import { openEngineSignIn } from "./engine-signin.mjs";
import { registerEngineInstall } from "./engine-install.mjs";
import { createGoogleAccountController, createGoogleSessionPush, googleClient, googleServerEnv, watchDevServer } from "./google-signin.mjs";
import { createTerminalHost, paneProcesses, trustedTerminalSender } from "./terminal-host.mjs";
import { createPaneCleanupWorker } from "./pane-cleanup.mjs";
import { resolveWorkerLaunch } from "./terminal-worker.mjs";
import { installOrbitMsg, postPaneNote, readMailboxSecret, scriptsBlocked } from "./terminal-mailbox.mjs";
import { deliverMailboxOutbox } from "./mailbox-outbox.mjs";
import { publishTerminalDiscovery } from "./terminal-discovery.mjs";
import { createRemoteHosts } from "./terminal-remote.mjs";
import { createPaneRuns } from "./pane-runs.mjs";
import { adoptWorkers } from "./worker-host-adopt.mjs";
import { recoverWorkers } from "./worker-resume.mjs";
import { createTerminalBridge } from "./terminal-bridge.mjs";
import { createCredentialWriter } from "./credential-writer.mjs";
import { spawnTerminalPty } from "./terminal-pty.mjs";
import { stageGiveWay } from "./give-way.mjs";
import { createWorkerHostClient } from "./worker-host-client.mjs";
import { launchWorkerHost } from "./worker-host-runtime.mjs";
import { readTerminalAppearance } from "./terminal-appearance.mjs";
import { applyPendingUpdateInstall, consumePendingUpdateInstall, isUpdateInstallPending, keepDownloadedUpdate, onUpdaterFailure, onUpdaterState, registerUpdaterIpc, retargetUpdater, startUpdater, switchUpdateChannel, updaterBridge, updateUnderway } from "./updater.mjs";
import { channelFromCommandLine } from "./update-channel.mjs";
import { appendUpdateTrace } from "./update-trace.mjs";
import { completeQuitAfterCleanup, hideWindowsForQuit } from "./app-quit.mjs";
import { createCloseGuard } from "./close-guard.mjs";
import { applyStartFresh, requestStartFresh } from "./start-fresh.mjs";
import { installMainCrashLogging } from "./crash-log.mjs";
import { companionParkedOnDesktop } from "./companion-policy.mjs";
import { createKeepAwakeController } from "./keep-awake.mjs";
import { createAppAuthorization, waitForAppToken } from "./local-api-auth.mjs";
import { stopUtilityChild } from "./utility-child.mjs";
import { buildDiagnosticsReport, decodeLogTail, diagnosticsFileName, redactSecretsInLine } from "./diagnostics.mjs";
import { safeExternalUrl } from "./external-open.mjs";
import { migrateWorkspaceCredentials, workspaceCredentialEnv } from "./workspace-credentials.mjs";
import { activateExistingWindow, liveMainWindow } from "./single-instance.mjs";
import {
  SYSTEM_IDLE_THRESHOLD_SECONDS,
  handleDesktopNotify,
  parseNotificationTargetFromCommandLine,
  taskbarBusyIndicator,
  toastIconFor,
  windowsAppUserModelId,
  withToastCapability,
} from "./desktop-notify.mjs";
import { pollServerIdentity, startOnPorts } from "./server-boot-probe.mjs";
import { createServerRevival } from "./server-revival.mjs";
import { brandForRenderer, brandTaskbar, brandWindowOptions, holdBrandTitle, readBrandOverride } from "./brand-override.mjs";
import { crashReportsEnv, createErrorReports, errorReportDsn, writeReportFile } from "./error-reports.mjs";
import { installErrorReportCapture, registerErrorReportIpc, shippedChunks } from "./error-report-capture.mjs";
import { installCrashStats, statsLaunchSource, statsUrl } from "./usage-stats.mjs";
import { spoolTeamSnag } from "./team-snags.mjs";
import { ERROR_SITES } from "../shared/error-report.mjs";
import { tailscaleCommands } from "../shared/tailscale-commands.mjs";
import {
  BOOT_CONNECTING,
  BOOT_FAILED,
  BOOT_READY,
  buildConnectingPage,
  isConnectingPageUrl,
  isFailedBootPageUrl,
  isPackagedAppUrl,
  markFailedBootPage,
  shouldDeliverPackageInstall,
  shouldReloadPackagedWindow,
  shouldStartPackagedSmoke,
  watchFirstPage,
} from "./boot-page.mjs";
import { PACKAGE_INSTALL_SCHEME, packageUrlFromCommandLine, packageUrlFromDeepLink } from "./package-link.mjs";
import { WINDOWS_CAPTION_HEIGHT, applyWindowsTitleBarOverlay, windowChromeOptions } from "./window-chrome.mjs";
import { restoreWindowZoom, routeZoomShortcut, setImageZoomOwned } from "./window-zoom.mjs";
import { contextMenuTemplate } from "./context-menu.mjs";
import { fileMenuFor, imageFetchFor, openLocalFile, saveImageCopy, saveLocalFile, showLocalFile } from "./open-file.mjs";
import { readClipboardImage } from "./clipboard-image.mjs";
import {
  ensureManagedComposioCredentials,
  managedComposioAccess,
  managedComposioChildEnvironment,
  resolveComposioBrokerUrl,
} from "./managed-composio.mjs";
import {
  createManagedCompanionTunnel,
  managedCompanionTunnelAccess,
  resolveCloudflaredBinary,
  resolveManagedCompanionGuardian,
  withManagedCompanionTunnelAccess,
  withoutManagedCompanionTunnelAccess,
} from "./managed-companion-tunnel.mjs";
import { createSecureCredentialState } from "./secure-credential-state.mjs";
import { isKnownSkin, nativePageLook, NATIVE_FONT_SCHEME, readPersistedFont, savedOrSystemSkin, serveNativeFonts, skinChrome, skinThemeSource, writePersistedSkin } from "./skin-overlay.cjs";
import { setModelPickerBackground } from "./picker-background.mjs";
import {
  readPreference as readLocalePreference,
  resolveLocale as resolveUiLocale,
  translate as translateNative,
  uiFontStack,
  utf8Locale,
  writePreference as writeLocalePreference,
} from "./i18n.mjs";
import { readSecureCredentials } from "./secure-credentials.mjs";
import { createControlPlaneClient } from "./control-plane-client.mjs";
import {
  companionAccountCleanupPending,
  createCompanionAccountService,
  resolveCompanionControlPlaneURL,
} from "./companion-account-service.mjs";
import capabilitiesModule from "./capabilities.cjs";

const { desktopCapabilities, nativeDesktopActions } = capabilitiesModule;
const nativeActions = nativeDesktopActions(process.platform);
const require = createRequire(import.meta.url);
const { createDisplayMediaGuard, invokeDisplayMediaCallback, selectCaptureSource } = require(
  "./screen-preview.cjs",
);
const { STAGE_PREFIX: APPIMAGE_CUA_STAGE_PREFIX } = require("./cua-linux-bundle.cjs");
const { desktopViewerWindowOptions, sameDesktopViewerOrigin } = require("./desktop-viewer.cjs");
const { DEVICE_WINDOW_PARTITION, PHONE_COOKIE, relayHandOff, relayHandOffReady, deviceConnectingPage, startDeviceWindow, deviceLinkPage, devicePickTarget, deviceTailnet, deviceUnreachablePage, deviceWindowName, deviceWindowTitle, deviceWindowUrl, normalizedHost, openOrFocus, ownRelayLabel, readyRelayDeviceUrl, relayDeviceUrl, saveDeviceLinkedFile, selfHostFromStatus, tailnetFromStatus, watchDeviceLoad } = require("./device-window.cjs");
const { handleDeviceLinkedFile, keepFrames, openElsewhereFile, openPeerLinkedFile } = require("./linked-file-window.cjs");
const { setDevicePermissions } = require("./device-permissions.cjs");
const { setMainPermissions } = require("./main-permissions.cjs");
const { normalizeUnreadCount, parseWindowState, resolveWindowState, revealWindow, showWhenDrawn } = require("./window-state.cjs");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
Object.assign(process.env, utf8Locale(process.env));
const verifyProbe = process.env.OMB_VERIFY_PROBE_ROOT ? (await import("./verify-probe-bootstrap.mjs")).prepareVerifyProbe({ app, dialog }) : null;
const verifyProbePort = verifyProbe ? await verifyProbe.allocatePort() : null;
// release.yml bakes google-client.json into the package; self-built copies have none.
const GOOGLE_CLIENT = googleClient(process.env, () => verifyProbe ? null : JSON.parse(fs.readFileSync(path.join(__dirname, "google-client.json"), "utf8")));
// 127.0.0.1 explicitly: vite binds IPv4, and a bare "localhost" here can
// resolve to ::1 and paint a black window
const DEV_URL = process.env.ELECTRON_START_URL ?? "http://127.0.0.1:5199";
if (!app.isPackaged && process.env.OMB_USER_DATA) app.setPath("userData", process.env.OMB_USER_DATA);
let SERVER_PORT = 8799;
const APP_ICON = path.join(__dirname, "resources/app-icon.png");
const BRAND = readBrandOverride(process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit"));
const WINDOW_ICON = BRAND?.iconPath ?? APP_ICON;
const deviceWindows = new Map();
const deviceOrigin = (contents) => [...deviceWindows].find(([, open]) => !open.isDestroyed() && open.webContents === contents)?.[0];
const micAllowed = () => process.platform !== "win32" || !["denied", "restricted"].includes(systemPreferences.getMediaAccessStatus("microphone"));
const deviceLinkPages = new WeakMap();
// Device window -> its one-time Google sign-in hand-off, for a PC that also has a trusted relay host.
const devicePairing = new WeakMap();
const deviceLoads = new WeakMap();
let pendingPackageInstallUrl = packageUrlFromCommandLine(process.argv);
let pendingNotificationTarget = parseNotificationTargetFromCommandLine(process.argv);
// Queued before any second-instance, so a later jump list click wins.
const launchUpdateChannel = channelFromCommandLine(process.argv);
if (launchUpdateChannel) void switchUpdateChannel(launchUpdateChannel);

// The saved skin, or on a first run the one that follows the system setting.
function startSkin() {
  return savedOrSystemSkin(app.getPath("userData"), nativeTheme.shouldUseDarkColors);
}

// Vite copies public/ into the shipped ui/.
const FONTS_DIR = app.isPackaged ? path.join(process.resourcesPath, "ui", "fonts") : path.join(__dirname, "..", "public", "fonts");
protocol.registerSchemesAsPrivileged([{ scheme: NATIVE_FONT_SCHEME, privileges: { standard: true, secure: true, corsEnabled: true } }]);
let nativeDanger;

// The saved skin's look for the pages main paints, in the face the renderer last showed for it.
function nativeLook(skin = startSkin()) {
  return nativePageLook(skin, readPersistedFont(app.getPath("userData"), skin) ?? uiFontStack(), nativeDanger?.skin === skin ? nativeDanger.color : undefined);
}

function deliverNotificationTarget(win, target = pendingNotificationTarget) {
  if (!target || !win || win.isDestroyed()) return;
  if (win !== liveMainWindow(mainWindow)) return;
  // Same URL gate as package installs: never deliver to the connecting or error page.
  if (app.isPackaged && !shouldDeliverPackageInstall(win.webContents.getURL())) return;
  if (win.webContents.isLoadingMainFrame()) return;
  win.webContents.send("desktop:notification-click", target);
  if (target === pendingNotificationTarget) pendingNotificationTarget = null;
}
let mainWindow = null;
const ERROR_REPORT_DSN = verifyProbe ? null : errorReportDsn(() => require("./error-report-config.json"));
const rendererChunks = app.isPackaged ? shippedChunks(path.join(process.resourcesPath, "ui")) : new Set();
const errorReports = createErrorReports({ userData: app.getPath("userData"), dsn: ERROR_REPORT_DSN, build: require("../package.json").version, platform: process.platform, arch: process.arch, chunks: rendererChunks });
registerErrorReportIpc(ipcMain, errorReports, () => mainWindow?.webContents, () => app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : new URL(DEV_URL).origin, { chunks: rendererChunks });
installErrorReportCapture(app, errorReports, () => mainWindow?.webContents);
const STATS_URL = verifyProbe ? "" : statsUrl(() => require("./error-report-config.json"));
const crashStats = installCrashStats(app, () => mainWindow?.webContents, async (events) => {
  if (!serverToken) return null;
  const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/stats`, {
    method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${serverToken}` }, body: JSON.stringify({ events }), signal: AbortSignal.timeout(10_000),
  });
  return response.status;
});
onUpdaterFailure(errorReports.capture);
// Startup owns the first window; activation before it only queues targets for that window's load.
let startupWindowCreated = false;
let startupWindowMs = 0;
let unreadCount = 0;
let unreadOverlayIcon = null;

function windowStateFile() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function readWindowState() {
  try {
    return parseWindowState(fs.readFileSync(windowStateFile(), "utf8"));
  } catch {
    return null;
  }
}

function writeWindowState(win) {
  if (!win || win.isDestroyed()) return;
  const file = windowStateFile();
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      temporary,
      JSON.stringify({ bounds: win.getNormalBounds(), maximized: win.isMaximized() }),
      { mode: 0o600 },
    );
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {}
    slog(`window state save failed: ${error?.message ?? error}`);
  }
}

function installWindowStatePersistence(win) {
  let timer = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    writeWindowState(win);
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, 250);
    timer.unref?.();
  };
  win.on("resize", schedule);
  win.on("move", schedule);
  win.on("maximize", schedule);
  win.on("unmaximize", schedule);
  win.on("close", flush);
}

function applyUnreadBadge(win = mainWindow) {
  const count = normalizeUnreadCount(unreadCount);
  if (process.platform === "win32") {
    if (!win || win.isDestroyed()) return;
    // Windows can refuse the badge before the first loadURL.
    try {
      if (count > 0) unreadOverlayIcon ??= nativeImage.createFromPath(APP_ICON).resize({ width: 16, height: 16 });
      win.setOverlayIcon(
        count > 0 && !unreadOverlayIcon.isEmpty() ? unreadOverlayIcon : null,
        count > 0 ? `${count} unread conversation${count === 1 ? "" : "s"}` : "No unread conversations",
      );
    } catch {}
    return;
  }
  if (process.platform === "darwin" || process.platform === "linux") app.setBadgeCount(count);
}

// GNOME groups the window with its installed desktop entry only when both
// identities match. This must run before Electron becomes ready. Ubuntu also
// uses Chromium's software renderer: the supported machine reproduced two
// NVIDIA/libGLES GPU-process crashes that left an invisible focused window
// intercepting input. This app is not graphics-heavy, so reliability wins.
if (process.platform === "linux") {
  app.disableHardwareAcceleration();
  app.setDesktopName("com.orbit.agentdesk.desktop");
}

// The GPU's VP9 decoder fails full-range clips (ffmpeg's default from screenshots) with a decode error; software VP9 plays them.
app.commandLine.appendSwitch("disable_accelerated_vp9_decode");
// Chromium otherwise backs off draft writes to about once a minute.
app.commandLine.appendSwitch("enable-aggressive-domstorage-flushing");

// Windows toasts are silent without an AppUserModelID that matches the
// Start Menu shortcut electron-builder writes (appId). Set it before any
// window exists — after ready is too late. Dev runs take a separate ID so
// they cannot steal the installed app's toast activator; the packaged build
// reclaims its own ID on every startup.
if (process.platform === "win32") {
  app.setAppUserModelId(windowsAppUserModelId({ packaged: app.isPackaged }));
}

// One instance per user: without this lock a second launch forks a second
// harness server on a fallback port and splits data dirs in two. The loser
// exits before any child or window exists; the winner surfaces itself.
appendUpdateTrace(app, process, "start");
if (!app.requestSingleInstanceLock()) {
  appendUpdateTrace(app, process, "lock lost");
  console.log("[desktop] Wink is already running; focusing that window");
  process.exit(0);
}
appendUpdateTrace(app, process, "lock won");
function deliverPackageInstall(win) {
  if (!pendingPackageInstallUrl || !win || win.isDestroyed()) return;
  if (win !== liveMainWindow(mainWindow)) return;
  // The connecting data URL is a real document. Delivering here would clear
  // the pending orbit://install before Sidebar's listener exists.
  if (app.isPackaged && !shouldDeliverPackageInstall(win.webContents.getURL())) return;
  if (win.webContents.isLoadingMainFrame()) return;
  win.webContents.send("package:install", pendingPackageInstallUrl);
  pendingPackageInstallUrl = null;
}

function activateMainWindow() {
  const target = liveMainWindow(mainWindow);
  if (!target) {
    if (!startupWindowCreated) return;
    revealWindow(createWindow());
    return;
  }
  activateExistingWindow([target]);
  deliverPackageInstall(target);
  deliverNotificationTarget(target);
}

function queuePackageInstall(rawLink) {
  const packageUrl = packageUrlFromDeepLink(rawLink);
  if (!packageUrl) return false;
  pendingPackageInstallUrl = packageUrl;
  activateMainWindow();
  return true;
}

app.on("open-url", (event, url) => {
  if (!queuePackageInstall(url)) return;
  event.preventDefault();
});

app.on("second-instance", (_event, commandLine) => {
  const packageUrl = packageUrlFromCommandLine(commandLine);
  if (packageUrl) pendingPackageInstallUrl = packageUrl;
  const notifyTarget = parseNotificationTargetFromCommandLine(commandLine);
  if (notifyTarget) pendingNotificationTarget = notifyTarget;
  const updateChannel = channelFromCommandLine(commandLine);
  if (updateChannel) void switchUpdateChannel(updateChannel);
  activateMainWindow();
});

// Packaged: the harness server ships in Resources (compiled JS, zero deps)
// and runs on Electron's own Node via utilityProcess. It serves the built
// UI too, so the window talks to one origin and there is no dev proxy.
// A stray server on the default port must not brick the app — fall back to
// alternate ports until one binds AND identifies as ours (the probe checks
// our API shape, not just a 200).
let serverProc = null;
let serverToken = app.isPackaged ? null : (process.env.OMB_COMMS_TOKEN ?? null);
const appAuthorization = createAppAuthorization();
const paneScripts = process.platform === "win32" ? scriptsBlocked() : null;
// Grants come from the persisted key, so a server restart does not strand panes.
async function paneMailbox() {
  const token = await readMailboxSecret(app.getPath("userData"));
  if (!token) return null;
  const port = app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT);
  const binDir = await installOrbitMsg(path.join(app.getPath("home"), ".orbit", "bin"), process.platform, app.getPath("userData")).catch(() => null);
  return { url: `http://127.0.0.1:${port}`, token, binDir, scriptsBlocked: await paneScripts, profile: app.getPath("userData") };
}
async function paneBotNames() {
  const port = app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT);
  const response = await fetch(`http://127.0.0.1:${port}/api/bots?messages=0`, {
    headers: serverToken ? { Authorization: `Bearer ${serverToken}` } : {},
    redirect: "error",
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw new Error("Could not read bot names");
  return Object.fromEntries((await response.json()).bots.map((bot) => [bot.id, bot.name]));
}
const paneRuns = createPaneRuns(path.join(app.getPath("userData"), "pane-runs.json"));
const scratchRoot = process.env.ORBIT_TEMP_ROOT || os.tmpdir();
const ptyModule = () => require.resolve(app.isPackaged ? path.join(process.resourcesPath, "terminal", "node-pty") : "node-pty");
// A new PC copies 280 MB for the worker host, which would take the disk from the server and the page.
let firstPageLoaded;
const firstPage = new Promise((resolve) => { firstPageLoaded = resolve; });
// The runtime lives outside the install folder, so an update can replace the app while the host keeps running.
const workerHost = createWorkerHostClient({ launch: (input) => firstPage.then(() => launchWorkerHost(input)), root: path.join(app.getPath("userData"), "worker-host"), runtimeRoot: path.join(process.env.LOCALAPPDATA || app.getPath("userData"), app.isPackaged ? "Wink" : "Wink-dev", "worker-host"), ptyModule, adopt: true, log: slog });
const terminalHost = createTerminalHost({
  authorize(event) {
    const origin = app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : new URL(DEV_URL).origin;
    if (!trustedTerminalSender(event, mainWindow?.webContents, origin)) throw new Error("Untrusted terminal caller");
  },
  owner: () => mainWindow?.webContents ?? null,
  mailbox: paneMailbox,
  workerAccountsEnabled: false,
  workerLaunch: (input) => resolveWorkerLaunch({ url: `http://127.0.0.1:${app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT)}`, token: serverToken }, terminalBridgeAccess, input),
  paneRuns,
  sessionBridge: () => terminalBridgeAccess?.url,
  remote: createRemoteHosts({
    hosts: async () => JSON.parse(await fs.promises.readFile(path.join(app.getPath("home"), ".orbit", "remote-hosts.json"), "utf8").catch(() => "{}")),
    own: async (name, ms) => (await deviceData(`/api/devices?hosts=1&name=${encodeURIComponent(name)}`, undefined, ms))?.hosts,
    owner: async () => JSON.parse(await fs.promises.readFile(path.join(process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit"), "signed-in.json"), "utf8").catch(() => "{}")).owner,
  }),
  scratchRoot,
  processes: paneProcesses,
  paneCleanup: createPaneCleanupWorker({ home: app.getPath("home"), tempRoot: scratchRoot, worktreeRoot: process.env.ORBIT_WORKTREE_ROOT || path.join(app.getPath("home"), "orbit-wt"), dataDir: process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit"), warn: slog }),
  snag: (snag) => spoolTeamSnag(path.join(app.getPath("userData"), "team-snags"), errorReports.consent, snag),
  loadPty: () => ({ spawn: (shell, args, options) => spawnTerminalPty(ptyModule(), shell, args, options) }),
  hostPty: process.platform === "win32" ? workerHost.open : null,
  priorityHelper: process.platform === "win32" ? stageGiveWay(path.join(app.getPath("userData"), "worker-host")).catch((error) => {
    slog(`worker priority unavailable: ${error.message}`);
    return null;
  }) : null,
  log: slog,
  async resolveCwd(botId) {
    if (app.isPackaged && !serverToken) throw new Error("Server is not ready");
    const port = app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT);
    // Server owns project-vs-workspace resolution so Electron never invents
    // a desk path or silently rewrites bot.cwd.
    const response = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(botId)}/terminal-cwd`, {
      headers: serverToken ? { Authorization: `Bearer ${serverToken}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 404) throw new Error("Unknown bot");
    if (!response.ok) throw new Error("Could not resolve terminal folder");
    return response.json();
  },
  botNames: paneBotNames,
});
const writeCredential = createCredentialWriter({
  packaged: app.isPackaged,
  isEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
  updateCredentials: updateSecureCredentialDocument,
  serverAccess: () => ({ port: app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT), token: serverToken }),
});
const terminalBridge = createTerminalBridge({ host: terminalHost, updater: app.isPackaged ? updaterBridge : undefined, errorReports, saveCredential: writeCredential, verify: (token) => import("./verify-bridge.mjs").then(({ createVerifyBridge }) => createVerifyBridge({ token, log: slog })) });
let terminalBridgeAccess = null;
ipcMain.handle("terminal:open", (event, input) => terminalHost.open(event, input));
ipcMain.handle("terminal:prestart", (event, input) => terminalHost.prestart(event, input));
ipcMain.handle("terminal:cancel-open", (event, botId) => terminalHost.cancelOpen(event, botId));
ipcMain.handle("terminal:write", (event, id, data) => terminalHost.write(event, id, data));
ipcMain.handle("terminal:acknowledge", (event, id) => terminalHost.acknowledge(event, id));
ipcMain.handle("terminal:watch", (event, id) => terminalHost.watch(event, id));
ipcMain.handle("terminal:resize", (event, id, cols, rows) => terminalHost.resize(event, id, cols, rows));
ipcMain.handle("terminal:close", (event, id) => terminalHost.close(event, id));
ipcMain.handle("terminal:read-bot", (event, botId, options) => {
  const origin = app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : new URL(DEV_URL).origin;
  if (!trustedTerminalSender(event, mainWindow?.webContents, origin)) throw new Error("Untrusted terminal caller");
  return terminalHost.readBot(botId, options);
});
ipcMain.handle("terminal:send-bot", (event, botId, input) => {
  const origin = app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : new URL(DEV_URL).origin;
  if (!trustedTerminalSender(event, mainWindow?.webContents, origin)) throw new Error("Untrusted terminal caller");
  return terminalHost.sendBot(botId, input, { typed: true });
});
ipcMain.handle("terminal:open-bot", (event, botId, input) => {
  const origin = app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : new URL(DEV_URL).origin;
  if (!trustedTerminalSender(event, mainWindow?.webContents, origin)) throw new Error("Untrusted terminal caller");
  return terminalHost.openForBot(botId, input);
});
ipcMain.handle("terminal:appearance", (event) => {
  const origin = app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : new URL(DEV_URL).origin;
  if (!trustedTerminalSender(event, mainWindow?.webContents, origin)) throw new Error("Untrusted terminal caller");
  return readTerminalAppearance();
});
let serverReady = !app.isPackaged;
// Packaged window URL state. `serverReady` stays a boolean for the rest of
// main (companion, activate-after-ready); this ternary is what createWindow
// and reveal consult so a failed boot cannot look like "still connecting".
let packagedBootPhase = BOOT_CONNECTING;
let secureCredentials = {};
let secureCredentialState = null;
// The forked server's copy, taken once at boot: credentials.bin PLUS any
// plaintext still sitting in config.json. It stays separate from
// secureCredentials on purpose. The post-reveal migrations decide whether to
// write credentials.bin by comparing config.json against secureCredentials,
// so folding absorbed plaintext into that document makes them skip the
// encrypted write while the config rewrite deletes the only copy.
let childEnvCredentials = {};

const CREDENTIALS_FILE = path.join(app.getPath("userData"), "credentials.bin");

/** Set once per launch: true when the store could not be READ, which is not
 * the same as the user having saved nothing. Everything downstream — the
 * server's view of "configured", and whether we may register a fresh
 * installation — keys off this rather than off an empty object. */
let credentialStoreUnavailable = false;

async function loadSecureCredentials() {
  const result = await readSecureCredentials({
    exists: () => fs.existsSync(CREDENTIALS_FILE),
    isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    readFile: () => fs.readFileSync(CREDENTIALS_FILE),
    decrypt: (buffer) => safeStorage.decryptStringAsync(buffer),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  credentialStoreUnavailable = result.status === "unavailable";
  if (credentialStoreUnavailable) {
    // Deliberately loud. A silent {} here is what made a keychain hiccup
    // look like "your connected apps are gone".
    slog(`credential store unreadable after retries (${result.error}); saved keys are not loaded this launch`);
  }
  return result.credentials;
}

/** Copy leftover plaintext secrets into memory for the child env. Do not
 * rewrite config.json here — wiping the file before the forked harness
 * loadConfig() would drop keys this session if they were not yet in the
 * OS store. Persist + wipe runs after reveal. */
function absorbPackagedPlaintextSecrets(credentials) {
  const dataDir = process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit");
  const configPath = path.join(dataDir, "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    let next = migrateWorkspaceCredentials(config, credentials).credentials;
    const apiKey = config?.composio?.apiKey;
    if (typeof apiKey === "string" && apiKey.trim().startsWith("ak_") && !next.composioApiKey) {
      next = { ...next, composioApiKey: apiKey.trim() };
    }
    return next;
  } catch (error) {
    if (error?.code !== "ENOENT") slog(`credential absorb failed: ${error?.message ?? error}`);
    return credentials;
  }
}

/** Boot credential bring-up, in the order the packaged app needs it: the
 * child env takes the absorbed plaintext, the serialized document takes only
 * what credentials.bin actually holds. Exported — and returning the opened
 * document — so that order is testable without an Electron runtime; getting
 * it wrong deletes user secrets. */
export function openSecureCredentialDocument(stored) {
  childEnvCredentials = app.isPackaged ? absorbPackagedPlaintextSecrets(stored) : stored;
  // An unreadable store must not become a WRITE of an empty document.
  secureCredentialState = createSecureCredentialState(stored, saveSecureCredentials, {
    writable: !credentialStoreUnavailable,
  });
  secureCredentials = secureCredentialState.read();
  return secureCredentials;
}

async function persistMigratedCredentials(derive) {
  if (secureCredentialState) {
    await updateSecureCredentialDocument(derive);
    return;
  }
  const credentials = derive(structuredClone(secureCredentials));
  await saveSecureCredentials(credentials);
  secureCredentials = credentials;
}

async function saveSecureCredentials(credentials) {
  // A failed read means we do not know what the existing encrypted document
  // contains. Never derive a replacement from that incomplete view: boot
  // migrations must leave plaintext in place so a later launch can retry.
  if (credentialStoreUnavailable) {
    throw new Error("The operating-system credential store could not be read this launch");
  }
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error("The operating-system credential store is unavailable");
  }
  fs.mkdirSync(path.dirname(CREDENTIALS_FILE), { recursive: true });
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(credentials));
  const temporary = `${CREDENTIALS_FILE}.${process.pid}.tmp`;
  const handle = fs.openSync(temporary, "w", 0o600);
  try {
    fs.writeFileSync(handle, encrypted);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  fs.renameSync(temporary, CREDENTIALS_FILE);
}

export async function secureComposioConfig() {
  const dataDir = process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit");
  const configPath = path.join(dataDir, "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!config?.composio || typeof config.composio !== "object") return;
    let changed = false;
    const apiKey = config?.composio?.apiKey;
    if (typeof apiKey === "string" && apiKey.trim().startsWith("ak_")) {
      await persistMigratedCredentials((credentials) => ({
        ...credentials,
        composioApiKey: credentials.composioApiKey || apiKey.trim(),
      }));
      config.composio.apiKey = "";
      changed = true;
    } else if (typeof apiKey === "string" && apiKey.trim()) {
      config.composio.apiKey = "";
      changed = true;
    }
    // These were the old Connect credential and endpoint. They are no longer
    // read; remove them during the upgrade so an unused secret is not left in
    // plaintext indefinitely.
    for (const field of ["key", "url"]) {
      if (Object.hasOwn(config.composio, field)) {
        delete config.composio[field];
        changed = true;
      }
    }
    if (!changed) return;
    const temporary = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, configPath);
  } catch (error) {
    if (error?.code !== "ENOENT") slog(`credential migration failed: ${error?.message ?? error}`);
  }
}

// The remaining workspace credentials (xai/box/voice keys) get
// the same at-rest treatment as the Composio key above. New packaged-app
// saves go straight through credential:set below; this boot-time sweep also
// migrates plaintext left by older versions or direct development clients.
// See workspace-credentials.mjs for the exact rules.
export async function secureWorkspaceConfig() {
  const dataDir = process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit");
  const configPath = path.join(dataDir, "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const migrated = migrateWorkspaceCredentials(config, {});
    // credentials.bin first: if the OS store cannot take the secrets, the
    // plaintext stays put and the next boot retries — losing the only copy
    // is the one unacceptable outcome
    if (migrated.credentialsChanged) await persistMigratedCredentials((credentials) => migrateWorkspaceCredentials(config, credentials).credentials);
    if (!migrated.configChanged) return;
    const temporary = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(migrated.config, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, configPath);
  } catch (error) {
    if (error?.code !== "ENOENT") slog(`credential migration failed: ${error?.message ?? error}`);
  }
}

function composioBrokerUrl() {
  return verifyProbe ? "" : resolveComposioBrokerUrl(process.env.OMB_COMPOSIO_BROKER_URL);
}

// The packaged app has no terminal: everything about the server child's life
// goes to server.log in the OS log dir (~/Library/Logs/Orbit on macOS,
// Console.app-visible; %APPDATA%\Orbit\logs on Windows), which is also
// why stdio is piped, not inherited — under a Finder/Explorer launch the
// parent's stdio leads nowhere and a failed boot is otherwise undiagnosable.
const LOG_DIR = app.getPath("logs");
let logStream = null;
import {
  companionAdvertisedHostedUrl,
  companionEnabledAtRest,
  companionOriginTarget,
  companionPairing,
  companionCloudDesktopAccess,
  companionRevoke,
  companionRunning,
  companionState,
  updateCompanionHarness,
  rememberCompanionEnabled,
  rememberCompanionKeepAwake,
  setCompanionHostedUrl,
  setCompanionLifecycleListener,
  startCompanion,
  stopCompanion,
} from "./companion.mjs";

const keepAwake = createKeepAwakeController(powerSaveBlocker);

function companionParked() {
  return companionParkedOnDesktop({ platform: process.platform, packaged: app.isPackaged });
}

function syncCompanionKeepAwake(companionEnabled, requested) {
  keepAwake.setCompanion(companionEnabled, requested);
}

function slog(line) {
  try {
    if (!logStream) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      logStream = fs.createWriteStream(path.join(LOG_DIR, "server.log"), { flags: "a" });
    }
    logStream.write(`[${new Date().toISOString()}] ${redactSecretsInLine(line)}\n`);
  } catch {
    /* logging must never break startup */
  }
}

installMainCrashLogging({ process, app, log: slog });

// ── managed companion connection ───────────────────────────────────────
// Account onboarding provisions one remote Cloudflare Tunnel per desktop,
// then calls reconcileManagedCompanionEndpointProvision below. Only the
// endpoint is public state. The connector token stays in credentials.bin and
// is passed to cloudflared through a private token file by the lifecycle
// module — never through IPC, argv, the environment, or logs.
let managedCompanionConnector = null;
let companionAccountService = null;
let companionDesiredThisLaunch = false;
let companionLaunchGeneration = 0;
let advertisementTransition = Promise.resolve();

/** The one serialized credential mutation hook. Account onboarding and every
 * other runtime credential writer share this state, so persisting a tunnel
 * token can never overwrite an API key saved at the same time (or vice
 * versa). */
export async function updateSecureCredentialDocument(derive, afterPersist) {
  if (!secureCredentialState) throw new Error("Secure credentials are not ready");
  try {
    return await secureCredentialState.update(derive, afterPersist);
  } finally {
    secureCredentials = secureCredentialState.read();
  }
}

function publicManagedCompanionState() {
  const access = managedCompanionTunnelAccess(secureCredentials);
  const status = managedCompanionConnector?.getStatus();
  if (status) {
    const publicState = {
      status: status.status,
      configured: status.configured,
      ready: status.ready,
    };
    if (status.endpoint) publicState.url = status.endpoint;
    if (status.retryInMs) publicState.retryInMs = status.retryInMs;
    if (status.error) publicState.error = status.error;
    return publicState;
  }
  return access
    ? { status: "stopped", configured: true, ready: false, url: access.endpoint }
    : { status: "unconfigured", configured: false, ready: false };
}

function decorateDesktopCompanionState(state) {
  // The panel polls this state, so a sidecar that exited on its own releases
  // the blocker within one poll instead of keeping the computer awake forever.
  syncCompanionKeepAwake(state.enabled && !state.error, state.keepAwake === true);
  return { ...state, managedConnection: publicManagedCompanionState() };
}

async function desktopCompanionState() {
  return decorateDesktopCompanionState(await companionState());
}

function companionLaunchOptions(hostedUrl = null) {
  return {
    resourcesPath: process.resourcesPath,
    harnessPort: SERVER_PORT,
    harnessToken: serverToken,
    hostedUrl,
    log: slog,
  };
}

function ensureManagedCompanionConnector() {
  if (managedCompanionConnector) return managedCompanionConnector;
  managedCompanionConnector = createManagedCompanionTunnel({
    binaryPath: resolveCloudflaredBinary({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
    }),
    guardianEntry: resolveManagedCompanionGuardian({ appPath: app.getAppPath() }),
    runtimeExecutable: process.execPath,
    runtimeRoot: path.join(app.getPath("userData"), "managed-companion-tunnel"),
    onChange: (status) => {
      slog(`managed companion connection ${status.status}`);
      if (!companionDesiredThisLaunch) return;
      void reconcileCompanionAdvertisement(status.ready ? status.endpoint : null);
    },
    log: slog,
  });
  return managedCompanionConnector;
}

/** Publish a hosted address only after its connector has passed public health
 * verification. Updating the owned sidecar in place preserves the exact
 * private origin generation and cannot invalidate an open pairing window. */
function reconcileCompanionAdvertisement(
  endpoint,
  ownedGeneration = companionLaunchGeneration,
) {
  const normalizedEndpoint = endpoint || null;
  const work = advertisementTransition.then(async () => {
    if (
      ownedGeneration !== companionLaunchGeneration ||
      !companionDesiredThisLaunch ||
      !companionRunning() ||
      companionAdvertisedHostedUrl() === normalizedEndpoint
    ) {
      return desktopCompanionState();
    }
    const updated = await setCompanionHostedUrl(normalizedEndpoint);
    return { ...updated, managedConnection: publicManagedCompanionState() };
  });
  advertisementTransition = work.then(
    () => {},
    () => {},
  );
  return work;
}

async function startManagedCompanionConnection({ waitForVerification = true } = {}) {
  if (companionAccountCleanupPending(secureCredentials)) {
    return publicManagedCompanionState();
  }
  const access = managedCompanionTunnelAccess(secureCredentials);
  if (!access) return publicManagedCompanionState();
  const target = companionOriginTarget();
  if (!target) return publicManagedCompanionState();
  const operation = ensureManagedCompanionConnector().start({ ...access, originTarget: target });
  if (!waitForVerification) {
    void operation.catch(() => {});
    return publicManagedCompanionState();
  }
  const status = await operation;
  await reconcileCompanionAdvertisement(status.ready ? status.endpoint : null);
  return publicManagedCompanionState();
}

async function startDesktopCompanion({ waitForHosted = true, remember = true } = {}) {
  if (companionParked()) return desktopCompanionState();
  companionDesiredThisLaunch = true;
  companionLaunchGeneration += 1;
  // Direct LAN comes up first. The hosted endpoint is added in place only
  // after the guardian has verified the public route to this exact sidecar.
  const localState = await startCompanion(companionLaunchOptions());
  if (!localState.enabled || localState.error) {
    companionDesiredThisLaunch = false;
    return desktopCompanionState();
  }
  if (remember) rememberCompanionEnabled(true);
  await startManagedCompanionConnection({ waitForVerification: waitForHosted });
  return desktopCompanionState();
}

async function stopDesktopCompanion({ remember = true } = {}) {
  companionDesiredThisLaunch = false;
  companionLaunchGeneration += 1;
  if (remember) rememberCompanionEnabled(false);
  syncCompanionKeepAwake(false, false);
  await managedCompanionConnector?.stop();
  await stopCompanion();
  return desktopCompanionState();
}

setCompanionLifecycleListener(({ expected, pid }) => {
  if (expected) return;
  slog(`owned companion exited unexpectedly pid=${pid ?? "unknown"}`);
  companionDesiredThisLaunch = false;
  companionLaunchGeneration += 1;
  syncCompanionKeepAwake(false, false);
  // stop() invalidates the guardian's owner pipe synchronously, before the
  // sidecar module removes this generation's private socket.
  void managedCompanionConnector?.stop().catch(() => {});
});

/** Narrow main-process hook for the account onboarding flow. Its return value
 * is explicitly secret-free and can be used to refresh the settings panel. */
export async function reconcileManagedCompanionEndpointProvision(provision) {
  await updateSecureCredentialDocument((credentials) =>
    withManagedCompanionTunnelAccess(credentials, provision),
  );
  if (companionDesiredThisLaunch) {
    await startManagedCompanionConnection({ waitForVerification: true });
  }
  return publicManagedCompanionState();
}

/** Called only after the control plane has revoked/deleted the endpoint. */
export async function clearManagedCompanionEndpointCredentials() {
  await updateSecureCredentialDocument((credentials) =>
    withoutManagedCompanionTunnelAccess(credentials),
  );
  await managedCompanionConnector?.stop();
  if (companionDesiredThisLaunch) await reconcileCompanionAdvertisement(null);
  return publicManagedCompanionState();
}

/** Account sign-out must stop advertising the hosted route before it asks
 * the control plane to revoke anything, but it must not erase the retry
 * credentials until that remote cleanup is durably scheduled. */
async function stopManagedCompanionEndpointLocally() {
  await managedCompanionConnector?.stop();
  if (companionDesiredThisLaunch) await reconcileCompanionAdvertisement(null);
  return publicManagedCompanionState();
}

async function activatePersistedManagedCompanionEndpoint() {
  if (companionDesiredThisLaunch) {
    return startManagedCompanionConnection({ waitForVerification: true });
  }
  return publicManagedCompanionState();
}

function installationDisplayName() {
  const hostname = [...os.hostname()]
    .filter((character) => character.codePointAt(0) >= 32 && character.codePointAt(0) !== 127)
    .join("")
    .trim();
  return hostname.slice(0, 80) || "This computer";
}

function ensureCompanionAccountService() {
  if (companionAccountService) return companionAccountService;
  const baseURL = resolveCompanionControlPlaneURL({
    isPackaged: app.isPackaged,
    environment: process.env,
  });
  let client = null;
  if (baseURL) {
    try {
      client = createControlPlaneClient({ baseURL });
    } catch {
      // An invalid explicit override disables hosted access. Direct LAN,
      // Bonjour, and Tailscale pairing remain completely independent.
    }
  }
  companionAccountService = createCompanionAccountService({
    client,
    readCredentials: () => secureCredentialState?.read() ?? secureCredentials,
    updateCredentials: updateSecureCredentialDocument,
    identity: {
      name: installationDisplayName(),
      platform:
        process.platform === "win32"
          ? "windows"
          : process.platform === "darwin"
            ? "darwin"
            : "linux",
      appVersion: app.getVersion().slice(0, 64),
    },
    newClientInstanceId: randomUUID,
    activatePersistedEndpoint: activatePersistedManagedCompanionEndpoint,
    stopManagedEndpoint: stopManagedCompanionEndpointLocally,
    managedConnectionState: publicManagedCompanionState,
    companionIsOn: () => companionDesiredThisLaunch,
  });
  return companionAccountService;
}

const LOG_TAIL_BYTES = 256 * 1024;

function readLogTail(logPath) {
  try {
    const size = fs.statSync(logPath).size;
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const handle = fs.openSync(logPath, "r");
    try {
      const buffer = Buffer.alloc(size - start);
      fs.readSync(handle, buffer, 0, buffer.length, start);
      return decodeLogTail(buffer, start > 0);
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return null;
  }
}

// Everything the bug-report bundle needs. The config summary comes from the
// server's own booleans-only /api/config status (credentials are never
// echoed), and the log goes through the redactor in diagnostics.mjs — so the
// file is safe to paste into a public issue even if a future log line ever
// carried a secret.
async function gatherDiagnostics() {
  const serverStatus = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/config`, {
    ...(serverToken ? { headers: { Authorization: `Bearer ${serverToken}` } } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(3_000),
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  const logPath = path.join(LOG_DIR, "server.log");
  const log = readLogTail(logPath);
  return buildDiagnosticsReport({
    appInfo: {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      node: process.versions.node,
      packaged: app.isPackaged,
      uptimeSeconds: Math.round(process.uptime()),
    },
    configSummary: serverStatus ?? {},
    logTail: log?.tail ?? "",
    scrub: {
      home: os.homedir(),
      user: process.env.USERNAME ?? process.env.USER ?? "",
      app: app.isPackaged ? process.resourcesPath : app.getAppPath(),
    },
  });
}

// Set by startServerPackaged: true only when every failing candidate port was
// taken by another process — decides which error-page message renders.
let serverStartConflictOnly = false;
let serverKeptStopping = false;
let quitting = false;

async function startServerOn(port) {
  let desktop = "";
  try { desktop = app.getPath("desktop"); } catch {}
  let downloads;
  try { downloads = app.getPath("downloads"); } catch {}
  const entry = path.join(process.resourcesPath, "server", "packaged-boot.js");
  const childEnv = managedComposioChildEnvironment(composioBrokerUrl(), childEnvCredentials, {
    ...process.env,
    OMB_STATIC_DIR: path.join(process.resourcesPath, "ui"),
    OMB_RESOURCES_PATH: process.resourcesPath,
    OMB_SKILLS_DIR: path.join(process.resourcesPath, "skills"),
    OMB_PORT: String(port),
    OMB_USER_DATA: app.getPath("userData"),
    OMB_APP_VERSION: app.getVersion(),
    OMB_DOWNLOADS_DIR: downloads,
    OMB_DESKTOP_DIR: desktop,
    OMB_PACKAGED: "1",
    ...(BRAND?.leadBot && { OMB_BRAND_LEAD_BOT: JSON.stringify(BRAND.leadBot) }),
    ...(startupWindowMs && { OMB_STARTUP_WINDOW_MS: String(startupWindowMs) }),
    OMB_STARTUP_FORK_MS: String(Math.round(process.uptime() * 1000)),
    ...(childEnvCredentials.composioApiKey
      ? { COMPOSIO_API_KEY: childEnvCredentials.composioApiKey }
      : {}),
    // "we could not read your keys" must not reach the UI as "you have none"
    OMB_CREDENTIAL_STORE: credentialStoreUnavailable ? "unavailable" : "ok",
    // one env var per stored workspace secret (xai/box/voice);
    // the server prefers these over config.json, whose plaintext fields
    // the boot migration has deleted
    ...workspaceCredentialEnv(childEnvCredentials),
    ...googleServerEnv(GOOGLE_CLIENT),
    ...crashReportsEnv(ERROR_REPORT_DSN),
    WINK_STATS_URL: STATS_URL,
    OMB_DISPLAY_SCALE: String(Math.round(screen.getPrimaryDisplay().scaleFactor * 100)),
    OMB_DISPLAY_COUNT: String(screen.getAllDisplays().length),
    ...(terminalBridgeAccess
      ? {
          OMB_TERMINAL_URL: terminalBridgeAccess.url,
          OMB_TERMINAL_TOKEN: terminalBridgeAccess.token,
        }
      : {}),
  });
  slog(`fork ${entry} port=${port}`);
  const proc = utilityProcess.fork(entry, [], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  keepAwake.setPhoneServer(proc);
  registerRoomThumbs(proc, nativeImage);
  const tokenReady = waitForAppToken(proc, SERVER_BOOT_TIMEOUT_MS);
  proc.stdout?.setEncoding("utf8").on("data", (d) => slog(`[out] ${String(d).trimEnd()}`));
  proc.stderr?.setEncoding("utf8").on("data", (d) => slog(`[err] ${String(d).trimEnd()}`));
  proc.once("spawn", () => slog(`spawned pid=${proc.pid}`));
  let exited = false;
  let killed = false;
  proc.once("exit", (code) => {
    exited = true;
    if (!killed) errorReports.capture({ process: "server", code: "SERVER_GONE", site: ERROR_SITES.serverGone, exitCode: code });
    if (!killed) crashStats.capture("server", "server-gone", code);
    if (serverProc === proc) {
      serverToken = null;
      appAuthorization.bind(`http://127.0.0.1:${port}`, null);
      updateCompanionHarness(port, null);
      serverProc = null;
      reviveServer();
    }
    slog(`exited code=${code}`);
  });
  // wait for the port to answer (fresh machine: first boot writes data dirs).
  // Identity check is by PID: a dev harness server has the same API shape,
  // so only the child we actually forked (matching pid + static serving)
  // counts as ours.
  // The budget is wall-clock, not a fixed poll count: a healthy boot can take
  // well past 20s on cold machines or when pre-listen network calls stall,
  // and reaping an about-to-listen child reads to the user as
  // "something else is using its ports" even though nothing was on them.
  // The probe itself is deadline-bounded (a hung health endpoint cannot wedge
  // us here forever) and reports WHY it gave up, so the error page can tell
  // port conflict apart from slow startup.
  const identity = await pollServerIdentity({
    port,
    // Getter, not value: proc.pid stays undefined until the async `spawn`
    // event fires, and capturing it here would make the probe judge our own
    // child a "foreign owner" on its first health answer.
    pid: () => proc.pid,
    bootTimeoutMs: SERVER_BOOT_TIMEOUT_MS,
    isExited: () => exited,
  });
  if (identity.outcome === "ready") {
    const token = await tokenReady;
    if (token && !exited) return { proc, token };
  }
  if (identity.outcome === "exited") {
    slog(`child on port ${port} exited before answering /api/health`);
  } else {
    if (identity.outcome === "timeout") errorReports.capture({ process: "main", code: "STARTUP_TIMEOUT", site: ERROR_SITES.startupTimeout });
    if (identity.outcome === "timeout") crashStats.capture("main", "startup-timeout");
    slog(
      identity.outcome === "foreign-owner"
        ? `port ${port} answered health checks from another process`
        : `child on port ${port} did not answer /api/health within ${SERVER_BOOT_TIMEOUT_MS / 1000}s`,
    );
  }
  try {
    killed = true;
    proc.kill();
  } catch {}
  return { proc: null, reason: identity.outcome };
}

async function startServerPackaged() {
  const started = await startOnPorts({ ports: verifyProbe ? [verifyProbePort] : [8799, 18799, 28799], start: startServerOn });
  if (!started.proc) {
    serverStartConflictOnly = started.everyPortForeignOwned;
    return false;
  }
  serverProc = started.proc;
  SERVER_PORT = started.port;
  serverToken = started.token;
  void crashStats.flush();
  appAuthorization.bind(`http://127.0.0.1:${SERVER_PORT}`, serverToken);
  updateCompanionHarness(SERVER_PORT, serverToken);
  return true;
}

const reviveServer = createServerRevival({
  quitting: () => quitting,
  start: () => {
    // Keys saved since boot live in the dead child's memory; rebuild its env from the current document.
    childEnvCredentials = absorbPackagedPlaintextSecrets(secureCredentials);
    return startServerPackaged();
  },
  show: (state) => {
    slog(`server revival: ${state}`);
    serverReady = state === "ready";
    serverKeptStopping = state === "stopped";
    packagedBootPhase = state === "restarting" ? BOOT_CONNECTING : serverReady ? BOOT_READY : BOOT_FAILED;
    // A fresh child holds no Google session until this push.
    if (serverReady) void pushGoogleSession(secureCredentials.googleAccount ?? null);
    // A revived server can land on another port, and reports queued while it was down would otherwise wait for the next app start.
    if (serverReady && !verifyProbe) {
      const mailboxUrl = `http://127.0.0.1:${SERVER_PORT}`;
      const published = terminalBridgeAccess ? publishTerminalDiscovery(app.getPath("userData"), terminalBridgeAccess, mailboxUrl).catch(slog) : Promise.resolve();
      void published.then(() => deliverMailboxOutbox(app.getPath("userData"), mailboxUrl, paneRuns)).then(() => terminalHost.shareOpen()).catch(slog);
    }
    livePackagedWindow()
      ?.loadURL(state === "restarting" ? connectingPageHref(undefined, "packaged.restarting") : packagedWindowHref())
      .catch(() => {});
  },
});

async function syncDevTerminalBridge() {
  if (app.isPackaged || !terminalBridgeAccess || !serverToken) return;
  const port = Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/internal/terminal-bridge`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${serverToken}`, "content-type": "application/json" },
      body: JSON.stringify(terminalBridgeAccess),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    slog(`development terminal bridge sync failed: ${error?.message ?? error}`);
  }
}

onUpdaterState((state) => {
  try {
    serverProc?.postMessage({ type: "openmausbot:update-state", state });
  } catch (error) {
    slog(`update state sync failed: ${error?.message ?? error}`);
  }
});

function syncManagedComposioCredentials() {
  if (!serverProc) return;
  try {
    serverProc.postMessage({
      type: "openmausbot:managed-composio",
      access: managedComposioAccess(composioBrokerUrl(), secureCredentials),
    });
  } catch (error) {
    slog(`connected-apps credential sync failed: ${error?.message ?? error}`);
  }
}

// The page is built at failure time (not import time): the message depends on
// how the boot failed, and the log path comes from LOG_DIR so Windows and
// Linux users see their real location instead of a macOS guess. The path is
// shown as text — a file:// link would reach setWindowOpenHandler, which
// only opens http(s).
function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function uiLocale() {
  return resolveUiLocale(readLocalePreference(app.getPath("userData")), app.getLocale());
}
function nativeText(key, vars) {
  return translateNative(uiLocale(), key, vars);
}
function showSaveCopyError(parent, error) {
  const options = {
    type: "warning",
    title: nativeText("native.saveCopyFailed"),
    message: nativeText("native.saveCopyFailedBody"),
    detail: error?.message ?? String(error),
  };
  void (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
}

function buildErrorPage({ allPortsOccupied, keptStopping, retry }) {
  const serverLogPath = path.join(LOG_DIR, "server.log");
  const reason = keptStopping
    ? nativeText("packaged.bootStopped")
    : allPortsOccupied
      ? nativeText("packaged.bootPorts")
      : nativeText("packaged.bootTimeout");
  const look = nativeLook();
  const caption = process.platform === "win32" ? WINDOWS_CAPTION_HEIGHT : 0;
  const drag = caption
    ? `<div style="position:fixed;top:0;left:0;right:0;height:${caption}px;-webkit-app-region:drag;background:${look.color}"></div>`
    : "";
  const inset = caption ? `padding-top:${caption}px;box-sizing:border-box;` : "";
  const button = retry
    ? `<button onclick="location.assign('${retry}')" style="margin-top:20px;border:0;border-radius:9px;background:${look.symbolColor};color:${look.color};padding:9px 14px;font:inherit;font-weight:600;cursor:pointer">${escapeHtml(nativeText("packaged.deviceRetry"))}</button>`
    : "";
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(
      markFailedBootPage(
        `<html lang="${uiLocale()}">${look.style}<body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:${look.color};color:${look.symbolColor};font-size:15px;${inset}">${drag}<div style="text-align:center;max-width:360px"><svg width="48" height="48" viewBox="0 0 256 256" role="img" aria-label="Wink" style="display:block;margin:0 auto"><defs><linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1f2747"/><stop offset="1" stop-color="#0a0e19"/></linearGradient></defs><rect x="12" y="12" width="232" height="232" rx="54" fill="url(#tile)" stroke="#323b5c" stroke-width="3"/><path d="M72 86 L122 128 L72 170" fill="none" stroke="#ff4d9d" stroke-width="28" stroke-linecap="round" stroke-linejoin="round"/><rect x="146" y="156" width="52" height="28" rx="14" fill="#ffd447"/></svg><h2 style="margin:12px 0 6px">${escapeHtml(nativeText("packaged.bootTitle"))}</h2><p style="color:${look.symbolColor}b3;line-height:1.5">${escapeHtml(reason)} ${escapeHtml(nativeText("packaged.bootCheckLog"))}</p>${button}<details style="margin-top:8px;font-size:12px;color:${look.symbolColor}b3"><summary style="cursor:pointer;width:fit-content;margin:0 auto">${escapeHtml(nativeText("packaged.bootDetails"))}</summary><code style="display:block;margin-top:6px;word-break:break-all;color:${look.symbolColor}">${escapeHtml(serverLogPath)}</code></details></div></body>`,
      ),
    )
  );
}

// How long one packaged-server child gets to answer /api/health before the
// parent reaps it and tries the next port. Wall-clock, deliberately generous:
// first boots write data dirs and pre-listen network calls (managed composio,
// workspace credentials) can stall a healthy child far past 20s on some
// machines, which used to surface as the misleading "ports are busy" page.
const SERVER_BOOT_TIMEOUT_MS = 60_000;

let cuaReady = Promise.resolve({ mode: "unavailable", reason: "not-started" });
const displayMediaGuard = createDisplayMediaGuard();
let displayMediaRequestCount = 0;

function rendererOrigin() {
  return new URL(app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : DEV_URL).origin;
}

function respondToDisplayMediaRequest(callback, response) {
  const error = invokeDisplayMediaCallback(callback, response);
  // An empty response intentionally rejects the renderer request, and Electron
  // can surface that rejection by throwing from the callback. A selected
  // source should never fail delivery, so keep that path visible in logs.
  if (error && response.video) {
    console.error("[screen-preview] failed to deliver selected source:", error);
  }
}

let cachedTailnet = "";
let cachedSelfHost = "";

function tailscaleStatus(command) {
  return new Promise((resolve) => {
    execFile(command, ["status", "--json"], { timeout: 3000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : stdout));
  });
}

// Only a found tailnet is cached: Tailscale may start after Orbit. `fresh` looks again, as Tailscale may also have stopped.
async function localTailnet(fresh = false) {
  const configuredHost = process.env.ORBIT_REMOTE_HOST;
  const fromHost = deviceTailnet(configuredHost);
  if (fromHost && !fresh) {
    cachedSelfHost = normalizedHost(configuredHost);
    return fromHost;
  }
  if (cachedTailnet && !fresh) return cachedTailnet;
  for (const command of tailscaleCommands(process.platform)) {
    const status = await tailscaleStatus(command);
    cachedTailnet = tailnetFromStatus(status, fromHost);
    // A stopped Tailscale can answer nothing; the name found before is still this PC's.
    cachedSelfHost = fromHost ? normalizedHost(configuredHost) : selfHostFromStatus(status) || cachedSelfHost;
    if (cachedTailnet) break;
  }
  return cachedTailnet;
}

// Only loopback gets the app token. A PC window reads its own picker with its session cookie.
async function deviceData(path, origin, ms = 2000) {
  try {
    const options = { redirect: "error", signal: AbortSignal.timeout(ms) };
    const port = app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT);
    const response = origin
      ? await session.fromPartition(DEVICE_WINDOW_PARTITION).fetch(origin + path, options)
      : await fetch(`http://127.0.0.1:${port}${path}`, { ...options, headers: serverToken ? { Authorization: `Bearer ${serverToken}` } : {} });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function listedDeviceName(origin, ...hosts) {
  const rows = (await deviceData("/api/devices", origin))?.devices;
  if (!Array.isArray(rows)) return "";
  const row = rows.find((pc) => hosts.length
    ? hosts.includes(pc?.host) || hosts.includes(pc?.relayHost)
    : pc?.current === true);
  return deviceWindowName(row?.name);
}

// The PC's login cookie lives only in its window's session, so the browser would get a 401.
async function openDeviceLinkedFile(devices, target, name) {
  try {
    const response = await devices.fetch(target);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "wink-device-"));
    const filePath = path.join(folder, name);
    await saveDeviceLinkedFile(response, filePath);
    await openLocalFile(filePath, { shell });
  } catch (error) {
    slog(`device linked file: ${error?.message ?? error}`);
    dialog.showErrorBox("Wink", nativeText("packaged.deviceFileFailed"));
  }
}

async function openDeviceWindow(rawHost, rawName, relayHost, pickerOrigin) {
  const base = GOOGLE_CLIENT?.teamRelay;
  // A PC that also has a relay host takes it as soon as Tailscale stops.
  const tailnet = relayDeviceUrl(rawHost, base) ? "" : await localTailnet(Boolean(relayDeviceUrl(relayHost, base)));
  // Without Tailscale, a PC with a team relay host opens over that host in the same window.
  const relayPc = tailnet ? "" : [rawHost, relayHost].find((host) => relayDeviceUrl(host, base)) ?? "";
  if (!tailnet && !relayPc) {
    slog("device window: refused");
    return false;
  }
  const url = relayPc ? new URL(`https://${relayPc}/`) : deviceWindowUrl(rawHost, tailnet);
  // A jump inside a PC window carries only the address. Its picker may already know a PC missing here.
  const hosts = [url.hostname, normalizedHost(rawHost), relayDeviceUrl(relayHost, base) && relayHost].filter(Boolean);
  const label = relayPc.split(".")[0];
  const pcName = (value) => {
    const name = deviceWindowName(value);
    return relayPc && (name === "Wink" || name === label || name.startsWith(`${label}.`)) ? "" : name;
  };
  let picked = pcName(rawName);
  if (!picked || hosts.some((host) => host === picked || host.split(".")[0] === picked)) {
    picked = pcName(await listedDeviceName(null, ...hosts));
    if (!picked && pickerOrigin) picked = pcName(await listedDeviceName(pickerOrigin, ...hosts));
  }
  // A window with no session for that host signs in with Google through the browser once; a PC whose Wink can't hand that over opens in the browser.
  const signedOut = Boolean(relayPc) && !deviceWindows.has(url.origin)
    && !(await session.fromPartition(DEVICE_WINDOW_PARTITION).cookies.get({ url: url.origin, name: PHONE_COOKIE })).length;
  const handOff = signedOut ? await relayHandOffReady(url.origin) : true;
  if (handOff === false) {
    slog(`device window ${url.hostname}: browser`);
    await shell.openExternal(relayDeviceUrl(relayPc, base));
    return true;
  }
  // A PC that doesn't answer opens on its Can't reach page; Retry signs in once its Wink is back on the relay.
  const pairNow = signedOut && handOff === true;
  // No cookie for this PC means this app never pasted its link, so Home would answer 401. A relay whose Wink can
  // sign this app in opens that PC's window over the relay; an older one with Google keeps the browser.
  const unpaired = !relayPc && !deviceWindows.has(url.origin) && Boolean(relayDeviceUrl(relayHost, base))
    && !(await session.fromPartition(DEVICE_WINDOW_PARTITION).cookies.get({ url: url.origin })).length;
  if (unpaired) {
    const relayReady = await relayHandOffReady(`https://${relayHost}`);
    if (relayReady) return openDeviceWindow(relayHost, picked);
    const ready = relayReady === false && await readyRelayDeviceUrl(relayHost, base);
    if (ready && await shell.openExternal(ready).then(() => true, () => false)) {
      slog(`device window ${url.hostname}: browser`);
      return true;
    }
  }
  slog(`device window ${url.hostname}: ${handOff === null ? "unreachable" : "window"}`);
  openOrFocus(deviceWindows, url.origin, () => {
    let name = picked || (relayPc ? "Wink" : url.hostname.split(".")[0]);
    let title = relayPc && name === "Wink" ? name : deviceWindowTitle(name, url.hostname);
    const look = nativeLook();
    const win = new BrowserWindow({
      ...desktopViewerWindowOptions(),
      backgroundColor: look.color,
      title,
      icon: WINDOW_ICON,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        partition: DEVICE_WINDOW_PARTITION,
        ...pointDevicePreferences(url.href),
      },
      ...verifyProbe?.windowOptions(),
    });
    if (process.platform === "win32") watchPointDevice(win, url.href);
    const linkPage = () => deviceLinkPage({
      host: url.host,
      title,
      heading: title,
      help: nativeText("packaged.deviceLinkHelp", { name }),
      placeholder: `https://${url.host}/remote?key=...`,
      submit: nativeText("packaged.deviceLinkSubmit"),
      invalid: nativeText("packaged.deviceLinkInvalid"),
      look,
    });
    const connectingPage = () => deviceConnectingPage({ title, heading: nativeText("packaged.deviceConnecting", { name }), look });
    const failurePage = () => deviceUnreachablePage({
      host: url.host,
      title,
      heading: nativeText("packaged.deviceUnreachable", { name }),
      help: nativeText(relayPc ? "packaged.deviceRelayUnreachableHelp" : "packaged.deviceUnreachableHelp"),
      retry: nativeText("packaged.deviceRetry"),
      look,
    });
    if (!relayPc) deviceLinkPages.set(win, linkPage());
    const rename = (value) => {
      const next = pcName(value);
      if (!next || next === name || win.isDestroyed()) return;
      const page = win.webContents.getURL();
      const linking = page.startsWith(deviceLinkPages.get(win));
      const connecting = page === connectingPage();
      name = next;
      title = deviceWindowTitle(name, url.hostname);
      win.setTitle(title);
      if (!relayPc) deviceLinkPages.set(win, linkPage());
      if (linking || connecting) void win.loadURL(linking ? deviceLinkPages.get(win) : connectingPage()).catch(() => {});
    };
    win.webContents.on("did-navigate", async (_event, target, code) => {
      if (code !== 200 || !sameDesktopViewerOrigin(target, url.origin)) return;
      // After sign-in the PC can identify itself, even before its record has synced here.
      const current = await listedDeviceName(url.origin);
      if (current) rename(current);
      else if (!picked) rename(await listedDeviceName(null, ...hosts));
    });
    if (relayPc) {
      // Home sends a signed-out window to its pair page; the browser signs in with Google and this window claims it.
      let pairing = false;
      devicePairing.set(win, async () => {
        if (pairing) return;
        pairing = true;
        deviceLoads.get(win)?.hold?.();
        const loading = connectingPage();
        if (win.webContents.getURL() !== loading) void win.loadURL(loading).catch(() => {});
        const stop = new AbortController();
        const abort = () => stop.abort();
        win.once("closed", abort);
        const result = await relayHandOff(url.origin, {
          openExternal: (href) => shell.openExternal(href),
          setCookie: (cookie) => session.fromPartition(DEVICE_WINDOW_PARTITION).cookies.set(cookie),
          signal: stop.signal,
          name: os.hostname(),
          tab: { lang: uiLocale(), open: nativeText("packaged.deviceTabOpen"), close: nativeText("packaged.deviceTabClose"), failed: nativeText("google.failedHint") },
        }).catch(() => "refused");
        pairing = false;
        if (!win.isDestroyed()) win.off("closed", abort);
        if (win.isDestroyed()) return;
        if (result === "signed-in") {
          if (revealWindow(win)) {
            win.show();
            win.focus();
          }
          return void win.loadURL(url.toString()).catch(() => {});
        }
        slog(`device window ${url.hostname}: sign-in ${result}`);
        // A refused hand-off keeps the browser sign-in this PC had before; anything else waits on Retry.
        if (result === "refused" && await shell.openExternal(relayDeviceUrl(relayPc, base)).then(() => true, () => false)) return void win.close();
        void win.loadURL(failurePage()).catch(() => {});
      });
    } else if (!unpaired && relayDeviceUrl(relayHost, base)) {
      // A login cookie Home no longer takes also answers 401: that window hands off the same way.
      let pairing = false;
      devicePairing.set(win, async () => {
        if (pairing) return;
        pairing = true;
        const ready = await readyRelayDeviceUrl(relayHost, base);
        if (ready && await shell.openExternal(ready).then(() => true, () => false)) return void (win.isDestroyed() || win.close());
        devicePairing.delete(win);
        if (!win.isDestroyed() && win.webContents.getURL() !== deviceLinkPages.get(win)) void win.loadURL(deviceLinkPages.get(win));
      });
    }
    const devices = win.webContents.session;
    serveNativeFonts(devices.protocol, FONTS_DIR);
    const linkedFile = (target) => handleDeviceLinkedFile(target, url.origin, { createWindow: (options) => new BrowserWindow(verifyProbe ? verifyProbe.windowOptions(options) : options), webContents: win.webContents, openFile: (href, name) => openDeviceLinkedFile(devices, href, name), log: slog });
    setDevicePermissions(devices, { origin: deviceOrigin, micAllowed });
    // One listener per session: route device-origin 401s and main-frame 403s to their window.
    devices.webRequest.onCompleted({ urls: ["https://*/*"] }, ({ statusCode, webContentsId, resourceType, url: href }) => {
      if (statusCode !== 401 && !(statusCode === 403 && resourceType === "mainFrame")) return;
      const [origin, target] = [...deviceWindows].find(([, open]) => !open.isDestroyed() && open.webContents.id === webContentsId) ?? [];
      if (!target || !sameDesktopViewerOrigin(href, origin)) return;
      if (statusCode === 403) return deviceLoads.get(target)?.refused(href);
      const page = deviceLinkPages.get(target);
      const shown = target.webContents.getURL();
      // Not a data: check: a retry from the unreachable page answers 401 before it commits.
      if (shown.startsWith(page)) return;
      const pair = devicePairing.get(target);
      if (pair) void pair();
      // The refused link's own page asks the PC too, so its address counts like the link's.
      else void target.loadURL([href, shown].some((at) => at.startsWith(`${origin}/remote?`)) ? `${page}#refused` : page);
    });
    win.on("page-title-updated", (event) => {
      event.preventDefault();
      win.setTitle(title);
    });
    win.webContents.setWindowOpenHandler(({ url: target }) => {
      if (linkedFile(target)) return { action: "deny" };
      const open = safeExternalUrl(target);
      if (open) void shell.openExternal(open);
      return { action: "deny" };
    });
    win.webContents.on("context-menu", (_event, params) => {
      if (params.mediaType !== "image" && !params.linkURL) return;
      const menuItems = contextMenuTemplate(params, nativeText, {
        copyLink: (href) => clipboard.writeText(href),
        copyImage: () => win.webContents.copyImageAt(params.x, params.y),
        saveImage: () => saveImageCopy(params.srcURL, {
          dialog,
          downloads: app.getPath("downloads"),
          window: win,
          // The remote PC's login cookie belongs to this session, not node fetch.
          fetchImpl: (href) => devices.fetch(href),
        }).catch((error) => void dialog.showMessageBox(win, {
          type: "warning",
          title: nativeText("native.saveCopyFailed"),
          message: nativeText("native.saveCopyFailedBody"),
          detail: error?.message ?? String(error),
        })),
      });
      Menu.buildFromTemplate(menuItems).popup({ window: win, frame: params.frame });
    });
    win.webContents.on("before-input-event", (event, input) => {
      routeWindowZoomKeys(event, input, win.webContents);
    });
    keepFrames(win.webContents, () => url.origin);
    win.webContents.on("will-navigate", (event, target) => {
      if (linkedFile(target)) {
        event.preventDefault();
        return;
      }
      // Google won't sign in inside an app window: the pair page's Google button signs in through the browser.
      if (relayPc && sameDesktopViewerOrigin(target, url.origin) && new URL(target).pathname === "/api/phone/google/start") {
        event.preventDefault();
        return void devicePairing.get(win)?.();
      }
      if (sameDesktopViewerOrigin(target, url.origin)) return;
      event.preventDefault();
      // The PC menu jumps in place; from here this PC is the main window and another PC gets its own.
      const pc = devicePickTarget(target, tailnet, cachedSelfHost, base, ownRelayLabel(process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit")));
      if (pc === "self") return activateMainWindow();
      if (pc) return void openDeviceWindow(pc, "", "", url.origin);
      const open = safeExternalUrl(target);
      if (open) void shell.openExternal(open);
    });
    win.webContents.on("will-redirect", (event, target) => {
      if (!sameDesktopViewerOrigin(target, url.origin)) return void event.preventDefault();
      if (relayPc && new URL(target).pathname === "/pair") {
        event.preventDefault();
        void devicePairing.get(win)?.();
      }
    });
    const load = watchDeviceLoad(win.webContents, {
      host: url.hostname,
      url: url.toString(),
      get failurePage() { return failurePage(); },
      log: slog,
    });
    deviceLoads.set(win, { ...load, rename });
    if (pairNow) {
      void startDeviceWindow(win, connectingPage()).then(() => {
        if (!win.isDestroyed()) void devicePairing.get(win)?.();
      });
    } else void startDeviceWindow(win, connectingPage(), url.toString()).catch(() => {});
    return win;
  }, (existing) => {
    const load = deviceLoads.get(existing);
    load?.rename(picked);
    load?.reloadIfStuck();
  });
  return true;
}

ipcMain.on("screen:preview-intent", (event) => {
  event.returnValue = displayMediaGuard.begin(event.senderFrame);
});

const imageZoomGuards = new WeakSet();

function routeWindowZoomKeys(event, input, contents) {
  const routed = routeZoomShortcut(contents, input);
  if (!routed) return;
  event.preventDefault();
  if (routed.target === "image") contents.send("image-zoom:shortcut", routed.action);
}

function claimImageZoom(contents, owned) {
  if (!contents || contents.isDestroyed()) return;
  let level = 0;
  if (owned) {
    try {
      level = contents.getZoomLevel();
    } catch {
      level = 0;
    }
  }
  setImageZoomOwned(contents.id, owned, level);
  if (!owned || imageZoomGuards.has(contents)) return;
  imageZoomGuards.add(contents);
  contents.on("zoom-changed", () => {
    if (!contents.isDestroyed()) restoreWindowZoom(contents);
  });
  contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) setImageZoomOwned(contents.id, false);
  });
  contents.on("render-process-gone", () => setImageZoomOwned(contents.id, false));
  contents.once("destroyed", () => setImageZoomOwned(contents.id, false));
}

ipcMain.on("image-zoom:own", (event, owned) => {
  claimImageZoom(event.sender, owned === true);
});

ipcMain.on("desktop:unread-count", (event, value) => {
  const sender = BrowserWindow.fromWebContents(event.sender);
  if (!sender || sender !== mainWindow || sender.isDestroyed()) return;
  unreadCount = normalizeUnreadCount(value);
  applyUnreadBadge(sender);
});

ipcMain.on("desktop:notify", (event, payload) => {
  const sender = BrowserWindow.fromWebContents(event.sender);
  if (!sender || sender !== mainWindow || sender.isDestroyed()) return;
  handleDesktopNotify({
    win: sender,
    payload,
    Notification,
    nativeSupported: Notification.isSupported(),
    icon: toastIconFor({
      platform: process.platform,
      icon: payload?.icon,
      pageUrl: sender.webContents.getURL(),
      appIcon: WINDOW_ICON,
      nativeImage,
    }),
    activate: (win) => activateExistingWindow([win]),
    sendClick: (target) => {
      if (!sender.isDestroyed()) sender.webContents.send("desktop:notification-click", target);
    },
    idleState: powerMonitor.getSystemIdleState(SYSTEM_IDLE_THRESHOLD_SECONDS),
  });
});

let botBusy = false;
ipcMain.on("desktop:taskbar-busy", (event, value) => {
  const sender = BrowserWindow.fromWebContents(event.sender);
  if (!sender || sender !== mainWindow || sender.isDestroyed()) return;
  botBusy = value === true;
  if (process.platform !== "win32") return;
  const { progress, mode } = taskbarBusyIndicator(botBusy);
  sender.setProgressBar(progress, { mode });
});

const closeGuard = createCloseGuard({
  platform: process.platform,
  keepUpdate: keepDownloadedUpdate,
  updateUnderway,
  workerCount: () => terminalHost.liveWorkerCount({ closing: true }),
  closingScript: () => terminalHost.closingScript(),
  botBusy: () => botBusy,
  reveal() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    revealWindow(mainWindow);
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (process.platform === "darwin") mainWindow.show();
    mainWindow.focus();
  },
  putAway() {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    if (!win.isFullScreen()) return win.hide();
    // Hiding a full-screen window leaves its empty black space behind.
    win.once("leave-full-screen", () => win.hide());
    win.setFullScreen(false);
  },
  async confirm({ key, vars }) {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const { response } = await dialog.showMessageBox(parent, {
      type: "none",
      title: "Wink",
      message: nativeText("close.title"),
      detail: nativeText(key, vars),
      buttons: [nativeText("close.confirm"), nativeText("close.cancel")],
      defaultId: 1,
      cancelId: 1,
    });
    return response === 0;
  },
});

let statsSource = "user";
function reportDesktopExit(what, reason) {
  // Same ordered port as shutdown. A last HTTP request could lose the race with child disposal.
  try { serverProc?.postMessage({ type: "wink:stats-exit", what, reason, source: statsSource }); } catch {}
}

function createWindow() {
  statsSource = startupWindowCreated ? "user" : statsLaunchSource(process.argv, app);
  const persistedSkin = startSkin();
  nativeTheme.themeSource = skinThemeSource(persistedSkin);
  const chrome = skinChrome(persistedSkin);
  const primary = screen.getPrimaryDisplay();
  const displays = [primary, ...screen.getAllDisplays().filter((display) => display.id !== primary.id)];
  const restored = resolveWindowState(readWindowState(), displays.map((display) => display.workArea));
  const win = new BrowserWindow({
    ...restored.bounds,
    minWidth: 600,
    minHeight: 480,
    // Recolor from the stored skin (omb-skin / last desktop:skin); reveal below shows it.
    // Waiting for the renderer IPC races a 5s fallback and hides a ready
    // Ledger window until the page loads.
    show: false,
    ...brandWindowOptions(BRAND, APP_ICON),
    backgroundColor: chrome.color,
    autoHideMenuBar: process.platform !== "darwin",
    ...windowChromeOptions(process.platform, chrome),
    webPreferences: {
      contextIsolation: true,
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: [`--wink-stats-source=${statsSource}`],
    },
    ...verifyProbe?.windowOptions(),
  });
  mainWindow = win;
  retargetUpdater(win);
  if (process.platform === "win32" && !verifyProbe) {
    installPointAsk(win, ipcMain, screen, event => trustedTerminalSender(event, win.webContents, rendererOrigin()), createPointCard);
  }
  holdBrandTitle(win, BRAND);
  brandTaskbar(win, BRAND, { appId: windowsAppUserModelId({ packaged: app.isPackaged }), packaged: app.isPackaged });
  win.webContents.session.webRequest.onBeforeSendHeaders({ urls: ["*://*/*"] }, (details, callback) => {
    callback({ requestHeaders: appAuthorization.headers(details, mainWindow?.webContents) });
  });
  win.webContents.on("did-navigate", () => terminalHost.unwatch());
  keepFrames(win.webContents, rendererOrigin);
  win.webContents.on("will-navigate", (event, url) => {
    const origin = app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : new URL(DEV_URL).origin;
    if (new URL(url).origin !== origin) event.preventDefault();
  });
  if (isKnownSkin(persistedSkin)) {
    win.setBackgroundColor(chrome.color);
  }
  if (process.platform === "win32" && app.isPackaged) {
    // Maximizing a page that is already drawn uncovers undrawn parts, so it is drawn at that size while hidden.
    if (restored.maximized) win.setBounds(screen.getDisplayMatching(win.getBounds()).workArea);
    showWhenDrawn(win, () => {
      // The saved numbers, because the ones the window reports are rounded up on a scaled display.
      if (restored.maximized) win.setBounds(restored.bounds);
      if (!win.isMinimized()) {
        if (restored.maximized) win.maximize();
        else win.show();
      }
      installWindowStatePersistence(win);
    });
    applyUnreadBadge(win);
  } else {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
    installWindowStatePersistence(win);
    applyUnreadBadge(win);
    if (restored.maximized) win.maximize();
  }
  win.once("closed", () => {
    firstPageLoaded();
    if (mainWindow === win) {
      if (!quitting) reportDesktopExit("window-close", "clean");
      mainWindow = null;
    }
  });
  win.on("close", (event) => {
    void closeGuard.handleClose(event, () => {
      if (!win.isDestroyed()) win.close();
    });
  });
  win.on("query-session-end", () => closeGuard.leaveBriefly());
  win.on("query-session-end", () => errorReports.leaveBriefly());
  win.on("session-end", () => closeGuard.leave());
  win.on("session-end", () => errorReports.stop());

  win.webContents.setWindowOpenHandler(({ url }) => {
    const open = safeExternalUrl(url);
    if (open) void shell.openExternal(open);
    return { action: "deny" };
  });
  win.webContents.on("did-finish-load", () => {
    const url = win.webContents.getURL();
    if (!isConnectingPageUrl(url) && !isFailedBootPageUrl(url)) firstPageLoaded();
    deliverPackageInstall(win);
    deliverNotificationTarget(win);
  });
  win.webContents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    // Unblock workerHost waiters when the main page fails to load; ignore aborted navigations (-3) and failed boot pages.
    if (code !== -3 && isMainFrame !== false && packagedBootPhase !== BOOT_FAILED && (!app.isPackaged || serverReady)) firstPageLoaded();
  });
  win.webContents.on("render-process-gone", () => {
    if (packagedBootPhase !== BOOT_FAILED && (!app.isPackaged || serverReady)) firstPageLoaded();
  });

  win.webContents.on("before-input-event", (event, input) => {
    routeWindowZoomKeys(event, input, win.webContents);
  });

  // Native context menu for text inputs: without this, right-click does
  // nothing in the Electron window (no Cut/Copy/Paste/Select All).
  win.webContents.on("context-menu", (_event, params) => {
    const menuItems = contextMenuTemplate(params, nativeText, {
      replaceMisspelling: (suggestion) => win.webContents.replaceMisspelling(suggestion),
      copyLink: (url) => clipboard.writeText(url),
      copyImage: () => win.webContents.copyImageAt(params.x, params.y),
      saveImage: () => saveImageCopy(params.srcURL, {
        dialog,
        downloads: app.getPath("downloads"),
        window: win,
        fetchImpl: imageFetchFor(params.srcURL, { origin: `http://127.0.0.1:${SERVER_PORT}`, token: serverToken }),
      }).catch((error) => showSaveCopyError(win, error)),
    });
    if (!menuItems) return;
    Menu.buildFromTemplate(menuItems).popup({ window: win, frame: params.frame });
  });

  // Packaged CI smoke hook. It validates the real renderer/preload bridge and
  // same-origin embedded server, then follows the normal window-close path.
  // No debugging port or sandbox override is needed.
  if (process.env.OMB_SMOKE_TEST === "1") {
    const onSmokeLoad = async () => {
      const url = win.webContents.getURL();
      if (app.isPackaged && !shouldStartPackagedSmoke(url, SERVER_PORT)) return;
      win.webContents.removeListener("did-finish-load", onSmokeLoad);
      if (app.isPackaged && !isPackagedAppUrl(url, SERVER_PORT)) {
        slog("renderer-failed: packaged boot did not reach the harness");
        try {
          win.close();
        } catch {}
        return;
      }
      await runPackagedSmoke(win);
    };
    win.webContents.on("did-finish-load", onSmokeLoad);
  }

  if (app.isPackaged) {
    serveNativeFonts(win.webContents.session.protocol, FONTS_DIR);
    watchFirstPage(win.webContents, {
      limitMs: SERVER_BOOT_TIMEOUT_MS,
      setTimeout,
      clearTimeout,
      showFailure: () => {
        slog("the first page did not open");
        win.loadURL(buildErrorPage({ retry: `http://127.0.0.1:${SERVER_PORT}` })).catch(() => {});
      },
    });
    win.loadURL(packagedWindowHref(chrome.color, persistedSkin));
  } else {
    win.loadURL(DEV_URL);
  }
  return win;
}

function connectingPageHref(backgroundColor, key = "packaged.connecting", skin) {
  const look = nativeLook(skin);
  return buildConnectingPage({
    locale: uiLocale(),
    fontStack: look.font,
    style: look.style,
    backgroundColor: backgroundColor ?? look.color,
    color: look.symbolColor,
    message: nativeText(key),
    mark: key === "packaged.connecting",
    captionInset: process.platform === "win32" ? WINDOWS_CAPTION_HEIGHT : 0,
  });
}

function packagedWindowHref(backgroundColor, skin) {
  if (packagedBootPhase === BOOT_READY) return `http://127.0.0.1:${SERVER_PORT}`;
  if (packagedBootPhase === BOOT_FAILED) return buildErrorPage({ allPortsOccupied: serverStartConflictOnly, keptStopping: serverKeptStopping });
  return connectingPageHref(backgroundColor, undefined, skin);
}

function livePackagedWindow(win) {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  if (win && !win.isDestroyed()) return win;
  return null;
}

function revealPackagedApp(win = mainWindow) {
  // Closing the connecting window during harness boot replaces `win` with a
  // new BrowserWindow. Always prefer the live main window so reveal cannot
  // no-op against a destroyed boot handle and leave "Connecting…" forever.
  packagedBootPhase = serverReady ? BOOT_READY : BOOT_FAILED;
  let target = livePackagedWindow(win);
  if (!target) target = createWindow();
  if (!target || target.isDestroyed()) return;
  if (shouldReloadPackagedWindow(target.webContents.getURL(), SERVER_PORT, packagedBootPhase)) {
    if (target.isDestroyed()) return;
    target.loadURL(packagedWindowHref());
  }
}

async function runPackagedSmoke(win) {
    try {
        const result = await win.webContents.executeJavaScript(`
          (async () => {
            if (!window.ogb?.getCapabilities) throw new Error("desktop preload bridge is unavailable");
            let crashPromise = null;
            if (${JSON.stringify(process.env.OMB_SMOKE_CUA === "1")}) {
              crashPromise = new Promise((resolve, reject) => {
                const timeout = setTimeout(() => {
                  unsubscribe?.();
                  reject(new Error("timed out waiting for CUA crash invalidation"));
                }, 10000);
                const unsubscribe = window.ogb.onCapabilitiesChanged((next) => {
                  if (next.localComputer.reasonCode !== "daemon-exited") return;
                  clearTimeout(timeout);
                  unsubscribe();
                  resolve(next.localComputer.reasonCode);
                });
              });
            }
            const [initialCapabilities, healthResponse] = await Promise.all([
              window.ogb.getCapabilities(),
              fetch("/api/health"),
            ]);
            if (!healthResponse.ok) {
              throw new Error(\`health request failed: \${healthResponse.status} \${healthResponse.statusText}\`);
            }
            const health = await healthResponse.json();
            let capabilities = initialCapabilities;
            let cuaCrashReason = null;
            let cuaRetryStatus = null;
            if (crashPromise) {
              if (!initialCapabilities.localComputer.available) {
                throw new Error("CUA was not ready before the simulated crash");
              }
              cuaCrashReason = await crashPromise;
              cuaRetryStatus = await window.ogb.localControl.retry();
              capabilities = await window.ogb.getCapabilities();
            }
            return {
              initialCapabilities,
              capabilities,
              cuaCrashReason,
              cuaRetryStatus,
              health,
              location: window.location.href,
              title: document.title,
            };
          })()
        `);
        const expectedLocation = `http://127.0.0.1:${SERVER_PORT}/`;
        if (result.location !== expectedLocation) {
          throw new Error(
            `unexpected packaged renderer URL: ${result.location} (expected ${expectedLocation})`,
          );
        }
        if (process.env.OMB_SMOKE_BUNDLED_CUA === "1") {
          const connection = await cuaReady;
          const expectedDriver = path.join(
            process.resourcesPath,
            "cua-linux-x64",
            "cua-driver",
          );
          let exactBundledPath = false;
          try {
            exactBundledPath =
              Boolean(connection?.driver?.path) &&
              fs.realpathSync(connection.driver.path) === fs.realpathSync(expectedDriver);
          } catch {}
          result.cuaRuntime = {
            driverSource: connection?.driver?.source,
            exactBundledPath,
            appImagePrivateStage:
              Boolean(process.env.APPIMAGE) &&
              connection?.driver?.path !== expectedDriver &&
              path.basename(path.dirname(connection?.driver?.path ?? "")).startsWith(
                APPIMAGE_CUA_STAGE_PREFIX,
              ),
            driverPath: connection?.driver?.path,
            driverVersion: connection?.driver?.version,
            daemonPid: connection?.daemon?.pid,
            socketPath: connection?.daemon?.socketPath,
            pidFile: connection?.daemon?.socketPath
              ? path.join(path.dirname(connection.daemon.socketPath), "driver.pid")
              : undefined,
            mcpEnv: connection?.mcp?.env,
          };
        }
        result.hardwareAccelerationEnabled = app.isHardwareAccelerationEnabled();
        result.displayMediaRequests = displayMediaRequestCount;
        console.log(`[smoke] renderer-ready ${JSON.stringify(result)}`);
    } catch (error) {
      console.error(`[smoke] renderer-failed ${error?.stack ?? error}`);
    } finally {
      if (process.env.OMB_SMOKE_KEEP_OPEN !== "1") win.close();
    }
}

// Onboarding permission checks. Status reads are free; the mic request
// pops the real TCC prompt attributed to the app.
//
// Screen Recording deliberately has NO request path here. On macOS 15+
// every pre-grant mechanism is broken: getMediaAccessStatus("screen")
// wraps CGPreflightScreenCaptureAccess, which caches per-process (stays
// "denied" for the whole session after the user grants); a helper child
// binary gets TCC-attributed to ITSELF on macOS 26, not the app, and
// plain executables no longer appear in the Settings pane at all; and
// Sequoia+ re-prompts periodically regardless, so a pre-grant expires.
// The one reliable path is the first real in-process capture
// (getDisplayMedia via the handler below). macOS
// prompts then, attributed correctly, at the moment of actual use. The
// perm:open-settings deep link stays as the repair path for denials.
// Copy the engine command, then open a blank terminal. Renderer-controlled
// text must never become a process argument: the user reviews and pastes it.
// Returns false when the renderer should show the clipboard fallback.
ipcMain.handle("engine:open-terminal", async (_event, command) => {
  if (typeof command !== "string" || !command.trim()) return false;
  clipboard.writeText(command);
  return openBlankTerminal();
});

registerEngineInstall(ipcMain, {
  trusted: (event) => trustedTerminalSender(event, mainWindow?.webContents, rendererOrigin()),
  notify: () => liveMainWindow(mainWindow)?.webContents.send("engine:install-done"),
  locale: uiLocale,
  copy: (command) => clipboard.writeText(command),
  server: () => {
    if (app.isPackaged && !serverToken) throw new Error("Server is not ready");
    return { port: app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT), token: serverToken };
  },
});

ipcMain.handle("engine:sign-in", async (event, instanceId) => {
  if (!trustedTerminalSender(event, mainWindow?.webContents, rendererOrigin())) throw new Error("Untrusted sign-in caller");
  return openEngineSignIn(instanceId, {
    copy: (command) => clipboard.writeText(command),
    async resolve(id) {
      if (app.isPackaged && !serverToken) throw new Error("Server is not ready");
      const port = app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT);
      const response = await fetch(`http://127.0.0.1:${port}/api/instances/${encodeURIComponent(id)}/sign-in`, {
        headers: serverToken ? { Authorization: `Bearer ${serverToken}` } : {},
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error("Could not resolve engine sign-in");
      return response.json();
    },
  });
});

// OAuth/connect links are returned asynchronously, after Chromium's direct
// click gesture has ended. Opening them through window.open can therefore be
// rejected as a popup before setWindowOpenHandler ever sees the URL. Keep the
// renderer sandboxed and let the main process open only ordinary web links.
// A bot's working folder: the native picker, so the path is real and the
// user never types one. Returns null when they cancel.
ipcMain.handle("desktop:pick-folder", async (event, current) => {
  const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
  const result = await dialog.showOpenDialog(win, {
    title: nativeText("packaged.chooseFolder"),
    properties: ["openDirectory", "createDirectory"],
    ...(typeof current === "string" && current ? { defaultPath: current } : {}),
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});

// One-click bug-report bundle. Secrets are never read; the report is
// redacted again on the way out (diagnostics.mjs). null means the user
// cancelled the save dialog.
ipcMain.handle("desktop:export-diagnostics", async (event) => {
  const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
  const report = await gatherDiagnostics();
  const result = await dialog.showSaveDialog(owner, {
    title: nativeText("packaged.exportDiagnostics"),
    defaultPath: diagnosticsFileName(),
    filters: [{ name: "Text", extensions: ["txt"] }],
  });
  if (result.canceled || !result.filePath) return null;
  if (process.platform !== "win32") {
    try {
      fs.closeSync(fs.openSync(result.filePath, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  writeReportFile(result.filePath, report);
  return result.filePath;
});

// Bots hand users files as markdown links (file:// URLs or paths). As plain
// anchors those opened the app origin in a browser instead of the file. Open
// safe document and media types in their default app; anything that could
// run is only revealed in its folder. The path is renderer-controlled, so
// open-file.mjs resolves and checks it first.
ipcMain.handle("desktop:open-file", async (_event, rawPath, rawBase, copy) => {
  await openLocalFile(rawPath, { base: rawBase, shell, copy });
});

// A chat link whose file is on another of the user's PCs, read with that PC's sign-in, or from `deviceId` through this PC's server.
ipcMain.handle("desktop:open-peer-file", async (event, host, threadId, filePath, deviceId) => {
  if (!trustedTerminalSender(event, mainWindow?.webContents, rendererOrigin())) throw new Error("Untrusted file caller");
  if (deviceId) {
    const own = { fetch: (url) => fetch(url, { headers: serverToken ? { Authorization: `Bearer ${serverToken}` } : {} }) };
    const origin = `http://127.0.0.1:${app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT)}`;
    return openElsewhereFile(threadId, filePath, deviceId, { origin, openFile: (href, name) => openDeviceLinkedFile(own, href, name) });
  }
  const devices = session.fromPartition(DEVICE_WINDOW_PARTITION);
  setDevicePermissions(devices, { origin: deviceOrigin, micAllowed });
  await openPeerLinkedFile(host, threadId, filePath, { tailnet: await localTailnet(), session: devices, createWindow: (options) => new BrowserWindow(verifyProbe ? verifyProbe.windowOptions(options) : options), openFile: (href, name) => openDeviceLinkedFile(devices, href, name), log: slog });
});

// Right-click on a file link. open-file.mjs resolves the path before any menu exists.
ipcMain.handle("desktop:file-menu", async (event, rawPath, rawBase) => {
  const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
  const template = await fileMenuFor(rawPath, {
    base: rawBase,
    text: nativeText,
    shell,
    clipboard,
    dialog,
    downloads: app.getPath("downloads"),
    window,
    onSaveError: (error) => showSaveCopyError(window, error),
  });
  Menu.buildFromTemplate(template).popup({ window });
});

ipcMain.handle("desktop:show-file", async (_event, rawPath, rawBase) => {
  await showLocalFile(rawPath, { base: rawBase, shell });
});

ipcMain.handle("desktop:local-media-file", (event, file) => {
  if (!trustedTerminalSender(event, mainWindow?.webContents, rendererOrigin())) throw new Error("Untrusted file caller");
  return localMediaFile(file, { dataDir: process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit") });
});

ipcMain.handle("desktop:file-gone", (event, file) => {
  if (!trustedTerminalSender(event, mainWindow?.webContents, rendererOrigin())) throw new Error("Untrusted file caller");
  return fileGone(file);
});

registerMediaImageIpc(ipcMain, {
  trusted: (event) => trustedTerminalSender(event, mainWindow?.webContents, rendererOrigin()),
  optionsFor: (event) => ({
    origin: `http://127.0.0.1:${app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT)}`,
    token: serverToken,
    dialog,
    downloads: app.getPath("downloads"),
    window: BrowserWindow.fromWebContents(event.sender) ?? undefined,
  }),
});

ipcMain.handle("desktop:save-file", async (event, rawPath, copy) => {
  const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
  await saveLocalFile(rawPath, { dialog, downloads: app.getPath("downloads"), window, copy })
    .catch((error) => showSaveCopyError(window, error));
});

// A screenshot paste can reach the page as 0 bytes; the composer reads it again here.
ipcMain.handle("desktop:clipboard-image", (event) => {
  if (!trustedTerminalSender(event, mainWindow?.webContents, rendererOrigin())) throw new Error("Untrusted clipboard caller");
  return readClipboardImage(clipboard);
});

ipcMain.on("desktop:os-locale", (event) => {
  event.returnValue = app.getLocale();
});
ipcMain.on("desktop:locale-preference-get", (event) => {
  event.returnValue = readLocalePreference(app.getPath("userData"));
});
ipcMain.handle("desktop:locale-preference", (_event, preference) => {
  writeLocalePreference(app.getPath("userData"), preference);
  return true;
});
ipcMain.handle("desktop:app-version", () => app.getVersion());
let startFreshRequested = false;
ipcMain.handle("desktop:start-fresh", (event) => {
  if (!app.isPackaged || !trustedTerminalSender(event, mainWindow?.webContents, rendererOrigin())) {
    throw new Error("Start fresh requires the installed main window");
  }
  if (startFreshRequested) return;
  requestStartFresh({ dataDir: process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit") });
  startFreshRequested = true;
  app.relaunch();
  app.quit();
});

// Renderer skin -> nativeTheme + window ground + Windows titleBarOverlay.
ipcMain.handle("desktop:skin", (event, skin, font, danger) => {
  if (!isKnownSkin(skin)) return false;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win !== mainWindow || win.isDestroyed()) return false;
  writePersistedSkin(app.getPath("userData"), skin, font);
  nativeDanger = { skin, color: danger };
  nativeTheme.themeSource = skinThemeSource(skin);
  const chrome = skinChrome(skin);
  win.setBackgroundColor(chrome.color);
  if (process.platform === "win32") applyWindowsTitleBarOverlay(win, chrome);
  else if (process.platform !== "darwin" && !win.isVisible()) win.show();
  return true;
});

ipcMain.handle("desktop:model-picker-background", (event, view) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return win === mainWindow && setModelPickerBackground(win, view);
});

ipcMain.handle("desktop:open-external", async (_event, rawUrl) => {
  const url = safeExternalUrl(rawUrl);
  if (!url) throw new Error("Only web links can be opened");
  await shell.openExternal(url);
  return true;
});

// Another PC's Orbit opens beside this one; picking it again focuses that window.
ipcMain.handle("device-window:open", (_event, host, name, relayHost) => openDeviceWindow(host, name, relayHost));

// macOS never re-prompts a denied permission — the only path is System
// Settings; deep-link straight to the right privacy pane.
ipcMain.handle("perm:open-settings", (_event, pane) => {
  if (process.platform === "win32" && (pane === "mic" || pane === "sound")) return shell.openExternal(pane === "mic" ? "ms-settings:privacy-microphone" : "ms-settings:sound");
  if (!nativeActions.applePrivacySettings) return false;
  const panes = {
    mic: "Privacy_Microphone",
    screen: "Privacy_ScreenCapture",
    speech: "Privacy_SpeechRecognition",
    accessibility: "Privacy_Accessibility",
  };
  // own-property lookup only — a renderer-supplied "__proto__"/"constructor"
  // would otherwise resolve up the prototype chain to a truthy object
  const anchor = Object.hasOwn(panes, pane) ? panes[pane] : "Privacy";
  return shell.openExternal(pane === "sound" ? "x-apple.systempreferences:com.apple.preference.sound?input" : `x-apple.systempreferences:com.apple.preference.security?${anchor}`);
});

ipcMain.handle("speech:start", (event, options) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (!nativeActions.appleSpeech) {
    win.webContents.send("speech:end", { code: 2, reason: "unsupported-platform" });
    return;
  }
  startSpeech(win, options);
});
ipcMain.handle("speech:stop", () => {
  if (nativeActions.appleSpeech) stopSpeech();
});
ipcMain.handle("speech:finish", () => {
  if (nativeActions.appleSpeech) finishSpeech();
});

// ── companion sidecar ──────────────────────────────────────────────────
// The renderer gets these five and nothing else: it can turn the companion
// on and off, look at it, open or cancel a pairing window, and remove a
// device. It cannot reach the sidecar's control port itself.
ipcMain.handle("companion:state", () => desktopCompanionState());
ipcMain.handle("companion:start", () => startDesktopCompanion());
ipcMain.handle("companion:stop", () => stopDesktopCompanion());
ipcMain.handle("companion:keep-awake", async (_event, enabled) => {
  rememberCompanionKeepAwake(Boolean(enabled));
  return desktopCompanionState();
});
ipcMain.handle("companion:pairing", (_event, open, expectedToken) =>
  companionPairing(Boolean(open), expectedToken).then(decorateDesktopCompanionState),
);
ipcMain.handle("companion:cloud-desktop", (_event, deviceId, allowed) =>
  companionCloudDesktopAccess(deviceId, Boolean(allowed)).then(() => desktopCompanionState()),
);
ipcMain.handle("companion:revoke", (_event, deviceId) =>
  companionRevoke(deviceId).then(() => desktopCompanionState()),
);

// Auth and connector credentials never cross this boundary. Every handler
// returns the same deliberately tiny, secret-free public account state.
ipcMain.handle("companion-account:state", () => ensureCompanionAccountService().state());
ipcMain.handle("companion-account:request-code", (_event, email) =>
  ensureCompanionAccountService().requestCode(email),
);
ipcMain.handle("companion-account:verify-code", (_event, email, code) =>
  ensureCompanionAccountService().verifyCode(email, code),
);
ipcMain.handle("companion-account:retry", () => ensureCompanionAccountService().retry());
ipcMain.handle("companion-account:sign-out", () => ensureCompanionAccountService().signOut());

ipcMain.handle("desktop:brand", () => brandForRenderer(BRAND));

ipcMain.handle("desktop:capabilities", async () =>
  withToastCapability(
    desktopCapabilities({
      platform: process.platform,
      env: process.env,
      packaged: app.isPackaged,
      localConnection: await cuaReady,
    }),
    Notification.isSupported(),
  ),
);

ipcMain.handle("assemblyai:status", () => ({
  configured: Boolean(assemblyAICredential(secureCredentials)),
}));

ipcMain.handle("assemblyai:set-key", async (_event, value) => {
  if (typeof value !== "string") throw new Error("Unsupported credential");
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error("The operating-system credential store is unavailable");
  }
  const secret = value.trim();
  await updateSecureCredentialDocument((credentials) => {
    if (secret) credentials.assemblyAiApiKey = secret;
    else delete credentials.assemblyAiApiKey;
    return credentials;
  });
  return { configured: Boolean(secret) };
});

ipcMain.handle("assemblyai:streaming-token", () =>
  mintAssemblyAIStreamingToken(assemblyAICredential(secureCredentials)),
);

// The refresh token lives in credentials.bin and the server's memory only.
// Sign out never revokes: one grant covers every PC on the account.
const pushGoogleSession = createGoogleSessionPush({
  isPackaged: app.isPackaged,
  getServerProcess: () => serverProc,
  getToken: () => serverToken,
  getPort: () => Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT),
  log: slog,
});

const googleAccount = createGoogleAccountController({
  client: GOOGLE_CLIENT,
  openExternal: (url) => shell.openExternal(url),
  activateWindow: activateMainWindow,
  getLocale: uiLocale,
  saveSession: async (session, idToken) => {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error("The operating-system credential store is unavailable");
    await updateSecureCredentialDocument((credentials) => ({ ...credentials, googleAccount: session }));
    await pushGoogleSession(session, idToken);
  },
  clearSession: async () => {
    await updateSecureCredentialDocument((credentials) => {
      delete credentials.googleAccount;
      return credentials;
    });
    await pushGoogleSession(null);
  },
  // The server saves it before it answers the turn-on, so it is current by finish.
  relayBase: () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit"), "config.json"), "utf8")).phoneRelay?.base ?? null;
    } catch {
      return null;
    }
  },
  log: slog,
});
ipcMain.handle("google-account:sign-in", (_event, options) => googleAccount.signIn({ hold: options?.hold }));
ipcMain.handle("google-account:finish", (_event, base) => googleAccount.finish(base));
ipcMain.handle("google-account:cancel", () => googleAccount.cancel());
ipcMain.handle("google-account:sign-out", () => googleAccount.signOut());

ipcMain.handle("credential:set", (_event, name, value) => writeCredential(name, value));

async function broadcastDesktopCapabilities() {
  const capabilities = withToastCapability(
    desktopCapabilities({
      platform: process.platform,
      env: process.env,
      packaged: app.isPackaged,
      localConnection: await cuaReady,
    }),
    Notification.isSupported(),
  );
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send("desktop:capabilities-changed", capabilities);
  }
}

setCuaStateListener((connection) => {
  cuaReady = Promise.resolve(connection);
  void broadcastDesktopCapabilities().catch((error) => {
    console.error("[desktop] capability broadcast failed:", error);
  });
});

app.whenReady().then(async () => {
  if (process.platform === "darwin") {
    const menu = Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }]);
    const windowMenu = menu.items[2].submenu;
    windowMenu.append(new MenuItem({ type: "separator" }));
    windowMenu.append(new MenuItem({ role: "close" }));
    windowMenu.append(new MenuItem({ role: "togglefullscreen" }));
    // Hidden Mac menu items keep their keyboard shortcuts.
    for (const role of ["reload", "forceReload", "toggleDevTools", "resetZoom", "zoomIn", "zoomOut"]) {
      windowMenu.append(new MenuItem({ role, visible: false }));
    }
    Menu.setApplicationMenu(menu);
  }
  keepAwake.setOnBattery(powerMonitor.isOnBatteryPower());
  powerMonitor.on("on-ac", () => keepAwake.setOnBattery(false));
  powerMonitor.on("on-battery", () => keepAwake.setOnBattery(true));
  if (process.platform === "darwin") powerMonitor.on("shutdown", () => closeGuard.leaveBriefly());
  let resetFailed = false;
  if (app.isPackaged) {
    try {
      const reset = await applyStartFresh({
        dataDir: process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".orbit"),
        userData: app.getPath("userData"),
        clearUiState: () => session.defaultSession.clearStorageData(),
      });
      resetFailed = reset.status === "failed";
    } catch (error) {
      // Keep booting: quitting here would lock the user out on every start.
      console.error("[desktop] reset recovery failed:", error);
      dialog.showErrorBox("Wink", nativeText("settings.startFresh.recoveryError"));
    }
  }
  if (app.isPackaged && !verifyProbe) app.setAsDefaultProtocolClient(PACKAGE_INSTALL_SCHEME);
  if (process.platform === "darwin") app.dock.setIcon(APP_ICON);
  if (!verifyProbe) registerCuaIpc();
  if (!verifyProbe) registerUpdaterIpc();
  if (!verifyProbe) errorReports.start();
  setMainPermissions(session.defaultSession, {
    contents: () => mainWindow?.webContents,
    origin: rendererOrigin,
    micAllowed,
  });
  // Display capture remains user-initiated. The renderer first sends a
  // short-lived one-shot intent, then calls getDisplayMedia in the same click.
  // The handler binds that request to the same frame/origin, rejects audio,
  // and requires Electron's active user-gesture signal.
  if (process.platform === "darwin" || process.platform === "linux") {
    session.defaultSession.setDisplayMediaRequestHandler(
      (request, callback) => {
        displayMediaRequestCount += 1;
        if (!displayMediaGuard.consume(request, rendererOrigin())) {
          respondToDisplayMediaRequest(callback, {});
          return;
        }

        const capabilities = desktopCapabilities({
          platform: process.platform,
          env: process.env,
          packaged: app.isPackaged,
        });
        const captureHost =
          process.platform === "darwin" ? "darwin" : capabilities.host.session;
        if (!capabilities.screenPreview.available) {
          respondToDisplayMediaRequest(callback, {});
          return;
        }

        desktopCapturer
          .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
          .then((sources) => {
            const source = selectCaptureSource({
              sources,
              host: captureHost,
              primaryDisplayId:
                process.platform === "linux" && captureHost === "x11"
                  ? screen.getPrimaryDisplay().id
                  : null,
            });
            if (!source) {
              console.warn(
                `[screen-preview] rejected ${captureHost} source set (${sources.length} candidates)`,
              );
            }
            respondToDisplayMediaRequest(callback, source ? { video: source } : {});
          })
          .catch((error) => {
            console.warn("[screen-preview] source discovery failed:", error);
            respondToDisplayMediaRequest(callback, {});
          });
      },
      { useSystemPicker: false },
    );
  }
  // First paint: show the window before credential I/O, CUA, or the harness
  // child. Packaged loads a skin-colored connecting page until /api/health.
  // Kick credential I/O now so it overlaps window construction — the
  // connecting page does not need keys; the child env does.
  const credentialsReady = loadSecureCredentials();
  const win = createWindow();
  startupWindowCreated = true;
  const windowShown = () => {
    startupWindowMs = Math.round(process.uptime() * 1000);
    slog(`window shown packaged=${app.isPackaged} serverReady=${serverReady} uptime=${process.uptime().toFixed(2)}s`);
  };
  if (win.isVisible()) windowShown();
  else win.once("show", windowShown);
  if (resetFailed) void dialog.showMessageBox(win, { type: "info", title: "Wink", message: nativeText("settings.startFresh.error") });
  if (!verifyProbe) startUpdater(win, nativeText, () => terminalHost.liveWorkerCount({ closing: true }));
  // Register before the packaged harness wait: on Darwin, closing the
  // connecting window does not quit, and a dock click in that interval
  // must be able to bring it back.
  app.on("activate", () => {
    activateMainWindow();
  });
  void openSecureCredentialDocument(await credentialsReady);
  const hostedAccount = verifyProbe ? null : ensureCompanionAccountService();
  // CUA after the first window so daemon spawn does not contend with first
  // paint. Never blocks reveal on failure — computer use degrades.
  cuaReady =
    !verifyProbe && (process.platform === "darwin" || process.platform === "linux")
      ? startCua().catch((e) => {
          console.error("[cua] start failed:", e);
          return { mode: "unavailable", reason: String(e) };
        })
      : Promise.resolve({ mode: "unavailable", reason: "unsupported-platform" });
  try {
    terminalBridgeAccess = await terminalBridge.start(app.getPath("userData"));
  } catch (error) {
    terminalBridgeAccess = null;
    slog(`terminal bridge unavailable: ${error?.message ?? error}`);
  }
  // Bots' terminal tools check for claude-worker.json when they load, before any pane opens.
  await installOrbitMsg(path.join(app.getPath("home"), ".orbit", "bin"), process.platform, app.getPath("userData")).catch(() => null);
  if (app.isPackaged) {
    serverReady = await startServerPackaged();
    slog(`harness ${serverReady ? "ready" : "failed"} port=${SERVER_PORT} uptime=${process.uptime().toFixed(2)}s`);
    revealPackagedApp(win);
    await secureComposioConfig();
    await secureWorkspaceConfig();
  } else {
    await syncDevTerminalBridge();
  }
  // Null means there is no saved session. The server stays pending until this push.
  await pushGoogleSession(secureCredentials.googleAccount ?? null);
  if (!app.isPackaged && !verifyProbe) {
    watchDevServer({ getPort: () => Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT), push: () => pushGoogleSession(secureCredentials.googleAccount ?? null) });
  }
  if (!verifyProbe && (!app.isPackaged || serverReady)) {
    const mailboxUrl = `http://127.0.0.1:${app.isPackaged ? SERVER_PORT : Number(process.env.OMB_PORT || process.env.OGB_PORT || SERVER_PORT)}`;
    if (serverReady && terminalBridgeAccess) await publishTerminalDiscovery(app.getPath("userData"), terminalBridgeAccess, mailboxUrl).catch(slog);
    let outboxTimer;
    // Panes the worker host kept come back first, so a delivered report never closes the record of a pane that still runs.
    const takeWorkers = detached => adoptWorkers({ client: workerHost, runs: paneRuns, detached, host: terminalHost, mailbox: paneMailbox, botNames: paneBotNames, warn: slog, recover: async (kept) => {
      // Queued reports reach their bots before any KEPT or RESTARTED note.
      const result = serverReady ? await deliverMailboxOutbox(app.getPath("userData"), mailboxUrl, paneRuns).catch(slog) : undefined;
      for (const report of result?.reports ?? []) {
        const end = kept.get(report.pane)?.finished;
        if (end && report.bot === end.run.botId && report.teacher === (end.run.teacher ?? end.run.botId)) end.reported = true;
      }
      const held = new Set();
      for (const panes of paneRuns.restarted().values()) {
        for (const run of panes) {
          if ((serverReady && !result) || result?.unreadable || result?.pendingReports.some(report => report.pane === run.id && report.bot === run.botId && report.teacher === (run.teacher ?? run.botId))) held.add(run.id);
        }
      }
      const runs = {
        ...paneRuns,
        restarted: () => paneRuns.restarted(held),
        forget: botId => paneRuns.forget(botId, held),
        missed: (botId, _, id) => paneRuns.missed(botId, held, id),
      };
      await recoverWorkers({ runs, host: terminalHost, mailbox: paneMailbox, notePane: postPaneNote, warn: slog, kept });
      if (serverReady) await deliverMailboxOutbox(app.getPath("userData"), mailboxUrl, paneRuns);
      await terminalHost.shareOpen();
      outboxTimer ??= setInterval(async () => {
        if (!serverReady || quitting) return;
        const profile = app.getPath("userData");
        const waiting = await fs.promises.readdir(path.join(profile, "mailbox-outbox")).catch(() => []);
        if (waiting.length && serverReady && !quitting) {
          await deliverMailboxOutbox(profile, app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : mailboxUrl, paneRuns).catch(slog);
        }
      }, 30_000).unref();
    } }).catch(slog);
    workerHost.onDisconnect((ids, fenced) => {
      if (fenced) return paneRuns.fence();
      const detached = paneRuns.detached(ids);
      if (detached.length) void takeWorkers(detached);
    });
    void takeWorkers();
  }
  // The companion the user left on comes back without anyone finding the
  // toggle again — one attempt, after the harness port is settled, with the
  // exact options the IPC handler uses. A failure surfaces in companionState
  // (the panel shows the error) rather than retrying; and it never delays
  // the window.
  if (!verifyProbe && serverReady && companionEnabledAtRest() && !companionParked()) {
    void startDesktopCompanion({ waitForHosted: false, remember: false });
  }
  // Reconcile incomplete setup and resume interrupted sign-out only after the
  // local app is usable. This background network work never gates LAN pairing
  // or the first window.
  if (!verifyProbe && !companionParked()) void hostedAccount.restore().catch(() => {});
  // Registration is optional network work. Start it only after the local
  // server and first window are usable, then update the server child over its
  // private parent port so Connected Apps becomes available without restart.
  // Registering while the store is unreadable would mint a SECOND installation
  // identity for a user who already has one — the first thing they would
  // notice is every connected app gone, permanently.
  if (credentialStoreUnavailable) {
    slog("skipping connected-apps registration: the credential store was unreadable this launch");
  }
  if (!verifyProbe && app.isPackaged && composioBrokerUrl() && !credentialStoreUnavailable) {
    void updateSecureCredentialDocument(async (credentials) => {
      await ensureManagedComposioCredentials({
        brokerUrl: composioBrokerUrl(),
        credentials,
        // The shared credential state performs the one atomic encrypted
        // write after this registration has derived its complete document.
        saveCredentials: async () => {},
        log: slog,
      });
      return credentials;
    }).finally(syncManagedComposioCredentials);
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// EMBEDDING.md lifecycle rule: defer the first quit until the embedded
// daemon's async cleanup completes — it can't run after the host exits.
// Cap the defer so a wedged daemon cannot keep the app alive forever.
const CUA_STOP_TIMEOUT_MS = 2500;
let cuaCleanedUp = false;
let signalQuitRequested = false;

// Package managers, desktop watchdogs, and terminal launchers commonly stop
// Linux apps with SIGTERM/SIGINT. Convert the first signal into Electron's
// normal quit path so the embedded server, Cua descriptor/socket, and private
// AppImage stage receive the same bounded cleanup as a window close. A second
// signal keeps Node's default force-quit behavior because these are `once`
// listeners.
const requestSignalQuit = () => {
  if (signalQuitRequested) return;
  signalQuitRequested = true;
  app.quit();
};
process.once("SIGINT", requestSignalQuit);
process.once("SIGTERM", requestSignalQuit);

// First, because the listeners below end things and only run for a quit that goes on.
app.on("before-quit", (e) => {
  if (!startFreshRequested && !signalQuitRequested && isUpdateInstallPending() && closeGuard.holdUpdate?.(e)) return;
  if (isUpdateInstallPending() || startFreshRequested || signalQuitRequested) closeGuard.leave();
  void closeGuard.handleQuit(e, () => app.quit());
});
app.on("before-quit", (e) => e.defaultPrevented || googleAccount.cancel());

// Report the exit once, in its own listener, so the quit handler below still sets quitting first.
app.on("before-quit", (e) => {
  if (!e.defaultPrevented && !quitting && serverProc) reportDesktopExit("app-close", isUpdateInstallPending() ? "update" : "quit");
});

app.on("before-quit", (e) => {
  if (e.defaultPrevented) return;
  quitting = true;
  if (cuaCleanedUp) return;
  errorReports.stop();
  e.preventDefault();
  // Release the sleep blocker synchronously; child shutdown is awaited below.
  keepAwake.stop();
  // a live dictation session runs its own helper child that holds the mic —
  // stop it here so quitting never orphans a recording process
  if (nativeActions.appleSpeech) stopSpeech();
  // Panes stop one at a time below, so the windows go now rather than at the final quit.
  hideWindowsForQuit(BrowserWindow.getAllWindows(), mainWindow, isUpdateInstallPending() ? connectingPageHref(undefined, "packaged.updating") : null);
  const terminalsStopped = terminalHost.dispose();
  const cleanup = Promise.race([
    Promise.all([
      terminalsStopped,
      // Windows utilityProcess.kill() is TerminateProcess: ask the child to
      // run disposeAll/killCliTree first, then force-kill if it ignores us.
      stopUtilityChild(serverProc, { timeoutMs: CUA_STOP_TIMEOUT_MS })
        .catch(() => {})
        .then(() => {
          serverProc = null;
        }),
      stopCua().catch(() => {}),
      terminalBridge.close().catch(() => {}),
      // Both listeners reachable from outside the app are owned children.
      // Shut the connector down first, then the sidecar, without changing the
      // remembered toggle the next launch will restore.
      stopDesktopCompanion({ remember: false }).catch(() => {}),
    ]),
    new Promise((resolve) => setTimeout(resolve, CUA_STOP_TIMEOUT_MS).unref()),
  ]);
  cleanup.then(() => {
    try {
      serverProc?.kill();
    } catch {}
    serverProc = null;
    cuaCleanedUp = true;
    completeQuitAfterCleanup({
      pendingUpdateInstall: consumePendingUpdateInstall(),
      quitAndInstall: () => applyPendingUpdateInstall(),
      relaunch: () => app.relaunch(),
      quit: () => app.quit(),
    });
  });
});
