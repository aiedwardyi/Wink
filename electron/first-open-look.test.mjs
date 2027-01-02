// @vitest-environment happy-dom
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "../src/App";
import { applyLocale, persistPreference } from "../src/lib/i18n";
import { resetEarlyListenForTests, startEarlyListen } from "../server/early-listen";
import { callQuitAndInstall, hideWindowsForQuit } from "./app-quit.mjs";
import * as boot from "./boot-page.mjs";
import { translate, uiFontStack } from "./i18n.mjs";
import * as single from "./single-instance.mjs";

const require = createRequire(import.meta.url);
const windowState = require("./window-state.cjs");
const { nativePageLook, savedOrSystemSkin, skinChrome } = require("./skin-overlay.cjs");

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const readText = (rel) => readFileSync(path.join(repoRoot, rel), "utf8").replaceAll("\r\n", "\n");

const settled = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// Installer & setup-window helpers (static & symbolic — never executes NSIS)
// ---------------------------------------------------------------------------

function extractNsisMacro(source, name) {
  const match = source.match(new RegExp(`!macro ${name}\\b[\\s\\S]*?!macroend`));
  return match ? match[0] : "";
}

function stripExistingUpdateMacros(installerNsh) {
  // Remove the baseline update-only / app-running-kill / uninstall macros so
  // fresh-install setup-window checks never accidentally match update tracing
  // (e.g. Shell_TrayWnd) or existing running-app termination.
  let out = installerNsh;
  for (const name of ["winkUpdateTrace", "winkFindInstallProcesses", "customCheckAppRunning", "customUnInstall"]) {
    const body = extractNsisMacro(out, name);
    if (body) out = out.replace(body, "");
  }
  return out;
}

function walkTextFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTextFiles(full, predicate));
    } else if (entry.isFile() && predicate(full, entry.name)) {
      results.push(full);
    }
  }
  return results;
}

const UNRELATED_RESOURCES = new Set([
  "give-way.cs",
  "point-ask.cs",
  "point-area.cs",
  "point-picture.cs",
  "speech-helper.swift",
  "speech-helper-Info.plist",
  "speech-helper-ko.strings",
]);

