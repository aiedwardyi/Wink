// Another PC's Orbit in its own sandboxed window, reached over its tailnet
// host. Access is that PC's one-time phone link cookie, kept in a persistent
// partition so the link is pasted once, never the local app's token. Without
// Tailscale the window reaches the PC's team relay host instead, signed in
// once by a browser Google sign-in that hands this app a code on its own
// loopback, which it claims with a key that never leaves this process.

const { generateKeyPairSync, randomBytes, sign } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const { finished } = require("node:stream/promises");
const { desktopViewerUrl, sameDesktopViewerOrigin } = require("./desktop-viewer.cjs");

const DEVICE_WINDOW_PARTITION = "persist:orbit-devices";
// Tailscale Serve names only: a synced record must never point a PC window at the public web.
const HOST_RE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+ts\.net$/;

function normalizedHost(raw) {
  const host = Object.prototype.toString.call(raw) === "[object String]" ? raw.trim().toLowerCase() : "";
  return host.length <= 253 && HOST_RE.test(host) ? host : "";
}

/** This PC's tailnet suffix from its own Serve host, or "" when unknown. */
function deviceTailnet(localHost) {
  const host = normalizedHost(localHost);
  const tailnet = host.slice(host.indexOf(".") + 1);
  return host && HOST_RE.test(tailnet) ? tailnet : "";
}

/** This PC's own tailnet host from `tailscale status --json`, or "" when unreadable. */
function selfHostFromStatus(json) {
  try {
    const dnsName = JSON.parse(json)?.Self?.DNSName;
    return normalizedHost(Object.prototype.toString.call(dnsName) === "[object String]" ? dnsName.replace(/\.$/, "") : "");
  } catch {
    return "";
  }
}

/** This PC's tailnet suffix from `tailscale status --json`, or "" when unreadable or Tailscale is not running. */
function tailnetFromStatus(json, configuredTailnet = "") {
  try {
    const state = JSON.parse(json)?.BackendState;
    if (configuredTailnet) return state === "Running" ? configuredTailnet : "";
    if (state !== undefined && state !== "Running") return "";
  } catch {
    return "";
  }
  return deviceTailnet(selfHostFromStatus(json));
}

/** A PC window's jump to a PC's root on this tailnet or the team relay: "self" for this PC, else that PC's host; null for any other link. */
function devicePickTarget(target, tailnet, selfHost, teamRelay) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  if (relayDeviceUrl(url.hostname, teamRelay)) return url.hostname;
  const host = normalizedHost(url.hostname);
  if (!host || !tailnet || host.slice(host.indexOf(".") + 1) !== tailnet) return null;
  return host === selfHost ? "self" : host;
}

// Funnel sites on other tailnets are public *.ts.net too, so only this tailnet's machines pass.
function deviceWindowUrl(rawHost, tailnet) {
  const host = normalizedHost(rawHost);
  if (!host || !tailnet || host.slice(host.indexOf(".") + 1) !== tailnet) throw new Error("The PC address is invalid");
  return new URL(`https://${host}/`);
}

