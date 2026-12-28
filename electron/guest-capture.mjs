import { randomUUID } from "node:crypto";
import { constants, setPriority } from "node:os";
import { session, WebContentsView } from "electron";
import { drawPage } from "./guest-drawing.mjs";
import { previewRequests } from "./guest-project.mjs";
import { isolatePage, VERIFY_PAGE_PREFERENCES } from "./verify-network.mjs";

export async function capture(href, signal) {
  const preview = previewRequests(href);
  const origin = new URL(href).origin;
  signal.throwIfAborted();
  const ses = session.fromPartition("guest-copy:" + randomUUID(), { cache: false });
  const view = new WebContentsView({ webPreferences: { ...VERIFY_PAGE_PREFERENCES, session: ses, disableDialogs: true } });
  const contents = view.webContents;
  const close = () => { if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false }); };
  signal.addEventListener("abort", close);
  let guard;
  try {
    view.setBounds({ x: 0, y: 0, width: 620, height: 900 });
    contents.on("dom-ready", () => {
      const pid = contents.getOSProcessId();
      if (pid > 0 && pid !== process.pid) try { setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    });
    await contents.loadURL("about:blank");
    guard = await isolatePage(ses, contents, { origin, preview });
    const fonts = new Set();
    ses.webRequest.onCompleted({ urls: ["<all_urls>"] }, (request) => {
      if (request.resourceType === "font" && request.statusCode === 200 && new URL(request.url).origin === origin) fonts.add(request.url);
    });
    await contents.loadURL(href);
    await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: "document.fonts.ready.then(() => true)" }]);
    const faces = {};
    for (const url of fonts) {
      const file = await fetch(url, { redirect: "error", signal });
      const type = file.headers.get("content-type")?.split(";")[0];
      if (file.ok && /^font\/(?:woff2?|ttf|otf)$/.test(type)) faces[url] = "data:" + type + ";base64," + Buffer.from(await file.arrayBuffer()).toString("base64");
    }
    const code = "(" + drawPage + ")(" + JSON.stringify(faces) + ")";
    return await contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
  } finally {
    signal.removeEventListener("abort", close);
    close();
    ses.webRequest.onCompleted(null);
    await guard?.close();
    await ses.clearStorageData();
  }
}
