import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";

/** Check and reread the inode around a replacement. A caller-supplied pin survives the replacement for rollback. */
export function swapNoteFile<T>(
  path: string,
  holds: (current: string) => boolean,
  replace: (pin: string, current: string) => void,
  finish: (pin: string, current: string, late: string) => T,
  keep?: string,
): T | false | null {
  const pin = keep ?? `${path}.${process.pid}.${randomUUID()}.tmp`;
  let replaced = false;
  try {
    linkSync(path, pin);
  } catch {
    return null;
  }
  try {
    const current = readFileSync(pin, "utf8");
    if (!holds(current)) return false;
    replace(pin, current);
    replaced = true;
    return finish(pin, current, readFileSync(pin, "utf8"));
  } finally {
    if (!keep || !replaced) {
      try {
        rmSync(pin, { force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

// Off Windows a rename can land while the old file is still open for writing.
export function appendedLines(before: string, after: string): string | undefined {
  if (after === before) return "";
  if (after.startsWith(before) && (process.platform === "win32" || after.endsWith("\n"))) return after.slice(before.length);
}

/** Appends durably, on a line of its own even when the file's last line has no break. */
export function appendLines(path: string, text: string): void {
  const fd = openSync(path, "a+", 0o600);
  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    const lead = size > 0 && !text.startsWith("\n") && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a ? "\n" : "";
    writeFileSync(fd, `${lead}${text}`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