// Same shapes as shared/relay-protocol.ts, which shipped electron files cannot import.
const RELAY_BASE_RE = /^(?=.{3,200}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const RELAY_LABEL_RE = /^[a-z2-7]{16}$/;

/** The baked team relay holds a base or an https relay origin. */
function teamRelayBase(raw) {
  const value = Object.prototype.toString.call(raw) === "[object String]" ? raw.trim().toLowerCase() : "";
  if (!value || value.startsWith("http://")) return "";
  const host = (value.startsWith("https://") ? value.slice("https://".length) : value).split("/")[0];
  const base = host.startsWith("relay.") ? host.slice("relay.".length) : host;
  return RELAY_BASE_RE.test(base) ? base : "";
}

// Only the baked team base: this PC's own relay base is a bearer-writable setting. No trim or case folding.
// /pair?g=1 goes straight to the Google sign-in page, or to the app when this browser is already signed in.
function relayDeviceUrl(rawHost, teamRelay) {
  const base = teamRelayBase(teamRelay);
  if (!base || Object.prototype.toString.call(rawHost) !== "[object String]" || !rawHost.endsWith(`.${base}`)) return "";
  return RELAY_LABEL_RE.test(rawHost.slice(0, -base.length - 1)) ? `https://${rawHost}/pair?g=1` : "";
}

async function readyRelayDeviceUrl(rawHost, teamRelay, request = fetch) {
  const url = relayDeviceUrl(rawHost, teamRelay);
  if (!url) return "";
  try {
    const response = await request(new URL("/api/phone/google/start", url), {
      method: "HEAD", redirect: "error", signal: AbortSignal.timeout(1500),
    });
    return response.status === 204 ? url : "";
  } catch {
    return "";
  }
}

// Same names as server/phone-auth.ts and server/phone-google.ts.
const PHONE_COOKIE = "__Host-wink_phone";
const APP_CLAIM_PATH = "/api/phone/app-claim";
const PHONE_TOKEN_RE = /^wkd_[A-Za-z0-9_-]{43}$/;
const PHONE_COOKIE_MAX_AGE_S = 34_560_000;
const APP_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const appClaimMessage = (host, code, nonce) => `wink-app-claim/1\0${host}\0${code}\0${nonce}`;
const HANDOFF_WAIT_MS = 5 * 60_000;
// The PC keeps a finished sign-in this long; a claim whose reply is lost asks again within it.
const CLAIM_WAIT_MS = 2 * 60_000;
const CLAIM_RETRY_MS = 1500;
const HANDOFF_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";

/**
 * Whether a relay PC's Wink can sign this app's window in through the browser: false when it answers anything but 204
 * (older ones answer 404, so they keep the browser), null when it doesn't answer at all (that PC isn't on the relay).
 */
async function relayHandOffReady(origin, request = fetch) {
  try {
    const response = await request(new URL(APP_CLAIM_PATH, origin), { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(1500) });
    return response.status === 204;
  } catch {
    return null;
  }
}

/** A one-shot listener on this PC's loopback for the code the browser brings back. Only a browser on this PC reaches it. */
function listenLoopback() {
  return new Promise((resolve, reject) => {
    let deliver;
    const code = new Promise((settle) => {
      deliver = settle;
    });
    const waiting = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const value = url.searchParams.get("code") ?? "";
      if (req.method !== "GET" || req.headers.host !== `127.0.0.1:${server.address().port}` || url.pathname !== "/" || !APP_CODE_RE.test(value)) {
        res.writeHead(404).end();
        return;
      }
      // The tab waits for the claim, so it never says Wink is open for a sign-in that failed.
      waiting.push(res);
      deliver(value);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        code,
        answer(html) {
          return Promise.all(waiting.splice(0).map((res) => {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": HANDOFF_PAGE_CSP }).end(html);
            return finished(res).catch(() => {});
          }));
        },
        close() {
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}

/**
 * Signs this app's PC window in to a relay PC, the loopback way native apps sign in. The browser signs in
 * with Google once and brings a one-time code to this app's loopback; the app claims it with a signature
 * from a key pair made for this sign-in, so a code sent anywhere else claims nothing.
 * Resolves "signed-in", "no-browser", "refused", "timeout" or "closed". `tab` holds the words the browser tab ends on.
 */
async function relayHandOff(origin, { request = fetch, openExternal, setCookie, signal, name = "", tab = {}, listen = listenLoopback, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now }) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const loopback = await listen();
  let signedIn = false;
  try {
    try {
      await openExternal(`${origin}/pair?g=1&app=${publicKey.export({ format: "jwk" }).x}&port=${loopback.port}`);
    } catch {
      return "no-browser";
    }
    const closing = new Promise((resolve) => (signal?.aborted ? resolve("") : signal?.addEventListener("abort", () => resolve(""), { once: true })));
    const code = await Promise.race([loopback.code, closing, wait(HANDOFF_WAIT_MS).then(() => "")]);
    if (signal?.aborted) return "closed";
    if (!code) return "timeout";
    // Each claim signs a fresh nonce; the PC answers a repeat with the phone the first one got.
    const until = now() + CLAIM_WAIT_MS;
    let response;
    let token;
    while (!response) {
      const nonce = randomBytes(16).toString("base64url");
      const proof = sign(null, Buffer.from(appClaimMessage(new URL(origin).host, code, nonce), "utf8"), privateKey).toString("base64url");
      try {
        response = await request(new URL(APP_CLAIM_PATH, origin), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, nonce, proof, name: String(name).slice(0, 64) }),
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
        });
        if (response.status === 200) token = (await response.json())?.token;
      } catch {
        response = undefined;
      }
      if (signal?.aborted) return "closed";
      if (response && response.status !== 429 && response.status < 500) break;
      response = undefined;
      if (now() >= until) return "timeout";
      await Promise.race([wait(CLAIM_RETRY_MS), closing]);
    }
    if (typeof token !== "string" || !PHONE_TOKEN_RE.test(token)) return "refused";
    await setCookie({ url: `${origin}/`, name: PHONE_COOKIE, value: token, path: "/", secure: true, httpOnly: true, sameSite: "lax", expirationDate: Math.floor(now() / 1000) + PHONE_COOKIE_MAX_AGE_S });
    signedIn = true;
    return "signed-in";
  } finally {
    await loopback.answer(handOffPage(signedIn ? { lang: tab.lang, heading: tab.open, help: tab.close } : { lang: tab.lang, help: tab.failed }));
    loopback.close();
  }
}

