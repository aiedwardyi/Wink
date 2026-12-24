// Durable, atomic file replace: write to a sibling temp file, fsync it, then
// rename over the target. rename(2) is atomic on the same filesystem, so a
// crash or power loss mid-write can never leave a truncated file behind — a
// reader always sees either the complete old contents or the complete new
// ones. Without this, an interrupted writeFileSync produces half-written JSON
// that fails to parse on next boot and is silently treated as empty state.
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { z } from "zod";

/** renameSync, retried a few times while a brief Windows lock holds either file. */
export function renameRetrying(from: string, to: string): void {
  retryingBusy(() => renameSync(from, to));
}

/** Runs file work again while a brief Windows lock answers EPERM or EBUSY: six tries over 375 ms, then the last error. */
export function retryingBusy<T>(work: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return work();
    } catch (e) {
      if (!(e instanceof Error && "code" in e && (e.code === "EPERM" || e.code === "EBUSY")) || attempt === 5) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}

/** keep: the file this replaces stays there, linked just before the rename, so the caller can see a save that landed in it; none to replace throws. */
export function writeFileAtomic(path: string, data: string | Uint8Array, options: { mode?: number; keep?: string } = {}): void {
  // The file fits, but adding the temporary suffix can exceed the filesystem's component size.
  const suffix = `.${process.pid}.${randomUUID()}.tmp`;
  const tmp = Buffer.byteLength(basename(path) + suffix) > 255 ? join(dirname(path), suffix) : path + suffix;
  let fd: number | null = null;
  try {
    // Apply sensitive-file permissions to the temporary inode itself. The
    // final rename preserves them and never leaves a broader-permission
    // config file visible between the write and a later chmod.
    fd = openSync(tmp, "w", options.mode);
    writeFileSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    // linked anew for each try: a save that lands while a lock holds the rename back is the file it replaces
    retryingBusy(() => {
      if (options.keep) {
        rmSync(options.keep, { force: true });
        linkSync(path, options.keep);
      }
      renameSync(tmp, path);
    });
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* best-effort cleanup */
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* best-effort cleanup */
    }
    throw e;
  }
}

/** Moves a file that did not load to `<name>.bad-<time><ext>`, so the next save cannot write over it. */
export function setAsideFile(path: string): void {
  const ext = extname(path);
  try {
    renameSync(path, `${path.slice(0, path.length - ext.length)}.bad-${Date.now()}${ext}`);
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
  }
}

/** What `schema` makes of a JSON file: `none` without one, and after a damaged one is put aside. A file that cannot be read now throws, since the next save would write over it. */
export function readJsonFile<T>(path: string, schema: z.ZodType<T>, none: T): T {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return none;
    throw e;
  }
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    setAsideFile(path);
    return none;
  }
}