function collectSetupWindowCorpus() {
  const builderYml = readText("electron-builder.yml");
  const installerNsh = readText("build/installer.nsh");
  const freshInstallerNsh = stripExistingUpdateMacros(installerNsh);

  const extraBuildFiles = walkTextFiles(path.join(repoRoot, "build"), (full, name) => {
    if (path.relative(repoRoot, full).replaceAll("\\", "/") === "build/installer.nsh") return false;
    if (name === "linux-after-install.sh") return false;
    return /\.(?:nsh|nsi|cs|c|cpp|h|mjs|cjs|js|ts|ps1|html)$/i.test(name);
  });

  const extraResourceFiles = walkTextFiles(path.join(repoRoot, "electron", "resources"), (_full, name) => {
    if (UNRELATED_RESOURCES.has(name)) return false;
    return /\.(?:cs|c|cpp|h|mjs|cjs|js|ts|ps1|html|nsh|nsi)$/i.test(name);
  });

  const setupElectronFiles = readdirSync(path.join(repoRoot, "electron"), { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) =>
      /(?:setup|splash|first-open|installer-window|installer-ui|install-window|launch-wait)/i.test(name) &&
      !/\.(?:test|node-test)\./i.test(name) &&
      /\.(?:mjs|cjs|js|ts|html)$/i.test(name),
    )
    .map((name) => path.join(repoRoot, "electron", name));

  const helperSources = [...extraBuildFiles, ...extraResourceFiles, ...setupElectronFiles].map((file) => ({
    rel: path.relative(repoRoot, file).replaceAll("\\", "/"),
    text: readFileSync(file, "utf8").replaceAll("\r\n", "\n"),
  }));

  const mainMjs = readText("electron/main.mjs");

  // Also check any custom nsis.script / nsis.include referenced in electron-builder.yml
  const nsisBlock = builderYml.match(/^nsis:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";
  const customPaths = [...nsisBlock.matchAll(/^\s+(?:script|include):\s*["']?([^\s"']+)["']?$/gm)]
    .map((m) => m[1])
    .filter((rel) => rel !== "build/installer.nsh" && existsSync(path.join(repoRoot, rel)));
  for (const rel of customPaths) {
    if (!helperSources.some((item) => item.rel === rel)) {
      helperSources.push({ rel, text: readText(rel) });
    }
  }

  const combinedFresh = [freshInstallerNsh, ...helperSources.map((item) => item.text)].join("\n");
  return { builderYml, nsisBlock, installerNsh, freshInstallerNsh, helperSources, combinedFresh, mainMjs };
}

function extractAllNsisMacros(source) {
  const macros = new Map();
  for (const match of source.matchAll(/!macro\s+(\S+)[^\n]*\n([\s\S]*?)!macroend/g)) {
    macros.set(match[1], match[2]);
  }
  return macros;
}

// These wait or start a program only once something of Wink is broken; installer-damage.node-test.mjs runs them.
const FAILED_ONLY = ["winkGiveUp", "winkFindDamage"];

/**
 * Evaluate NSIS LogicLib conditionals for a given `{ silent, updated }` mode and
 * return every non-comment statement reachable under that mode, recursively
 * expanding local `!insertmacro` calls (except baseline `winkUpdateTrace`).
 * Unknown predicates stay conservatively reachable so we never miss a side effect.
 */
function reachableNsisStatements(nsisBlock, mode, macros = new Map(), seen = new Set()) {
  const evalAtom = (expr) => {
    const trimmed = expr.trim();
    if (/^\$\{Silent\}$/i.test(trimmed)) return mode.silent;
    if (/^\$\{isUpdated\}$/i.test(trimmed)) return mode.updated;
    return null; // unknown -> conservatively reachable
  };

  const combine = (left, op, right) => {
    if (op === "and") {
      if (left === false || right === false) return false;
      if (left === true && right === true) return true;
      return null;
    }
    // or
    if (left === true || right === true) return true;
    if (left === false && right === false) return false;
    return null;
  };

  const stack = [];
  const reachable = [];
  const isActive = () => stack.every((frame) => frame.branch !== false);

  for (const rawLine of nsisBlock.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    let m;
    if ((m = line.match(/^\$\{(if|ifNot|unless)\}\s+(.+)$/i))) {
      const kw = m[1].toLowerCase();
      const val = evalAtom(m[2]);
      const branch = val === null ? null : kw === "if" ? val : !val;
      stack.push({ branch, matched: branch === true });
      continue;
    }
    if ((m = line.match(/^\$\{(andIf|andIfNot|orIf|orIfNot)\}\s+(.+)$/i))) {
      const top = stack.at(-1);
      if (top) {
        const kw = m[1].toLowerCase();
        const val = evalAtom(m[2]);
        const rhs = val === null ? null : kw.endsWith("not") ? !val : val;
        const op = kw.startsWith("and") ? "and" : "or";
        top.branch = combine(top.branch, op, rhs);
        top.matched = top.branch === true;
      }
      continue;
    }
    if ((m = line.match(/^\$\{(elseIf|elseIfNot)\}\s+(.+)$/i))) {
      const top = stack.at(-1);
      if (top) {
        if (top.matched) {
          top.branch = false;
        } else {
          const val = evalAtom(m[2]);
          const branch = val === null ? null : m[1].toLowerCase() === "elseif" ? val : !val;
          top.branch = branch;
          if (branch === true) top.matched = true;
        }
      }
      continue;
    }
    if (/^\$\{else\}$/i.test(line)) {
      const top = stack.at(-1);
      if (top) {
        top.branch = top.matched ? false : top.branch === false ? true : null;
      }
      continue;
    }
    if (/^\$\{(endIf|endUnless)\}$/i.test(line)) {
      stack.pop();
      continue;
    }

    if (isActive()) {
      const call = line.match(/^!insertmacro\s+(\S+)/i);
      if (call && !["winkUpdateTrace", ...FAILED_ONLY].includes(call[1]) && macros.has(call[1]) && !seen.has(call[1])) {
        const nextSeen = new Set(seen);
        nextSeen.add(call[1]);
        reachable.push(...reachableNsisStatements(macros.get(call[1]), mode, macros, nextSeen));
      } else {
        reachable.push(line);
      }
    }
  }
  return reachable;
}

// ---------------------------------------------------------------------------
// Electron main.mjs startup VM harness (same pattern as window-start.node-test)
// ---------------------------------------------------------------------------

const mainSource = readText("electron/main.mjs");

function mainSection(from, to) {
  const start = mainSource.indexOf(from);
  const end = mainSource.indexOf(to, start + from.length);
  if (start === -1 || end <= start) {
    throw new Error(`missing electron/main.mjs section ${JSON.stringify(from)} .. ${JSON.stringify(to)}`);
  }
  return mainSource.slice(start, end);
}

const DEFAULT_BOUNDS = { x: 100, y: 100, width: 1200, height: 800 };
const WORK_AREA = { x: 0, y: 0, width: 1920, height: 1080 };

function makeFakeElectronWindow() {
  const steps = [];
  const pictures = [];
  const contents = Object.assign(new EventEmitter(), {
    url: "",
    getURL: () => contents.url,
    isDestroyed: () => win.dead,
    isCrashed: () => false,
    isLoadingMainFrame: () => false,
    capturePage: () => new Promise((resolve) => pictures.push(resolve)),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    steps,
    dead: false,
    visible: false,
    minimized: false,
    maximized: false,
    bounds: { ...DEFAULT_BOUNDS },
    isDestroyed: () => win.dead,
    isVisible: () => win.visible && !win.minimized,
    isMinimized: () => win.minimized,
    isMaximized: () => win.maximized,
    isFocused: () => false,
    getBounds: () => win.bounds,
    getNormalBounds: () => win.bounds,
    setBounds: (bounds) => {
      win.bounds = bounds;
    },
    show: () => {
      steps.push("show");
      win.visible = true;
      win.minimized = false;
      win.emit("show");
    },
    maximize: () => {
      steps.push("maximize");
      win.maximized = true;
      if (!win.visible) {
        win.visible = true;
        win.emit("show");
      }
    },
    minimize: () => {
      win.minimized = true;
    },
    restore: () => {
      steps.push("restore");
      win.minimized = false;
    },
    hide: () => {
      win.visible = false;
    },
    focus: () => steps.push("focus"),
    loadURL: async (url) => {
      steps.push(url);
      contents.emit("did-start-navigation", {}, url, false, true);
      contents.url = url;
      contents.emit("did-navigate", {}, url, 200);
    },
    layOut: async () => {
      win.emit("ready-to-show");
      await settled();
    },
    draw: async () => {
      await win.layOut();
      pictures.splice(0).forEach((done) => done());
      await settled();
    },
  });
  return win;
}

function bootPackagedMain({ locale = "en", dark = true, platform = "win32" } = {}) {
  const skin = savedOrSystemSkin("", dark);
  const look = nativePageLook(skin, uiFontStack());
  const connectingUrl = boot.buildConnectingPage({
    locale,
    fontStack: look.font,
    style: look.style,
    backgroundColor: look.color,
    color: look.symbolColor,
    message: translate(locale, "packaged.connecting"),
    mark: true,
    captionInset: platform === "win32" ? 32 : 0,
  });
  const errorUrl =
    "data:text/html;charset=utf-8," +
    encodeURIComponent(
      boot.markFailedBootPage(
        `<html lang="${locale}">${look.style}<body style="background:${look.color};color:${look.symbolColor}"><div><svg width="48" height="48"></svg><h2>${translate(locale, "packaged.bootTitle")}</h2><p>${translate(locale, "packaged.bootTimeout")} ${translate(locale, "packaged.bootCheckLog")}</p><details><summary>${translate(locale, "packaged.bootDetails")}</summary><code>server.log</code></details></div></body></html>`,
      ),
    );
  const lines = [];
  const context = vm.createContext({
    ...single,
    ...boot,
    ...windowState,
    restored: { bounds: DEFAULT_BOUNDS, maximized: false },
    screen: { getDisplayMatching: () => ({ workArea: WORK_AREA }) },
    app: { isPackaged: true },
    process: { platform, uptime: () => 1.2 },
    slog: (line) => lines.push(line),
    writeWindowState() {},
    applyUnreadBadge() {},
    setTimeout: () => ({ unref() {} }),
    clearTimeout() {},
    packagedBootPhase: boot.BOOT_CONNECTING,
    serverReady: false,
    SERVER_PORT: 49153,
    serverStartConflictOnly: false,
    serverKeptStopping: false,
    buildErrorPage: () => errorUrl,
    connectingPageHref: () => connectingUrl,
    deliverPackageInstall() {},
    deliverNotificationTarget() {},
    resetFailed: false,
    startupWindowMs: 0,
    startupWindowCreated: true,
    firstPageDrawn: null,
  });

  vm.runInContext(
    `${mainSection("function installWindowStatePersistence(", "function applyUnreadBadge(")}
     ${mainSection("function activateMainWindow() {", "function queuePackageInstall(")}
     ${mainSection("function packagedWindowHref(", "async function runPackagedSmoke(")}
     function open() {${mainSection("win.setBackgroundColor(chrome.color);\n  }\n", 'win.once("closed", () => {').split("\n").slice(2).join("\n")}}`,
    context,
  );

  context.createWindow = () => {
    const win = makeFakeElectronWindow();
    context.win = context.mainWindow = win;
    context.open();
    void win.loadURL(vm.runInContext("packagedWindowHref()", context));
    return win;
  };

  return {
    skin,
    look,
    connectingUrl,
    errorUrl,
    lines,
    win: context.createWindow(),
    settleServer: async (ready) => {
      context.startServerPackaged = async () => ready;
      void vm.runInContext(
        `(async () => {${mainSection("serverReady = await startServerPackaged();", "await secureComposioConfig();")}})()`,
        context,
      );
      await settled();
    },
  };
}

function decodeDataHtml(url) {
  const prefix = "data:text/html;charset=utf-8,";
  expect(url.startsWith(prefix)).toBe(true);
  return decodeURIComponent(url.slice(prefix.length));
}

function visibleBodyContent(doc) {
  const clone = doc.body.cloneNode(true);
  for (const el of clone.querySelectorAll("script, style, noscript, template")) el.remove();
  const text = (clone.textContent ?? "").replace(/\s+/g, " ").trim();
  const marks = clone.querySelectorAll(
    "svg, img, canvas, [role='progressbar'], [role='status'], [role='dialog'], [aria-busy='true']",
  );
  return { text, markCount: marks.length, childCount: clone.children.length };
}

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// React fresh-open harness
// ---------------------------------------------------------------------------

let mountedRoots = [];
let tempDirs = [];

function stubDesktopFreshGlobals({ locale = "en-US", fetchImpl }) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  sessionStorage.clear();
  const resolved = locale.toLowerCase().startsWith("ko") ? "ko" : "en";
  applyLocale(resolved);

  vi.stubGlobal("ogb", {
    platform: "win32",
    getLocale: () => locale,
    getLocalePreference: () => "system",
    setLocalePreference: () => Promise.resolve(true),
    getCapabilities: () => new Promise(() => {}),
    onCapabilitiesChanged: () => () => {},
    getBrand: () => Promise.resolve(null),
    setUnreadCount: () => {},
    setTaskbarBusy: () => {},
    setSkin: () => Promise.resolve(true),
    openExternal: () => Promise.resolve(true),
    openEngineInstall: () => Promise.resolve({}),
  });
  vi.stubGlobal(
    "EventSource",
    class FakeEventSource {
      onmessage = null;
      onerror = null;
      onopen = null;
      addEventListener() {}
      removeEventListener() {}
      close() {}
    },
  );
  vi.stubGlobal("requestIdleCallback", () => 1);
  vi.stubGlobal("cancelIdleCallback", () => {});
  vi.stubGlobal("fetch", fetchImpl);
}

