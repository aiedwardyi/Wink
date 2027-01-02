// Durable, atomic file replace: write to a sibling temp file, fsync it, then
// rename over the target. rename(2) is atomic on the same filesystem, so a
// crash or power loss mid-write can never leave a truncated file behind — a
// reader always sees either the complete old contents or the complete new
// ones. Without this, an interrupted writeFileSync produces half-written JSON
// that fails to parse on next boot and is silently treated as empty state.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fsync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, parse } from "node:path";
import { z } from "zod";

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
export function writeFileAtomic(path: string, data: string | Uint8Array, options: { mode?: number; keep?: string; exclusive?: boolean; followSymlinks?: boolean } = {}): void {
  if (options.followSymlinks && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) path = realpathSync(path);
  replaceFile(path, data, options, true);
}

const staged = new Map<string, { from: string }>();

function readList(path: string) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT" && !existsSync(path)) return;
    throw error;
  }
}

function digest(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

function listVersion(path: string) {
  const bytes = readList(path);
  return basename(path) + ":" + (bytes ? digest(bytes) : "missing");
}

/** A restored list can be older than its pending change but belong to a different history. */
export function stageList(path: string, json: string, commit = false): void {
  const from = staged.get(path)?.from ?? listVersion(path);
  replaceFile(path + ".next", from + " " + digest(json) + "\n" + json, { mode: 0o600 }, false);
  staged.set(path, { from });
  if (commit) commitList(path);
}

function keepApart(path: string) {
  const saved = path + ".bad-" + randomUUID() + ".next";
  renameRetrying(path + ".next", saved);
  console.warn("store: pending changes do not match the saved list, kept at", saved);
}

const rowSchema = z.object({
  id: z.string(), threadId: z.string(), tasks: z.array(z.object({ threadId: z.string() })).optional(),
});
const listSchema = z.array(rowSchema);

export const isListRow = (row: unknown) => rowSchema.safeParse(row).success;

/** Every row of a list that still reads, also of one that was cut off or has a broken row between good ones. */
export function readableRows(json: string): { rows: unknown[]; whole: boolean } {
  try {
    const rows: unknown = JSON.parse(json);
    return Array.isArray(rows) ? { rows, whole: true } : { rows: [], whole: false };
  } catch {}
  const rows: unknown[] = [];
  let depth = 0;
  let start = 0;
  // A bracket inside a text, also one that was cut off, is no bracket of the list.
  for (const { 0: token, index } of json.matchAll(/"(?:[^"\\]|\\.?)*(?:"|$)|[[\]{}]/gs)) {
    if (token === "[" || token === "{") {
      if (++depth === 2) start = index;
    } else if ((token === "]" || token === "}") && --depth === 1) {
      try {
        rows.push(JSON.parse(json.slice(start, index + 1)));
      } catch {}
    }
  }
  return { rows, whole: false };
}

/** Check the IDs before replacing a good list, retaining the rest of each record. */
function parseList(json: string) {
  const rows = JSON.parse(json);
  listSchema.parse(rows);
  return rows;
}

function pendingList(path: string) {
  const data = readList(path + ".next");
  if (!data) return;
  const newline = data.indexOf("\n");
  const from = listVersion(path);
  const json = data.subarray(newline + 1);
  if (newline > 0 && data.toString("utf8", 0, newline) === from + " " + digest(json)) {
    try {
      parseList(json.toString("utf8"));
      return { from, json, data };
    } catch {}
  }
  keepApart(path);
}

/** A pending list is readable even when publishing it or removing its copy fails. */
export function recoverList(path: string, failed: (error: Error) => void): string | undefined {
  staged.delete(path);
  let pending;
  try {
    pending = pendingList(path);
    if (pending) {
      writeList(path, false, pending);
      // Another writer can replace the pending list while the first one is flushing.
      pending = undefined;
      pending = pendingList(path);
      if (pending) failed(new Error(path));
    }
  } catch (error) {
    failed(error instanceof Error ? error : new Error(String(error)));
  }
  return pending?.json.toString("utf8");
}

/** Check again before replacing anything a lock hid at startup. */
export function latestList(path: string): string | undefined {
  staged.delete(path);
  try {
    const pending = pendingList(path);
    if (pending) {
      staged.set(path, { from: pending.from });
      return pending.json.toString("utf8");
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EISDIR" && lstatSync(path + ".next").isDirectory())) throw error;
    keepApart(path);
  }
  return readList(path)?.toString("utf8");
}

function writeList(path: string, background: boolean | "publish", pending = pendingList(path), published?: () => void) {
  if (!pending) {
    staged.delete(path);
    return;
  }
  const save = { from: pending.from };
  staged.set(path, save);
  const tmp = path + "." + randomUUID() + ".tmp";
  const next = path + ".next";
  const current = () => staged.get(path) === save && readList(next)?.equals(pending.data);
  const publish = () => {
    const result = retryingBusy(() => {
      if (!current()) return "superseded";
      if (pending.from !== listVersion(path)) return "restored";
      renameSync(tmp, path);
      return "saved";
    });
    if (result === "restored") keepApart(path);
    if (result === "saved") published?.();
    return result;
  };
  const finish = (result: ReturnType<typeof publish>) => {
    try {
      if (result === "saved" && current()) unlinkSync(next);
    } finally {
      if (staged.get(path) === save) staged.delete(path);
    }
  };
  const discard = () => rmSync(tmp, { force: true });
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, pending.json);
    if (background) {
      // Older versions read only the main list. Publish a deletion before announcing it.
      const result = background === "publish" ? publish() : undefined;
      if (result === "saved") save.from = basename(path) + ":" + digest(pending.json);
      return new Promise<void>((resolve, reject) => fsync(fd, (error) => error ? reject(error) : resolve()))
        .finally(() => closeSync(fd)).then(() => finish(result ?? publish())).finally(discard);
    }
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    discard();
    throw error;
  }
  try {
    closeSync(fd);
    finish(publish());
  } finally {
    discard();
  }
}

