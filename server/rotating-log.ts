import { appendFileSync, closeSync, fstatSync, openSync, renameSync, statSync, unlinkSync } from "node:fs";

export const LOG_MAX_BYTES = 256 * 1024 * 1024;

/** Logs a streamed reply is writing, by file: opening and closing one for every piece took most of the server's time. */
const held = new Map<string, number | undefined>();

function closeHeld(file: string): void {
  const fd = held.get(file);
  if (fd === undefined) return;
  held.set(file, undefined);
  try { closeSync(fd); } catch {}
}

/** Keeps `file` open from its next line until releaseLog. Every line still reaches the system as it is written. */
export function holdLog(file: string): void {
  if (!held.has(file)) held.set(file, undefined);
}

export function releaseLog(file: string): void {
  closeHeld(file);
  held.delete(file);
}

function rotateFull(file: string, maxBytes: number): void {
  try {
    if (statSync(file).size >= maxBytes) renameSync(file, `${file}.1`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function appendRotatingLog(file: string, text: string, maxBytes = LOG_MAX_BYTES): void {
  let fd = held.get(file);
  try {
    if (fd !== undefined) {
      const { nlink, size } = fstatSync(fd);
      if (nlink > 0 && size < maxBytes) return appendFileSync(fd, text);
      // deleted or full: the line goes to a fresh file
      closeHeld(file);
    }
    rotateFull(file, maxBytes);
    if (!held.has(file)) return appendFileSync(file, text, { mode: 0o600 });
    fd = openSync(file, "a", 0o600);
    held.set(file, fd);
    appendFileSync(fd, text);
  } catch (error) {
    closeHeld(file);
    throw error;
  }
}

export function removeRotatingLog(file: string): void {
  releaseLog(file);
  for (const target of [file, `${file}.1`]) {
    try { unlinkSync(target); } catch {}
  }
}