afterEach(async () => {
  for (const root of mountedRoots) {
    await act(async () => {
      root.unmount();
    });
  }
  mountedRoots = [];
  await resetEarlyListenForTests();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = "";
  applyLocale("en");
});

// ===========================================================================
// 1. Setup window lifecycle (fresh install handoff, failures, close, updates)
// ===========================================================================

describe("setup window from installer double-click until Wink's window appears", () => {
  it("keeps a setup window visible after launching Wink until Wink's window is actually there, then closes it", () => {
    const { combinedFresh, mainMjs } = collectSetupWindowCorpus();

    // Must not simply rely on electron-builder's default HideWindow -> StartApp -> quitSuccess
    // which drops the banner before Wink's window exists.
    const waitsForWindow =
      /\b(?:IsWindowVisible|EnumWindows|FindWindow|MainWindowHandle|WaitForInputIdle|GetWindowThreadProcessId)\b/i.test(
        combinedFresh,
      );
    const waitsForWinkReadySignal =
      /\b(?:CreateEvent|OpenEvent|EventWaitHandle|WaitForSingleObject|MsgWaitForMultipleObjects|ready|window-shown|first-window|splash)\b/i.test(
        combinedFresh,
      ) &&
      /\b(?:SetEvent|OpenEvent|EventWaitHandle|window-shown|setup-window|first-window|splash|readyEvent|readyFile|WINK_SETUP|ORBIT_SETUP)\b/i.test(
        mainMjs,
      );

    expect(
      waitsForWindow || waitsForWinkReadySignal,
      "Fresh install must keep a setup window alive while waiting for Wink's window to appear (by window visibility or a window-shown ready handoff), rather than hiding and exiting immediately on StartApp.",
    ).toBe(true);

    const closesSetupWindow =
      /\b(?:DestroyWindow|PostQuitMessage|SpiderBanner::Destroy|Application\.Exit|\.Close\(|win\.close|app\.quit|EndDialog)\b/i.test(
        combinedFresh,
      ) ||
      /!insertmacro\s+quitSuccess/i.test(combinedFresh);

    expect(
      closesSetupWindow,
      "Setup window must dismiss/close itself cleanly once Wink's window has appeared.",
    ).toBe(true);
  });

  it("bounds the wait and exits cleanly when Wink never comes up", () => {
    const { combinedFresh } = collectSetupWindowCorpus();

    const hasBoundedTimeout =
      /\b(?:GetTickCount|GetTickCount64|Stopwatch|Date\.now|performance\.now|WaitForSingleObject|WaitOne|MsgWaitForMultipleObjects|timeout|deadline|maxWait|maxLoops|SetTimer|setTimeout)\b/i.test(
        combinedFresh,
      ) ||
      /\$\{for\}\s+\$\w+\s+\d+\s+\d+/i.test(combinedFresh);

    const handlesEarlyExitOrTimeout =
      /\b(?:GetExitCodeProcess|HasExited|WaitForExit|STILL_ACTIVE|WAIT_TIMEOUT|timedOut|timeout|deadline|on\(["']exit["'])\b/i.test(
        combinedFresh,
      ) || hasBoundedTimeout;

    expect(
      hasBoundedTimeout && handlesEarlyExitOrTimeout,
      "When Wink crashes, fails to launch, or never opens a window, the setup window wait must be bounded by a finite timeout / process-exit check so it never hangs forever.",
    ).toBe(true);
  });

  it("stays up when Wink's window comes late and never kills Wink if the wait gives up", () => {
    const { combinedFresh } = collectSetupWindowCorpus();

    // Must poll/wait dynamically across Wink's startup rather than hiding immediately
    // or blindly killing the freshly launched app on timeout.
    const waitsDynamically =
      /\b(?:IsWindowVisible|EnumWindows|FindWindow|MainWindowHandle|WaitForSingleObject|MsgWaitForMultipleObjects|WaitOne|EventWaitHandle|CreateEvent|OpenEvent)\b/i.test(
        combinedFresh,
      );

    expect(
      waitsDynamically,
      "Setup window must wait dynamically until a late Wink window arrives (exiting early once it appears instead of vanishing on launch).",
    ).toBe(true);

    // Remember: winkFindInstallProcesses (for closing an old running copy before install)
    // was stripped from combinedFresh. The fresh-install wait-for-Wink path must never kill Wink.
    expect(
      combinedFresh,
      "If Wink's window comes very late and the setup wait times out, the setup window must never terminate/kill the freshly launched Wink process.",
    ).not.toMatch(/\b(?:TerminateProcess|taskkill|\.Kill\(\s*\)|process\.kill)\b/i);
  });

  it("lets the person close the setup window cleanly without hanging", () => {
    const { combinedFresh } = collectSetupWindowCorpus();

    const handlesUserClose =
      /\b(?:WM_CLOSE|WM_DESTROY|WM_SYSCOMMAND|SC_CLOSE|FormClosing|FormClosed|Closing|Closed|PeekMessage|GetMessage|TranslateMessage|DispatchMessage|Application\.Run|IsWindow\(|on\(["']close["']|once\(["']closed["']|CancelButton|DialogResult\.Cancel)\b/i.test(
        combinedFresh,
      );

    expect(
      handlesUserClose,
      "Setup window must process close/cancel events (e.g. X / Alt+F4 / WM_CLOSE) so closing it exits promptly instead of ignoring close or hanging in the background.",
    ).toBe(true);
  });

  it("runs a silent update (/S) with no setup window and no added wait", () => {
    const { installerNsh, builderYml } = collectSetupWindowCorpus();

    // Confirm electron-builder's oneClick template still gates SpiderBanner on ${IfNot} ${Silent}
    // (unless overridden by a custom script, in which case we inspect that too).
    const nsisBlock = builderYml.match(/^nsis:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";
    const customScriptMatch = nsisBlock.match(/^\s+script:\s*["']?([^\s"']+)["']?$/m);
    if (customScriptMatch) {
      const customScript = readText(customScriptMatch[1]);
      const silentStatements = reachableNsisStatements(customScript, { silent: true, updated: true });
      expect(silentStatements.join("\n")).not.toMatch(
        /\b(?:SpiderBanner::Show|CreateWindow|ShowWindow\s+\$\w+\s+\$\{SW_SHOW\}|setup-window|splash)\b/i,
      );
    } else {
      const ebPkg = require.resolve("electron-builder/package.json");
      const appBuilderPkg = createRequire(ebPkg).resolve("app-builder-lib/package.json");
      const installSection = readFileSync(
        path.join(path.dirname(appBuilderPkg), "templates", "nsis", "installSection.nsh"),
        "utf8",
      ).replaceAll("\r\n", "\n");
      const silentTemplateStatements = reachableNsisStatements(installSection, { silent: true, updated: true });
      expect(silentTemplateStatements.join("\n")).not.toContain("SpiderBanner::Show");
    }

    // In build/installer.nsh, preInit / customInit / customInstall must reach ZERO
    // setup-window UI or wait-for-Wink delays during a silent update (/S --updated).
    const macros = extractAllNsisMacros(installerNsh);
    for (const macroName of ["preInit", "customInit", "customInstall"]) {
      const body = extractNsisMacro(installerNsh, macroName);
      if (!body) continue;
      const reachable = reachableNsisStatements(body, { silent: true, updated: true }, macros).join("\n");
      expect(
        reachable,
        `${macroName} must not show a setup window or run a launch/wait during a silent update (/S)`,
      ).not.toMatch(
        /\b(?:SpiderBanner|CreateWindow|ExecWait|ExecShell|Exec\b|Sleep\b|WaitForSingleObject|WaitForInputIdle|EnumWindows|IsWindowVisible|splash|setup-window)\b/i,
      );
    }

    // Interrupted-update RunOnce recovery must continue to pass --updated /S --force-run.
    expect(installerNsh).toContain(
      'WriteRegStr HKCU "${UPDATE_RUN_ONCE_KEY}" "${UPDATE_RUN_ONCE_NAME}" \'"$EXEPATH" --updated /S --force-run /D=$INSTDIR\'',
    );
  });

  it("keeps an in-app update (--updated) exactly as today: no setup window, nothing slower, and Wink keeps its Updating page", () => {
    const { installerNsh } = collectSetupWindowCorpus();

    // Under an in-app update (--updated, non-silent), customInit / preInit / customInstall
    // must not spawn a fresh-install setup window or wait for Wink's window.
    const macros = extractAllNsisMacros(installerNsh);
    for (const macroName of ["preInit", "customInit", "customInstall"]) {
      const body = extractNsisMacro(installerNsh, macroName);
      if (!body) continue;
      const reachable = reachableNsisStatements(body, { silent: false, updated: true }, macros).join("\n");
      expect(
        reachable,
        `${macroName} must not add a setup window or wait-for-Wink delay on an in-app update (--updated)`,
      ).not.toMatch(
        /\b(?:SpiderBanner|CreateWindow|ExecWait|ExecShell|Exec\b|Sleep\b|WaitForSingleObject|WaitForInputIdle|EnumWindows|IsWindowVisible|splash|setup-window)\b/i,
      );
    }

    // Wink's own quit-for-update path still shows "Updating Wink. It reopens in a moment."
    // in the main window while hiding secondary windows, and calls quitAndInstall(false, true).
    for (const [locale, expectedCopy] of [
      ["en", "Updating Wink. It reopens in a moment."],
      ["ko", "Wink를 업데이트하는 중입니다. 잠시 후 다시 열립니다."],
    ]) {
      const updatingHref = boot.buildConnectingPage({
        locale,
        fontStack: uiFontStack(),
        backgroundColor: "#0b0e19",
        color: "#c6cfe4",
        message: translate(locale, "packaged.updating"),
        captionInset: 32,
      });
      expect(decodeDataHtml(updatingHref)).toContain(expectedCopy);

      const mainWin = {
        loaded: [],
        hidden: false,
        isDestroyed: () => false,
        loadURL: (url) => {
          mainWin.loaded.push(url);
          return Promise.resolve();
        },
        hide: () => {
          mainWin.hidden = true;
        },
      };
      const otherWin = {
        hidden: false,
        isDestroyed: () => false,
        loadURL: () => Promise.resolve(),
        hide: () => {
          otherWin.hidden = true;
        },
      };
      hideWindowsForQuit([mainWin, otherWin], mainWin, updatingHref);
      expect(mainWin.loaded).toEqual([updatingHref]);
      expect(mainWin.hidden).toBe(false);
      expect(otherWin.hidden).toBe(true);
    }

    // callQuitAndInstall keeps the exact quitAndInstall(false, true) contract.
    const calls = [];
    const fakeUpdater = Object.assign(new EventEmitter(), {
      quitAndInstall: (isSilent, isForceRunAfter) => {
        calls.push({ isSilent, isForceRunAfter });
        return true;
      },
    });
    expect(callQuitAndInstall(fakeUpdater)).toBe(true);
    expect(calls).toEqual([{ isSilent: false, isForceRunAfter: true }]);
  });
});

// ===========================================================================
// 2. Wink's first window in every picture until the first card is drawn
// ===========================================================================

describe("Wink's first window across every picture until the first card is drawn", () => {
  it("Picture 1 (slow server before /api/health): shows skin-matched connecting page with logo and copy in en and ko, then hands off to the app URL", async () => {
    for (const [locale, dark, expectedText, expectedGround] of [
      ["en", true, "Connecting to Wink server…", skinChrome("astra-dark").color],
      ["en", false, "Connecting to Wink server…", skinChrome("astra").color],
      ["ko", true, "Wink 서버에 연결하는 중…", skinChrome("astra-dark").color],
    ]) {
      const booted = bootPackagedMain({ locale, dark, platform: "win32" });
      expect(boot.isConnectingPageUrl(booted.win.webContents.getURL())).toBe(true);

      // Slow server has not answered yet: first drawn frame reveals the connecting page.
      await booted.win.draw();
      expect(booted.win.visible).toBe(true);

      const doc = new DOMParser().parseFromString(decodeDataHtml(booted.win.webContents.getURL()), "text/html");
      const content = visibleBodyContent(doc);
      expect(content.text).toContain(expectedText);
      expect(content.markCount).toBeGreaterThan(0);
      expect(doc.documentElement.innerHTML).toContain(expectedGround);
      expect(doc.documentElement.innerHTML).toContain("-webkit-app-region:drag");

      // Once the slow server answers /api/health, the visible window moves to the app URL.
      await booted.settleServer(true);
      expect(booted.win.webContents.getURL()).toBe("http://127.0.0.1:49153");
    }
  });

  it("Picture 1 (server never comes up): replaces connecting page with a readable failure page instead of staying blank or stuck connecting", async () => {
    const booted = bootPackagedMain({ locale: "en", dark: true, platform: "win32" });
    await booted.win.draw();
    expect(boot.isConnectingPageUrl(booted.win.webContents.getURL())).toBe(true);

    await booted.settleServer(false);
    const failedUrl = booted.win.webContents.getURL();
    expect(boot.isFailedBootPageUrl(failedUrl)).toBe(true);

    const doc = new DOMParser().parseFromString(decodeDataHtml(failedUrl), "text/html");
    const content = visibleBodyContent(doc);
    expect(content.text).toContain("Wink couldn't start");
    expect(content.markCount).toBeGreaterThan(0);
  });

  it("Picture 1 -> 2 handoff (fast server): never flashes an undrawn connecting page and shows the window once on the app page", async () => {
    const booted = bootPackagedMain({ locale: "en", dark: true, platform: "win32" });
    await booted.win.layOut();
    await booted.settleServer(true);
    expect(booted.win.visible).toBe(false);
    expect(booted.win.webContents.getURL()).toBe("http://127.0.0.1:49153");

    booted.win.webContents.emit("did-finish-load");
    expect(booted.win.visible).toBe(true);
    expect(booted.win.steps.filter((s) => s === "show")).toHaveLength(1);
  });

  it("Picture 2 (index.html before JS bundle and CSS finish): paints visible startup feedback and skin ground instead of an empty blank #root", () => {
    const html = readText("index.html");

    for (const [scheme, expectedSkin] of [
      ["dark", "astra-dark"],
      ["light", "astra"],
    ]) {
      const doc = new DOMParser().parseFromString(html, "text/html");
      const storage = new Map();
      const fakeLocalStorage = {
        getItem: (key) => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
      };
      const matchMedia = (query) => ({
        matches: scheme === "light" ? query.includes("light") : query.includes("dark"),
      });

      // Execute every inline script in index.html in order, simulating the exact picture
      // Chromium paints after parsing index.html BEFORE /src/main.tsx or external CSS arrives.
      for (const script of doc.querySelectorAll("script:not([src])")) {
        vm.runInNewContext(script.textContent ?? "", {
          document: doc,
          localStorage: fakeLocalStorage,
          matchMedia,
          navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/43.0" },
        });
      }

      expect(doc.documentElement.dataset.skin).toBe(expectedSkin);

      const content = visibleBodyContent(doc);
      expect(
        content.text.length > 0 || content.markCount > 0,
        `index.html (${scheme}) renders an empty blank #root before /src/main.tsx runs; a new user sees a blank window between the connecting page and React mount.`,
      ).toBe(true);

      const inlineStyleBlocks = [...doc.querySelectorAll("style")].map((el) => el.textContent ?? "").join("\n");
      const hasInlineBackground =
        /background(?:-color)?\s*:/i.test(inlineStyleBlocks) ||
        Boolean(doc.documentElement.getAttribute("style")?.match(/background/i)) ||
        Boolean(doc.body.getAttribute("style")?.match(/background/i));
      expect(
        hasInlineBackground,
        `index.html (${scheme}) must paint a skin-matched background inline before external stylesheets load.`,
      ).toBe(true);
    }
  });

  // MUST run before any other test that mounts <App />, so lazyView's module cache
  // starts cold exactly as on a brand-new install's first window open.
  it("Picture 3 (first React paint of <App /> on fresh desktop open): never covers the window with an empty blank wall while chunks or server are slow", () => {
    // Slow server: every API call stays pending.
    stubDesktopFreshGlobals({
      locale: "en-US",
      fetchImpl: () => new Promise(() => {}),
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mountedRoots.push(root);

    // Synchronous commit #1: inspects the exact first picture React paints BEFORE
    // any async lazy chunk import or slow server response finishes.
    act(() => {
      root.render(createElement(App));
    });

    const fullScreenCovers = [...host.querySelectorAll("*")].filter((el) => {
      const cls = el.className ?? "";
      return typeof cls === "string" && /\bfixed\b/.test(cls) && /\binset-0\b/.test(cls) && /\bz-50\b/.test(cls);
    });

    for (const cover of fullScreenCovers) {
      const text = (cover.textContent ?? "").replace(/\s+/g, " ").trim();
      const hasVisual = Boolean(
        text.length > 0 || cover.querySelector("svg, img, [role='dialog'], [role='progressbar'], [role='status']"),
      );
      expect(
        hasVisual,
        "First paint of <App /> on a fresh desktop open renders an empty full-screen opaque z-50 cover (<div class='... fixed inset-0 z-50 bg-app' />) that blanks the entire window until Onboarding finishes loading.",
      ).toBe(true);
    }

    const overallText = (host.textContent ?? "").replace(/\s+/g, " ").trim();
    const overallVisual = Boolean(overallText.length > 0 || host.querySelector("svg, [role='dialog']"));
    expect(overallVisual).toBe(true);
  });

  it("Picture 4 (slow server): draws the Welcome card immediately with 'Checking your computer...', supports locale switch while slow, and enables the button once the server answers", async () => {
    const pendingInstances = Promise.withResolvers();
    stubDesktopFreshGlobals({
      locale: "en-US",
      fetchImpl: (url) => {
        if (String(url).startsWith("/api/instances")) return pendingInstances.promise;
        return new Promise(() => {});
      },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mountedRoots.push(root);

    await act(async () => {
      root.render(createElement(App));
    });
    // Wait for Onboarding chunk (if lazy) while the slow server still has not answered.
    await vi.waitFor(() => {
      expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    });

    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog.textContent).toContain("Welcome to Wink");
    expect(dialog.querySelector("svg")).not.toBeNull();

    const primaryButton = () =>
      [...dialog.querySelectorAll("button")].find((btn) => !["한국어", "English"].includes(btn.textContent?.trim()));

    expect(primaryButton()?.textContent?.trim()).toBe("Checking your computer...");
    expect(primaryButton()?.disabled).toBe(true);
    expect(dialog.querySelector('[role="alert"]')).toBeNull();

    // Switching to Korean works immediately even while the slow server still hasn't answered.
    const koButton = [...dialog.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "한국어");
    await act(async () => {
      koButton.click();
    });
    expect(dialog.textContent).toContain("Wink에 오신 걸 환영해요");
    expect(primaryButton()?.textContent?.trim()).toBe("이 컴퓨터를 확인하는 중...");

    // Switch back to English and let the slow server finally answer.
    const enButton = [...dialog.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "English");
    await act(async () => {
      enButton.click();
    });
    await act(async () => {
      pendingInstances.resolve(
        Response.json({
          instances: [
            {
              instanceId: "claude",
              driverKind: "claudeAgent",
              displayName: "Claude",
              snapshot: { state: "unavailable" },
              models: { default: "", options: [] },
              install: { docsUrl: "https://claude.com" },
            },
          ],
        }),
      );
    });

    expect(primaryButton()?.disabled).toBe(false);
    expect(primaryButton()?.textContent?.trim()).toBe("Connect an AI");
  });

  it("Picture 4 (slow probe settlement): enables Continue as soon as checking rows arrive and updates cleanly once probes settle", async () => {
    vi.useFakeTimers();
    const claude = (state, authenticated = false) => ({
      instanceId: "claude",
      driverKind: "claudeAgent",
      displayName: "Claude",
      snapshot: state === "available" ? { state, authenticated } : { state },
      models: { default: "", options: [] },
      install: { docsUrl: "https://claude.com" },
    });
    const queue = [
      { instances: [claude("checking")] },
      { instances: [claude("checking")] },
      { instances: [claude("unavailable")] },
    ];
    let instanceRequests = 0;

    stubDesktopFreshGlobals({
      locale: "en-US",
      fetchImpl: async (url) => {
        if (String(url).startsWith("/api/instances")) {
          instanceRequests += 1;
          return Response.json(queue.shift() ?? { instances: [claude("unavailable")] });
        }
        return new Promise(() => {});
      },
    });
    persistPreference("en");

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mountedRoots.push(root);

    await act(async () => {
      root.render(createElement(App));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const primaryButton = () =>
      [...dialog.querySelectorAll("button")].find((btn) => !["한국어", "English"].includes(btn.textContent?.trim()));

    // First response has checking rows: card is already usable ("Continue") while background probes finish.
    expect(primaryButton()?.disabled).toBe(false);
    expect(primaryButton()?.textContent?.trim()).toBe("Continue");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(instanceRequests).toBe(3);
    expect(primaryButton()?.disabled).toBe(false);
    expect(primaryButton()?.textContent?.trim()).toBe("Connect an AI");
  });

  it("Picture 4 (starting server returns 503 then recovers): shows calm getting-ready guidance and recovers on Try again", async () => {
    let attempt = 0;
    stubDesktopFreshGlobals({
      locale: "en-US",
      fetchImpl: async (url) => {
        if (String(url).startsWith("/api/instances")) {
          attempt += 1;
          if (attempt === 1) return new Response(JSON.stringify({ error: "starting" }), { status: 503 });
          return Response.json({
            instances: [
              {
                instanceId: "claude",
                driverKind: "claudeAgent",
                displayName: "Claude",
                snapshot: { state: "available", authenticated: true },
                models: { default: "sonnet", options: [] },
              },
            ],
          });
        }
        return new Promise(() => {});
      },
    });
    persistPreference("en");

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mountedRoots.push(root);

    await act(async () => {
      root.render(createElement(App));
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
    });

    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog.textContent).toContain("Wink is still getting ready.");
    const retry = [...dialog.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Try again");
    expect(retry).toBeDefined();
    expect(retry.disabled).toBe(false);

    await act(async () => {
      retry.click();
    });

    expect(host.querySelector('[role="alert"]')).toBeNull();
    const cont = [...dialog.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Continue");
    expect(cont).toBeDefined();
    expect(cont.disabled).toBe(false);
  });

  it("Slow fat server handoff (early-listen): answers /api/health and index.html immediately while queueing /api/instances until the harness attaches", async () => {
    const staticDir = mkdtempSync(path.join(os.tmpdir(), "wink-first-open-ui-"));
    tempDirs.push(staticDir);
    writeFileSync(path.join(staticDir, "index.html"), readText("index.html"));

    const early = startEarlyListen({ port: 0, staticDir });
    await new Promise((resolve) => {
      if (early.server.listening) resolve();
      else early.server.once("listening", resolve);
    });
    const { port } = early.server.address();

    // 1. Before the slow fat harness attaches: /api/health and / answer immediately.
    const health = await httpGet(port, "/api/health");
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ app: "openmausbot", pid: process.pid, static: true });

    const page = await httpGet(port, "/");
    expect(page.status).toBe(200);
    expect(page.body).toContain("<title>Wink</title>");

    // 2. /api/instances requested while fat harness is still slow: held cleanly in queue (not 404/500).
    let settledInstances = false;
    const instancesReq = httpGet(port, "/api/instances").then((res) => {
      settledInstances = true;
      return res;
    });
    await settled();
    expect(settledInstances).toBe(false);

    // 3. Fat harness finally finishes loading and attaches: queued /api/instances answers 200.
    early.setHandler((req, res) => {
      if (req.url === "/api/instances") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ instances: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const answered = await instancesReq;
    expect(answered.status).toBe(200);
    expect(JSON.parse(answered.body)).toEqual({ instances: [] });
  });
});