export function flushList(path: string, publish = false, published?: () => void): Promise<void> {
  return writeList(path, publish ? "publish" : true, undefined, published) ?? Promise.resolve();
}

export function commitList(path: string): void {
  writeList(path, false);
}

const NO_HARD_LINKS = new Set(["EISDIR", "ENOTSUP", "ENOSYS", "EINVAL", "EPERM"]);

function replaceFile(path: string, data: string | Uint8Array, options: { mode?: number; keep?: string; exclusive?: boolean }, flush: boolean): void {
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
    if (flush) fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (options.exclusive) {
      try {
        linkSync(tmp, path);
      } catch (error) {
        // Windows libuv reports EISDIR when CreateHardLinkW hits exFAT or FAT32.
        if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException)?.code ?? "")) throw error;
        const exclusive = openSync(path, "wx", options.mode);
        try {
          writeFileSync(exclusive, data);
          if (flush) fsyncSync(exclusive);
          closeSync(exclusive);
        } catch (writeError) {
          try { closeSync(exclusive); } catch { /* best-effort cleanup */ }
          try { unlinkSync(path); } catch { /* best-effort cleanup */ }
          throw writeError;
        }
      }
      unlinkSync(tmp);
      return;
    }
    // linked anew for each try: a save that lands while a lock holds the rename back is the file it replaces
    retryingBusy(() => {
      if (options.keep) {
        rmSync(options.keep, { force: true });
        try {
          linkSync(path, options.keep);
        } catch (error) {
          if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException)?.code ?? "")) throw error;
          copyFileSync(path, options.keep);
        }
      }
      try {
        renameSync(tmp, path);
      } catch (error) {
        if (options.keep) rmSync(options.keep, { force: true });
        throw error;
      }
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

const cacheWrites = new Map<string, Promise<void>>();

// A later probe must land last even when the earlier flush takes longer.
export function writeCache(path: string, data: string): Promise<void> {
  const saved = (cacheWrites.get(path) ?? Promise.resolve()).then(async () => {
    await mkdir(dirname(path), { recursive: true });
    const tmp = path + `.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, data, { mode: 0o600, flush: true });
      await rename(tmp, path);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  });
  const done = saved.catch(() => {});
  cacheWrites.set(path, done);
  void done.then(() => { if (cacheWrites.get(path) === done) cacheWrites.delete(path); });
  return saved;
}

/** Copies a file that did not load to `<name>.bad-<time><ext>`, once for the same contents; it stays in place until a save replaces it. */
export function keepDamaged(path: string): void {
  const bytes = readList(path);
  if (!bytes) return;
  const { dir, name, ext } = parse(path);
  const kept = readdirSync(dir).some((file) => file.startsWith(`${name}.bad-`) && file.endsWith(ext) && readFileSync(join(dir, file)).equals(bytes));
  if (!kept) writeFileAtomic(join(dir, `${name}.bad-${Date.now()}${ext}`), bytes, { mode: 0o600 });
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
