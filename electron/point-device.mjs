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
const text = (value, limit) => typeof value === "string" && value.length <= limit;

function bot(value) {
  if (!value || !["botId", "threadId", "name", "placeholder", "title", "color"].every(key =>
    text(value[key], 256) && value[key]) || !text(value.accent, 7) || !/^#[\da-f]{6}$/i.test(value.accent)) return;
  const { botId, threadId, name, title, placeholder, accent, color, mascotStyle, photo } = value;
  if (!/^[\w-]{1,128}$/.test(botId) || !/^[\w-]{1,96}$/.test(threadId)) return;
  if (!/^[a-z]{1,20}$/.test(color) || (mascotStyle != null &&
    (!text(mascotStyle, 32) || !/^[a-z0-9-]+$/.test(mascotStyle)))) return;
  const labels = { botId, threadId, name, title, placeholder, accent, face: "", profile: { name, color, mascotStyle } };
  if (text(photo, 65536) && /^data:image\/png;base64,[\w+/]+=*$/.test(photo)) {
    const data = Buffer.from(photo.slice(22), "base64");
    if (data.length >= 24 && data.readBigUInt64BE() === 0x89504e470d0a1a0an &&
        data.readUInt32BE(16) === 96 && data.readUInt32BE(20) === 96) labels.photo = photo;
  }
  return labels;
}

function response(value) {
  if (!value) return;
  const { type, sendId, rows, working, needs } = value;
  if ((type === "accepted" || type === "sendError") && text(sendId, 64)) return { type, sendId };
  if (type !== "chat" || !Array.isArray(rows) || rows.length > 512 ||
      (working !== undefined && !text(working, 512)) || ![undefined, "approval", "choice"].includes(needs)) return;
  const chat = { type, rows: [], working, needs };
  let remaining = 1024 * 1024;
  for (const row of rows) {
    if (!row || !text(row.id, 256) || !text(row.text, remaining)) return;
    remaining -= row.text.length;
    const item = { id: row.id, text: row.text };
    if (row.question === true) item.question = true;
    if (row.streaming === true) item.streaming = true;
    if (Number.isSafeInteger(row.whole) && row.whole >= 0) item.whole = row.whole;
    chat.rows.push(item);
  }
  return chat;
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
    previous?.lost?.();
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
    const labels = bot(value);
    if (!labels) return drop();
    if (current) {
      current.labels = labels;
      return;
    }
    const device = {
      win, labels,
      valid: () => current === device && matches(senderFrame),
      send(request) {
        if (device.valid()) senderFrame.send("point-device:ask", request);
      },
    };
    current = device;
  });
  page.ipc.on("point-device:reply", ({ senderFrame }, session, value) => {
    if (!matches(senderFrame) || !current?.valid() || session !== current.session) return;
    const update = response(value);
    if (update) current.reply?.(update);
  });
}
