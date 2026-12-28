import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { WebContentsView } from "electron";

let view;
let ready;
const pending = new Map();

// The same centre crop as media-thumbs.worker.ts, before the bytes cross the relay.
async function square(data) {
  const picture = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)]));
  const side = Math.min(picture.width, picture.height);
  const size = Math.min(side, 320);
  const canvas = new OffscreenCanvas(size, size);
  canvas.getContext("2d").drawImage(picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, size, size);
  picture.close();
  const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.8 });
  return blob.arrayBuffer();
}

export async function guestThumb(path) {
  if (!/^[a-zA-Z0-9_-]{24}$/.test(basename(path))) throw new Error("Not a room file");
  const held = pending.get(path);
  if (held) return held;
  if (!view) {
    view = new WebContentsView({ webPreferences: { partition: "guest-thumbs", sandbox: true, nodeIntegration: false, contextIsolation: true } });
    ready = view.webContents.loadURL("about:blank");
  }
  const make = async () => {
    await ready;
    const data = await readFile(path, "base64");
    return Buffer.from(await view.webContents.executeJavaScript(`(${square})("${data}")`));
  };
  const thumb = make();
  pending.set(path, thumb);
  try {
    return await thumb;
  } finally {
    pending.delete(path);
    if (!pending.size) {
      if (!view.webContents.isDestroyed()) view.webContents.close();
      view = undefined;
    }
  }
}
