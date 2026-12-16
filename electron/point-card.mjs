import { app, BrowserWindow, nativeImage, screen, session, shell } from "electron";
import { join } from "node:path";
import { safeExternalUrl } from "./external-open.mjs";
import { cardBounds } from "./point-bounds.mjs";

function faceFile(face) {
  if (/^\/(avatars|notify-icons)\/[\w-]+\.png$/.test(face)) {
    return join(app.isPackaged ? join(process.resourcesPath, "ui") : join(import.meta.dirname, "../public"), face);
  }
  if (/^\/api\/attachments\/[\w-]+\.(png|jpg|gif|webp)$/.test(face)) {
    return join(process.env.OMB_DATA_DIR || join(app.getPath("home"), ".orbit"), face.slice(5));
  }
  return "";
}

// Session handlers outlive the window and must not retain the picture or its owner.
function cardSession(origin) {
  const local = session.fromPartition("point-card", { cache: false });
  local.setPermissionRequestHandler((_page, _permission, allow) => allow(false));
  local.webRequest.onBeforeRequest((details, done) => {
    const request = new URL(details.url);
    done({ cancel: !["data:", "blob:"].includes(request.protocol)
      && (request.origin !== origin || request.pathname.startsWith("/api/")) });
  });
  return local;
}

export function createPointCard({ page, labels, submit, open, close, failed, front }) {
  const url = new URL("/point.html", page.getURL());
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("Local window required");
  const face = faceFile(labels.face);
  const win = new BrowserWindow({
    show: false, width: 512, height: 420, frame: false, transparent: true, backgroundColor: "#00000000",
    alwaysOnTop: true, skipTaskbar: true, resizable: false, maximizable: false, fullscreenable: false,
    minimizable: false, hasShadow: false, autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, "point-preload.cjs"),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false,
      session: cardSession(url.origin), spellcheck: false,
    },
  });
  const view = win.webContents;
  win.removeMenu();
  view.on("will-navigate", event => event.preventDefault());
  view.on("will-redirect", event => event.preventDefault());
  view.setWindowOpenHandler(({ url }) => {
    const link = safeExternalUrl(url);
    if (link) void shell.openExternal(link);
    return { action: "deny" };
  });
  view.on("render-process-gone", close);
  const ipc = view.ipc;
  const listeners = new Map();
  function mute() {
    // The session can keep the last window's IPC emitter after its renderer exits.
    for (const [channel, handler] of listeners) ipc.off(channel, handler);
  }
  win.once("closed", () => {
    mute();
    close();
  });

  let ready = false;
  let shown = false;
  let placement;
  const queue = [];
  function post(update) {
    if (ready) view.send("point:update", update);
    else queue.push(update);
  }
  function place() {
    if (!ready || !placement) return;
    view.send("point:place", placement);
  }
  function listen(channel, run) {
    const handler = (event, value) => {
      if (event.senderFrame === view.mainFrame && event.senderFrame.url === url.href) run(value);
    };
    listeners.set(channel, handler);
    ipc.on(channel, handler);
  }
  listen("point:ready", () => {
    if (ready) return;
    ready = true;
    let photo;
    if (face && labels.face.startsWith("/api/")) {
      const image = nativeImage.createFromPath(face);
      if (!image.isEmpty()) photo = image.resize({ width: 96 }).toDataURL();
    }
    view.send("point:init", { ...labels, photo });
    place();
    for (const update of queue.splice(0)) post(update);
  });
  listen("point:size", box => {
    if (!placement || ![box.width, box.height].every(Number.isFinite)) return;
    // The page may not have grown to the window yet, so the cut follows the window, with the page's padding around the box.
    const [right, bottom] = win.getContentSize();
    const width = box.width + 40;
    const height = box.height + 36;
    // Keep the unused transparent part of the animation surface click-through.
    // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- Native window API.
    win.setShape([{ x: placement.right ? right - width : 0, y: placement.above ? bottom - height : 0, width, height }]);
    if (!shown) {
      shown = true;
      win.show();
      front(win.getNativeWindowHandle());
      win.focus();
    }
  });
  listen("point:submit", submit);
  listen("point:open", open);
  listen("point:close", close);
  void win.loadURL(url.href).catch(() => {
    if (!win.isDestroyed()) failed();
  });
  return {
    face, post,
    spot(row) {
      const pointer = screen.screenToDipPoint(row.spot);
      const { bounds, above, right } = cardBounds(row, pointer);
      // The box keeps its place above the spot, its shadow needs this much more window below.
      if (above) bounds.y += 12;
      placement = { above, right, x: pointer.x - bounds.x };
      win.setBounds(bounds);
      place();
    },
    destroy() {
      if (win.isDestroyed()) return;
      mute();
      const end = () => { if (!win.isDestroyed()) win.destroy(); };
      // Nobody would see the motion, and a dead page would never report its end.
      if (!win.isVisible() || view.isCrashed()) return end();
      view.once("render-process-gone", end);
      listen("point:left", end);
      view.send("point:leave");
    },
  };
}
