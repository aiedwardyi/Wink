import { app, BrowserWindow, nativeImage, screen, session, shell } from "electron";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { safeExternalUrl } from "./external-open.mjs";
import { cardBounds, cardRoom } from "./point-bounds.mjs";

function faceFile(face) {
  if (/^\/(avatars|notify-icons)\/[\w-]+\.png$/.test(face)) {
    return join(app.isPackaged ? join(process.resourcesPath, "ui") : join(import.meta.dirname, "../public"), face);
  }
  if (/^\/api\/attachments\/[\w-]+\.(png|jpg|gif|webp)$/.test(face)) {
    return join(process.env.OMB_DATA_DIR || join(app.getPath("home"), ".orbit"), face.slice(5));
  }
  return "";
}

const types = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2",
};

// Session handlers outlive the window and must not retain the picture or its owner.
function cardSession(origin) {
  const local = session.fromPartition("point-card", { cache: false });
  local.setPermissionRequestHandler((_page, _permission, allow) => allow(false));
  local.webRequest.onBeforeRequest((details, done) => {
    const request = new URL(details.url);
    done({ cancel: !["data:", "blob:"].includes(request.protocol)
      && (request.origin !== origin || request.pathname.startsWith("/api/")) });
  });
  // Over the network the page waits for a busy server and for Windows to look for a proxy.
  if (app.isPackaged && !local.protocol.isProtocolHandled("http")) {
    local.protocol.handle("http", ({ url }) => {
      const file = join(process.resourcesPath, "ui", new URL(url).pathname);
      return new Response(readFileSync(file), { headers: { "content-type": types[extname(file)] } });
    });
  }
  return local;
}

export function createPointCard({ page, labels, submit, open, close, failed, front }) {
  const url = new URL("/point.html", page.getURL());
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("Local window required");
  const face = faceFile(labels.face);
  const win = new BrowserWindow({
    // FancyZones would move a regular window to the app's last zone when shown.
    type: "toolbar",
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
  let ready = false;
  let shown = false;
  let showing = false;
  let focused = false;
  let placement;
  let box;
  let asked = false;
  const queue = [];
  const gained = () => {
    if (shown) focused = true;
  };
  const lost = () => {
    if (!focused) return;
    focused = false;
    if (!showing) close();
  };
  // Only close after the window owns focus so a focus handoff on open cannot dismiss it.
  win.on("focus", gained);
  win.on("blur", lost);
  function mute() {
    focused = false;
    win.off("focus", gained);
    win.off("blur", lost);
    // The session can keep the last window's IPC emitter after its renderer exits.
    for (const [channel, handler] of listeners) ipc.off(channel, handler);
    ipc.removeHandler("point:grow");
  }
  win.once("closed", () => {
    mute();
    close();
  });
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
    let photo = labels.photo;
    if (face && labels.face.startsWith("/api/")) {
      const image = nativeImage.createFromPath(face);
      if (!image.isEmpty()) photo = image.resize({ width: 96 }).toDataURL();
    }
    view.send("point:init", { ...labels, photo });
    place();
    for (const update of queue.splice(0)) post(update);
  });
  function cut() {
    if (!box) return;
    // The page may not have grown to the window yet, so the cut follows the window, with the page's padding around the box.
    const [right, bottom] = win.getContentSize();
    const width = box.width + 40;
    const height = box.height + 36;
    const gap = Math.max(0, Math.min(placement.shift, bottom - height));
    // Keep the unused transparent part of the animation surface click-through.
    // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- Native window API.
    win.setShape([{ x: placement.right ? right - width : 0, y: placement.above ? bottom - height - gap : gap, width, height }]);
  }
  // The cut is kept in pixels, so a monitor with another scale needs a new one.
  win.on("move", cut);
  function fit(bounds) {
    const room = cardRoom(bounds, placement.above, screen.getDisplayMatching(bounds).workArea);
    placement.shift = room.shift;
    win.setBounds(room.bounds);
    // setBounds pins a fixed window to its size in this scale, which would squeeze it on a monitor with another one.
    win.setMinimumSize(0, 0);
    win.setMaximumSize(0, 0);
  }
  // A dragged box keeps its place, its room is measured again on the screen it now is on.
  win.on("moved", () => {
    if (!box) return;
    const { x, y, width, height } = win.getBounds();
    const gap = Math.max(0, Math.min(placement.shift, height - box.height - 36));
    fit({ x, width, height: box.height + 36, y: placement.above ? y + height - box.height - 36 - gap : y + gap });
    view.send("point:shift", placement.shift);
    cut();
  });
  ipc.handle("point:grow", (event, height) => {
    if (event.senderFrame !== view.mainFrame || event.senderFrame.url !== url.href || !box || !Number.isFinite(height)) return box?.height;
    const next = Math.max(box.height, Math.min(height, win.getContentSize()[1] - 36));
    if (next !== box.height) {
      box = { ...box, height: next };
      cut();
    }
    return next;
  });
  // The question box has no top bar and keeps the menu of Alt + Space.
  win.on("system-context-menu", event => {
    if (asked) event.preventDefault();
  });
  listen("point:size", size => {
    if (!placement || ![size.width, size.height].every(Number.isFinite)) return;
    box = size;
    cut();
    if (!shown) {
      shown = true;
      showing = true;
      try {
        win.show();
        front(win.getNativeWindowHandle());
        win.focus();
      } finally {
        showing = false;
      }
    }
  });
  listen("point:submit", text => {
    asked = true;
    submit(text);
  });
  listen("point:open", () => {
    focused = false;
    open();
  });
  listen("point:close", () => {
    focused = false;
    close();
  });
  void win.loadURL(url.href).catch(() => {
    if (!win.isDestroyed()) failed();
  });
  // Stays on the screen, only pictures leave it out. Remote desktop would lose an open box too, so just for a press.
  function cover(on) {
    if (!win.isDestroyed()) win.setContentProtection(on);
  }
  return {
    face, post, cover,
    spot(row) {
      const pointer = screen.screenToDipPoint(row.spot);
      const { bounds, above, right } = cardBounds(row, pointer);
      // The box keeps its place above the spot, its shadow needs this much more window below.
      if (row.marked && above) bounds.y += 12;
      placement = { above, right, x: pointer.x - bounds.x, height: bounds.height };
      fit(bounds);
      place();
    },
    destroy() {
      if (win.isDestroyed()) return;
      mute();
      const end = () => { if (!win.isDestroyed()) win.destroy(); };
      // Nobody would see the motion, and a dead page would never report its end.
      if (!win.isVisible() || view.isCrashed()) return end();
      cover(true);
      view.once("render-process-gone", end);
      listen("point:left", end);
      view.send("point:leave");
    },
  };
}