/** The browser tab's last page after a hand-off: the logo, then a checked heading when it worked, else one line. No script. */
function handOffPage({ lang = "en", heading = "", help = "" }) {
  const escape = (value) => String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const logo = '<svg width="64" height="64" viewBox="0 0 256 256" role="img" aria-label="Wink" style="display:block;margin:0 auto 20px"><defs><linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1f2747"/><stop offset="1" stop-color="#0a0e19"/></linearGradient></defs><rect x="12" y="12" width="232" height="232" rx="54" fill="url(#tile)" stroke="#323b5c" stroke-width="3"/><path d="M72 86 L122 128 L72 170" fill="none" stroke="#ff4d9d" stroke-width="28" stroke-linecap="round" stroke-linejoin="round"/><rect x="146" y="156" width="52" height="28" rx="14" fill="#ffd447"/></svg>';
  const check = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" style="flex:none"><circle cx="12" cy="12" r="11" fill="#16a34a"/><path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return `<!doctype html><html lang="${escape(lang)}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Wink</title>
<body style="margin:0;display:grid;place-items:center;height:100vh;background:#070707;color:#f5f5f5;font:14px system-ui,sans-serif">
<div style="max-width:440px;padding:32px;text-align:center">${logo}${heading ? `<h2 style="margin:0 0 10px;font-size:18px;display:flex;align-items:center;justify-content:center;gap:8px">${check}${escape(heading)}</h2>` : ""}<p style="margin:0;color:#a1a1aa;line-height:1.5;word-break:keep-all">${escape(help)}</p></div>
</body></html>`;
}

function deviceWindowName(rawName) {
  return Object.prototype.toString.call(rawName) === "[object String]" ? rawName.trim().slice(0, 64) : "";
}

function deviceWindowTitle(rawName, host) {
  return `Wink - ${deviceWindowName(rawName) || host}`;
}

/** Focuses the open window for `key`, or creates and tracks one until it closes. */
function openOrFocus(windows, key, create, refresh) {
  const existing = windows.get(key);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    refresh?.(existing);
    return existing;
  }
  const win = create();
  windows.set(key, win);
  win.once("closed", () => {
    if (windows.get(key) === win) windows.delete(key);
  });
  return win;
}

/** Shown when the PC answers 401: paste its phone link to mint the cookie. `look` is skin-overlay's nativePageLook. */
function deviceLinkPage({ host, title, heading, help, placeholder, submit, invalid, look }) {
  const escape = (value) =>
    String(value)
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  const script = `const host=${JSON.stringify(host)};const re=/^[a-f0-9]{64}$/;
document.querySelector("form").addEventListener("submit",(event)=>{event.preventDefault();
const value=document.querySelector("input").value.trim();let key=value;
try{const url=new URL(value);key=url.host===host&&url.pathname==="/remote"?url.searchParams.get("key"):"";}catch{}
if(!re.test(key||"")){document.querySelector("p[role=alert]").hidden=false;return;}
location.assign("https://"+host+"/remote?key="+key);});`;
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(`<!doctype html><html><meta name="color-scheme" content="${escape(look.scheme)}"><title>${escape(title)}</title>${look.style}<style>input::placeholder{color:${escape(look.symbolColor)};opacity:1}</style>
      <body style="margin:0;display:grid;place-items:center;height:100vh;background:${escape(look.color)};color:${escape(look.symbolColor)};font-size:14px">
        <form style="max-width:440px;padding:32px;text-align:center"><h2 style="margin:0 0 10px">${escape(heading)}</h2>
        <p style="margin:0 0 20px;line-height:1.5;word-break:keep-all;overflow-wrap:anywhere">${escape(help)}</p>
        <input autofocus spellcheck="false" placeholder="${escape(placeholder)}" style="box-sizing:border-box;width:100%;border:1px solid ${escape(look.symbolColor)}59;border-radius:9px;background:transparent;color:inherit;padding:9px 12px;font:13px ui-monospace,monospace">
        <p role="alert" hidden style="margin:10px 0 0;color:${escape(look.dangerColor)}">${escape(invalid)}</p>
        <button style="margin-top:16px;border:0;border-radius:9px;background:${escape(look.symbolColor)};color:${escape(look.color)};padding:9px 14px;font:inherit;font-weight:600;cursor:pointer">${escape(submit)}</button></form>
        <script>${script}</script>
      </body></html>`)
  );
}

/** Shown when the PC can't be reached; Retry reloads its own origin only. */
function deviceUnreachablePage({ host, title, heading, help, retry, look }) {
  const escape = (value) =>
    String(value)
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  const script = `const host=${JSON.stringify(host)};
document.querySelector("button").addEventListener("click",()=>location.assign("https://"+host+"/"));`;
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(`<!doctype html><html><meta name="color-scheme" content="${escape(look.scheme)}"><title>${escape(title)}</title>${look.style}
      <body style="margin:0;display:grid;place-items:center;height:100vh;background:${escape(look.color)};color:${escape(look.symbolColor)};font-size:14px">
        <div style="max-width:440px;padding:32px;text-align:center"><h2 style="margin:0 0 ${help ? 10 : 20}px">${escape(heading)}</h2>${help ? `<p style="margin:0 0 20px;color:${escape(look.symbolColor)};line-height:1.5;word-break:keep-all">${escape(help)}</p>` : ""}
        ${retry ? `<button style="border:0;border-radius:9px;background:${escape(look.symbolColor)};color:${escape(look.color)};padding:9px 14px;font:inherit;font-weight:600;cursor:pointer">${escape(retry)}</button>` : ""}</div>
        ${retry ? `<script>${script}</script>` : ""}
      </body></html>`)
  );
}

function deviceConnectingPage({ title, heading, look }) {
  return deviceUnreachablePage({ host: "", title, heading, look });
}

async function startDeviceWindow(win, loadingPage, url) {
  let shown = false;
  const reveal = () => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.show();
  };
  // The connecting document is ready to show while Chromium finishes its font load.
  const contents = win.webContents;
  contents.once("dom-ready", reveal);
  await win.loadURL(loadingPage).catch(() => {});
  if (win.isDestroyed()) return;
  contents.removeListener("dom-ready", reveal);
  reveal();
  if (url) await win.loadURL(url).catch(() => {});
}

const LINKED_FILE_RE = /^\/api\/threads\/[\w-]+\/linked-file$/;
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** A safe local name for a linked file on the PC's own origin, or "" for any other URL. */
function deviceLinkedFileName(rawUrl, origin) {
  if (!sameDesktopViewerOrigin(rawUrl, origin)) return "";
  const url = desktopViewerUrl(rawUrl);
  const filePath = url.searchParams.get("path");
  if (!LINKED_FILE_RE.test(url.pathname) || !filePath) return "";
  const base = filePath
    .split(/[\\/]/)
    .pop()
    // oxlint-disable-next-line no-control-regex -- Windows file names cannot hold control characters
    .replace(/[<>:"|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/, "");
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 && /^\.[a-z0-9]{1,16}$/i.test(base.slice(dot)) ? base.slice(dot) : "";
  const stem = (ext ? base.slice(0, dot) : base).replace(/^[. ]+/, "").slice(0, 120 - ext.length - 1) || "file";
  return `${RESERVED_NAME_RE.test(stem.split(".")[0]) ? "_" : ""}${stem}${ext}`;
}

/** Streams the body to `filePath`, deleting the partial file on failure. */
async function saveDeviceLinkedFile(response, filePath) {
  try {
    await fs.promises.writeFile(filePath, response.body);
  } catch (error) {
    await fs.promises.rm(filePath, { force: true });
    throw error;
  }
}

const DEVICE_RETRY_MS = 10_000;
const DEVICE_RETRY_LIMIT_MS = 120_000;
const DEVICE_COMMIT_MS = 8_000;
const ERR_ABORTED = -3;

/** Swaps a failed, crashed, hung or refusing PC page for `failurePage` and retries `url` until a load commits. */
function watchDeviceLoad(webContents, options) {
  const { host, url, log, setInterval: every = setInterval, clearInterval: stop = clearInterval, setTimeout: after = setTimeout, clearTimeout: forget = clearTimeout, defer = (fn) => setTimeout(fn, 0) } = options;
  let retry = null;
  let retries = 0;
  let failed = false;
  let showingFailure = false;
  let hung = null;
  let automaticRetry = false;
  const cancel = () => {
    if (retry) stop(retry);
    retry = null;
  };
  const showFailure = () => {
    if (webContents.isDestroyed()) return;
    showingFailure = true;
    void webContents.loadURL(options.failurePage).catch(() => {});
  };
  const fail = (detail, { crashed = false } = {}) => {
    if (!retry && retries === 0) log(`device window ${host}: ${detail}`);
    failed = true;
    // navigating inside render-process-gone can crash the main process before Electron 43.7.1
    if (crashed) defer(showFailure);
    else showFailure();
    if (retry || retries > 0) return;
    retry = every(() => {
      retries += 1;
      if (retries * DEVICE_RETRY_MS >= DEVICE_RETRY_LIMIT_MS) cancel();
      if (!webContents.isDestroyed()) {
        automaticRetry = true;
        void webContents.loadURL(url).catch(() => {});
      }
    }, DEVICE_RETRY_MS);
  };
  const armCommitTimeout = () => {
    forget(hung);
    failed = false;
    hung = after(() => {
      if (!failed) fail(`no page after ${DEVICE_COMMIT_MS / 1000} s`);
    }, DEVICE_COMMIT_MS);
  };
  armCommitTimeout();
  webContents.on("did-start-navigation", (_event, target, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return;
    forget(hung);
    hung = null;
    const automatic = automaticRetry;
    automaticRetry = false;
    if (!sameDesktopViewerOrigin(target, new URL(url).origin)) return;
    if (!automatic) {
      cancel();
      retries = 0;
    }
    armCommitTimeout();
  });
  webContents.on("did-fail-load", (_event, code, description, validatedUrl, isMainFrame) => {
    if (!isMainFrame || code === ERR_ABORTED || String(validatedUrl).startsWith("data:")) return;
    fail(`did-fail-load ${code} ${description}`);
  });
  webContents.on("render-process-gone", (_event, details) => {
    if (details?.reason !== "clean-exit") fail(`render-process-gone ${details?.reason ?? "unknown"}`, { crashed: true });
  });
  webContents.on("unresponsive", () => fail("unresponsive"));
  webContents.on("did-navigate", (_event, target, code) => {
    forget(hung);
    // only the failure page keeps retrying; the device link form must not be reloaded away
    if (showingFailure && String(target).startsWith("data:")) {
      showingFailure = false;
      return;
    }
    // not a load: main routes the 403 to refused(), and this commit can land on either side of it
    if (code === 403 && !String(target).startsWith("data:")) return;
    // Tailscale Serve answers an empty 502 while Wink is closed on that PC, and it commits as a blank page; 401 belongs to the link page
    if (code >= 400 && code !== 401 && !String(target).startsWith("data:")) return fail(`answered ${code}`);
    showingFailure = false;
    cancel();
    retries = 0;
    failed = false;
  });
  webContents.once("destroyed", () => {
    forget(hung);
    cancel();
  });
  return {
    /** Stops retrying and the commit check while the window waits on a sign-in. */
    hold() {
      cancel();
      forget(hung);
      hung = null;
      retries = 0;
      failed = false;
    },
    /** Reloads a window left on the failure page, a crash or nothing at all. */
    reloadIfStuck() {
      if (webContents.isDestroyed() || !(failed || !webContents.getURL() || webContents.isCrashed())) return;
      cancel();
      retries = 0;
      automaticRetry = false;
      void webContents.loadURL(url).catch(() => {});
    },
    /** Treats a main-frame 403 from the PC's own origin as a failed load. */
    refused(target) {
      if (sameDesktopViewerOrigin(target, new URL(url).origin)) fail("refused 403");
    },
  };
}

module.exports = { DEVICE_WINDOW_PARTITION, PHONE_COOKIE, relayHandOff, relayHandOffReady, deviceConnectingPage, startDeviceWindow, deviceLinkPage, deviceLinkedFileName, devicePickTarget, deviceUnreachablePage, watchDeviceLoad, deviceTailnet, deviceWindowName, deviceWindowTitle, deviceWindowUrl, normalizedHost, openOrFocus, readyRelayDeviceUrl, relayDeviceUrl, saveDeviceLinkedFile, selfHostFromStatus, tailnetFromStatus };
