import { existsSync, watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { relative } from "node:path";
import { sameName } from "../shared/folders-pane.ts";

/** Which state of a file somebody has in front of them. */
export const fileMark = (info: { mtimeMs: number; size: number }) => `${Math.round(info.mtimeMs)}-${info.size}`;

export const asksStream = (accept: string | string[] | undefined) => String(accept ?? "").includes("text/event-stream");

export function openStream(res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
  res.socket?.setTimeout(0);
}

/** Names what changes under `root`, joined by "/", and whether it came, went or got another name; null when it was too much to name. One handle on the root alone: on Windows one on a folder inside keeps everybody from renaming the folders above it. */
export function watchTree(root: string, changed: (name: string | null, moved: boolean) => void, lost: () => void): () => void {
  let watcher: FSWatcher | undefined;
  const end = () => { watcher?.close(); watcher = undefined; };
  const lose = () => { if (watcher) { end(); lost(); } };
  try {
    watcher = watch(root, { recursive: true }, (event, name) => {
      // Windows repeats this event without end once the folder is gone.
      if (event === "rename" && !existsSync(root)) return lose();
      if (watcher) changed(name === null ? null : name.toString().replaceAll("\\", "/"), event === "rename");
    });
    watcher.on("error", lose);
  } catch { /* what is open stays as it was read */ }
  return end;
}

/** Tells which state the file is in, at once and after each change; null once it is gone. */
export function streamFile(res: ServerResponse, path: string, root: string): void {
  if (res.destroyed) return;
  openStream(res);
  const own = sameName(relative(root, path).replaceAll("\\", "/"));
  let closed = false;
  let reading = false;
  let again = false;
  let told: string | null | undefined;
  const tell = async () => {
    again = true;
    if (reading) return;
    reading = true;
    while (again && !closed) {
      again = false;
      const mark = await stat(path).then(fileMark, () => null);
      if (closed || mark === told) continue;
      told = mark;
      res.write(`data: ${JSON.stringify(mark)}\n\n`);
    }
    reading = false;
  };
  const stop = watchTree(root, (name) => { if (name === null || `${own}/`.startsWith(`${sameName(name)}/`)) void tell(); }, () => res.end());
  res.once("close", () => {
    closed = true;
    stop();
  });
  void tell();
}
