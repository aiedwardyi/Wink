import { join } from "node:path";

let last;

export function pointDevicePreferences(href) {
  return process.platform === "win32" ? {
    preload: join(import.meta.dirname, "point-device-preload.cjs"),
    additionalArguments: ["--point-device=" + href],
  } : {};
}

export function focusLocalPoint() {
  last = undefined;
}

export function currentPointDevice() {
  const device = last?.();
  if (device?.valid()) return device;
}

// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Device pages supply all fields.
const text = (value, limit = Infinity) => typeof value === "string" && value.length <= limit;

function target(value) {
  if (!value || Boolean(value.botId) === Boolean(value.groupId) || ![value.groupId ? "groupId" : "botId", "threadId", "name", "placeholder", "title", "color"].every(key =>
    text(value[key], 256) && value[key]) || !text(value.accent, 7) || !/^#[\da-f]{6}$/i.test(value.accent)) return;
  const { botId, groupId, threadId, name, title, placeholder, accent, color, mascotStyle, photo } = value;
  if (!/^[\w-]{1,128}$/.test(groupId ?? botId) || !/^[\w-]{1,96}$/.test(threadId)) return;
  if (!/^[a-z]{1,20}$/.test(color) || (mascotStyle != null &&
    (!text(mascotStyle, 32) || !/^[a-z0-9-]+$/.test(mascotStyle)))) return;
  const labels = { ...(groupId ? { groupId } : { botId }), threadId, name, title, placeholder, accent, face: "", profile: { name, color, mascotStyle } };
  if (text(photo, 65536) && /^data:image\/png;base64,[\w+/]+=*$/.test(photo)) {
    const data = Buffer.from(photo.slice(22), "base64");
    if (data.length >= 24 && data.readBigUInt64BE() === 0x89504e470d0a1a0an &&
        data.readUInt32BE(16) === 96 && data.readUInt32BE(20) === 96) labels.photo = photo;
  }
  return labels;
}

export function watchPointDevice(win, href) {
  const page = win.webContents;
  let allowed = false;
  let current;
  const read = () => current;
  const matches = frame => allowed && !page.isDestroyed() && frame && frame === page.mainFrame &&
    frame.url === href && page.getURL() === href;
  function drop() {
    const previous = current;
    current = undefined;
    if (previous) for (const request of previous.requests.values()) request.lost();
  }
  function leave() {
    allowed = false;
    drop();
  }
  win.on("focus", () => { last = read; });
  win.once("closed", () => {
    if (last === read) focusLocalPoint();
    leave();
  });
  page.on("render-process-gone", leave);
  page.on("did-start-navigation", ({ isMainFrame, isSameDocument, url }) => {
    if (isMainFrame && (!isSameDocument || url !== href)) leave();
  });
  page.on("did-navigate-in-page", (_event, url, main) => { if (main && url !== href) leave(); });
  page.on("did-navigate", (_event, url, status) => {
    leave();
    allowed = url === href && status === 200;
  });
  page.ipc.on("point-device:target", ({ senderFrame }, value) => {
    if (!matches(senderFrame)) return;
    const labels = target(value);
    if (!labels) {
      if (current) {
        current.labels = undefined;
        for (const request of current.requests.values()) request.lost();
      }
      return;
    }
    if (current) {
      current.labels = labels;
      return;
    }
    const device = {
      labels, requests: new Map(),
      valid: () => current === device && Boolean(device.labels) && matches(senderFrame),
      send(request) {
        if (device.valid()) senderFrame.send("point-device:ask", request);
      },
    };
    current = device;
  });
  page.ipc.on("point-device:reply", ({ senderFrame }, session, value) => {
    if (!matches(senderFrame) || !current?.valid() || !value || !text(value.sendId, 64)) return;
    const request = current.requests.get(session);
    if (!request) return;
    const { type, sendId } = value;
    if (type === "posting" && text(value.text)) request.reply({ type, sendId, text: value.text });
    else if (["accepted", "sendError", "stopped"].includes(type)) request.reply({ type, sendId });
  });
}
