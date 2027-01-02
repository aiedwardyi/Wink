// Packaged first-paint helpers. The harness child serves the real UI, but
// Chromium can show a skin-colored connecting page immediately — before
// /api/health answers — so cold launch is not a blank window.

export const BOOT_CONNECTING = "connecting";
export const BOOT_READY = "ready";
export const BOOT_FAILED = "failed";

const BOOT_MARKER = (phase) => `data-orbit-boot="${phase}"`;
/** src/components/OrbitMark.tsx without its glow, which 20 pixels cannot show. */
const MARK = '<svg width="20" height="20" viewBox="0 0 256 256" aria-hidden="true"><linearGradient id="t" x2="0" y2="1"><stop stop-color="#1f2747"/><stop offset="1" stop-color="#0a0e19"/></linearGradient><rect x="13.5" y="13.5" width="229" height="229" rx="52.5" fill="url(#t)" stroke="#323b5c" stroke-width="3"/><path d="M72 86L122 128L72 170" fill="none" stroke="#ff4d9d" stroke-width="28" stroke-linecap="round" stroke-linejoin="round"/><rect x="146" y="156" width="52" height="28" rx="14" fill="#ffd447"/></svg>';

/** `style` is skin-overlay's nativePageLook().style, with a local URL for the skin's bundled face. */
export function buildConnectingPage({ locale, fontStack, style = "", backgroundColor, message, mark = false, color, captionInset = 0 }) {
  const lang = escapeHtml(String(locale ?? "en"));
  const font = escapeHtml(String(fontStack ?? "system-ui,sans-serif"));
  const background = escapeHtml(String(backgroundColor ?? "#070707"));
  const ink = escapeHtml(String(color ?? "#fcfcfc"));
  const muted = ink.toLowerCase() === "#fcfcfc" ? "#fcfcfc99" : ink;
  const copy = escapeHtml(String(message ?? ""));
  const line = mark ? "display:flex;align-items:center;justify-content:center;gap:8px;" : "";
  const insetPx = Number(captionInset) > 0 ? Math.round(Number(captionInset)) : 0;
  const drag = insetPx
    ? `<div style="position:fixed;top:0;left:0;right:0;height:${insetPx}px;-webkit-app-region:drag;background:${background}"></div>`
    : "";
  const inset = insetPx ? `padding-top:${insetPx}px;box-sizing:border-box;` : "";
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(
      `<html lang="${lang}" ${BOOT_MARKER(BOOT_CONNECTING)}>${style}<body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:${background};color:${ink};font:15px ${font};${inset}">${drag}<div style="text-align:center;max-width:360px;will-change:transform"><p style="${line}color:${muted};line-height:1.5">${mark ? MARK : ""}${copy}</p></div></body></html>`,
    )
  );
}

export function isPackagedAppUrl(url, port) {
  try {
    const parsed = new URL(String(url ?? ""));
    return parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && parsed.port === String(port) && parsed.pathname === "/";
  } catch {
    return false;
  }
}

function bootPagePhase(url) {
  const html = dataHtml(url);
  if (html.includes(BOOT_MARKER(BOOT_CONNECTING))) return BOOT_CONNECTING;
  if (html.includes(BOOT_MARKER(BOOT_FAILED))) return BOOT_FAILED;
  return null;
}

export function isConnectingPageUrl(url) {
  return bootPagePhase(url) === BOOT_CONNECTING;
}

export function isFailedBootPageUrl(url) {
  return bootPagePhase(url) === BOOT_FAILED;
}

export function shouldDeliverPackageInstall(url) {
  return !isConnectingPageUrl(url) && !isFailedBootPageUrl(url);
}

export function shouldStartPackagedSmoke(url, port) {
  return isPackagedAppUrl(url, port) || isFailedBootPageUrl(url);
}

export function shouldReloadPackagedWindow(currentUrl, port, phase) {
  if (phase === BOOT_READY) return !isPackagedAppUrl(currentUrl, port);
  if (phase === BOOT_FAILED) return !isFailedBootPageUrl(currentUrl);
  return !isConnectingPageUrl(currentUrl);
}

export function markFailedBootPage(html) {
  return String(html ?? "").replace(/<html\b/i, `<html ${BOOT_MARKER(BOOT_FAILED)}`);
}

/** Calls `showFailure` when the app's first page is refused, dies or is not there after `limitMs`. Once it was there, a later page is not its concern. */
export function watchFirstPage(contents, { limitMs, showFailure, setTimeout: after = setTimeout, clearTimeout: forget = clearTimeout }) {
  let asked = false;
  let opened = false;
  let stalled = null;
  const fail = () => {
    forget(stalled);
    if (asked && !opened && !contents.isDestroyed()) showFailure();
  };
  contents.on("did-start-navigation", (_event, url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return;
    forget(stalled);
    asked = String(url).startsWith("http:");
    if (asked && !opened) stalled = after(fail, limitMs);
  });
  contents.on("dom-ready", () => forget(stalled));
  contents.on("did-finish-load", () => {
    if (asked) opened = true;
  });
  contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    if (code !== -3 && isMainFrame !== false) fail();
  });
  contents.on("render-process-gone", (_event, details) => {
    // navigating inside render-process-gone can crash the main process before Electron 43.7.1
    if (asked && details?.reason !== "clean-exit") after(fail, 0);
  });
  contents.once("destroyed", () => forget(stalled));
}

function dataHtml(url) {
  const raw = String(url ?? "");
  if (!raw.startsWith("data:text/html")) return "";
  const comma = raw.indexOf(",");
  if (comma === -1) return "";
  try {
    return decodeURIComponent(raw.slice(comma + 1));
  } catch {
    return "";
  }
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
