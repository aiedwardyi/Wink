import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";

// Rebuilt, or never read by Preview: the Drive sync mirror, inspector and
// diagnostic logs, and each engine's own session transcripts and caches.
// Chats, bots, memory, notes, attachments, settings and sign-ins are copied.
const rebuilt = /^(?:google-drive|native|events|diag|cache|caches|logs|decisions\.ndjson(?:\.\d+)?|lookup-log\.jsonl|[^\\/]+\.log)$/i;
const engineRebuilt = /^accounts[\\/][^\\/]+[\\/](?:sessions|projects|file-history|shell-snapshots|session-env|cache|log|logs|tmp|\.tmp|marketplace-cache|(?:state[\\/])?(?:thread_history|logs)_\d+\.sqlite(?:-wal)?)$/i;
// The regular app's own look choices, kept in its browser storage.
const looks = new Set(["skin", "skins-tried", "shape", "reply-style", "model-picker-look", "model-picker-view", "rainbow-box", "terminal-match-profile"].map(id => `omb-${id}`));
const missing = error => {
  if (error.code !== "ENOENT") throw error;
};

async function inventory(root) {
  const files = [];
  async function visit(folder) {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      const file = join(folder, entry.name);
      if (rebuilt.test(file) || engineRebuilt.test(file)) continue;
      if (entry.isDirectory()) await visit(file);
      // Never carry a junction or symlink back to the original profile.
      if (!entry.isFile() || /\.(?:db|sqlite)-shm$/i.test(file)) continue;
      const stat = await lstat(join(root, file)).catch(missing);
      if (stat?.isFile()) files.push(file);
    }
  }
  await visit("");
  return files;
}

function inside(root, file) {
  const path = relative(root, file);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

// Regular Wink keeps firing the copied schedules, wakes and queued runs; the copy only lists them.
function pauseRoutines(file) {
  let paused = false;
  if (Array.isArray(file?.routines)) {
    const kept = file.routines.filter(routine => !routine?.wake);
    paused = kept.length !== file.routines.length;
    for (const routine of kept) {
      if (!routine?.enabled && routine?.nextRunAt == null) continue;
      Object.assign(routine, { enabled: false, nextRunAt: null });
      paused = true;
    }
    file.routines = kept;
  }
  for (const run of Array.isArray(file?.runs) ? file.runs : []) {
    if (run?.status !== "queued") continue;
    Object.assign(run, { status: "cancelled", error: "Routines run in Wink, not Wink Preview", finishedAt: Date.now() });
    paused = true;
  }
  return paused;
}

// Rebase saved working folders, not arbitrary text in notes or messages.
// Never share the live sync destination, backup rotation, phone relay or
// routine schedule with regular Wink.
async function isolateSettings(stage, source, target) {
  for (const name of ["bots.json", "groups.json", "config.json", "accounts.json", "profile-sync.json", "backup.json", "routines.json"]) {
    const file = join(stage, name);
    const text = await readFile(file, "utf8").catch(missing);
    if (!text && name !== "backup.json") continue;
    let settings;
    let changed = false;
    try {
      settings = JSON.parse(text || "{}", (key, value) => {
        if (typeof value !== "string" || !/(?:cwd|dir|path|root|folder|home)$/i.test(key) || !isAbsolute(value)) return value;
        if (!inside(source, value)) return value;
        changed = true;
        return join(target, relative(source, value));
      });
    } catch {
      continue;
    }
    if (name === "profile-sync.json" && settings?.folder) Object.assign(settings, { folder: null, syncChats: false });
    else if (name === "backup.json") settings = { ...settings, dir: join(dirname(target), "backups") };
    else if (name === "config.json" && settings?.phoneRelay?.enabled) settings.phoneRelay = { ...settings.phoneRelay, enabled: false };
    else if (name === "routines.json" ? !pauseRoutines(settings) && !changed : !changed) continue;
    await writeFile(file, JSON.stringify(settings, null, 2));
  }
}

function varint(bytes, at) {
  let value = 0;
  for (let shift = 0; ; shift += 7) {
    const byte = bytes[at.i++];
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return value;
  }
}

function unsnappy(bytes) {
  const at = { i: 0 };
  const out = Buffer.alloc(varint(bytes, at));
  let o = 0;
  while (at.i < bytes.length) {
    const tag = bytes[at.i++];
    let length = tag >> 2;
    if ((tag & 3) === 0) {
      if (length >= 60) {
        length = bytes.readUIntLE(at.i, length - 59);
        at.i += (tag >> 2) - 59;
      }
      o += bytes.copy(out, o, at.i, (at.i += length + 1));
      continue;
    }
    let offset;
    if ((tag & 3) === 1) {
      length = (length & 7) + 4;
      offset = ((tag >> 5) << 8) | bytes[at.i++];
    } else {
      const size = (tag & 3) === 2 ? 2 : 4;
      length += 1;
      offset = bytes.readUIntLE(at.i, size);
      at.i += size;
    }
    for (const end = o + length; o < end; o++) out[o] = out[o - offset];
  }
  return out;
}

function* blockEntries(block) {
  const end = block.length - 4 - 4 * block.readUInt32LE(block.length - 4);
  const at = { i: 0 };
  let key = Buffer.alloc(0);
  while (at.i < end) {
    const shared = varint(block, at);
    const own = varint(block, at);
    const size = varint(block, at);
    key = Buffer.concat([key.subarray(0, shared), block.subarray(at.i, (at.i += own))]);
    yield [key, block.subarray(at.i, (at.i += size))];
  }
}

function readBlock(bytes, handle, at = { i: 0 }) {
  const offset = varint(handle, at);
  const raw = bytes.subarray(offset, offset + varint(handle, at));
  return bytes[offset + raw.length] === 1 ? unsnappy(raw) : raw;
}

// [key, sequence, value or null for a removal] for each record of a leveldb table or log.
function* storageRecords(name, bytes) {
  if (name.endsWith(".ldb")) {
    const footer = { i: bytes.length - 48 };
    varint(bytes, footer);
    varint(bytes, footer);
    for (const [, handle] of blockEntries(readBlock(bytes, bytes, footer))) {
      for (const [key, value] of blockEntries(readBlock(bytes, handle))) {
        const tail = key.readBigUInt64LE(key.length - 8);
        yield [key.subarray(0, -8), tail >> 8n, (tail & 0xffn) === 1n ? value : null];
      }
    }
    return;
  }
  let parts = [];
  for (let block = 0; block < bytes.length; block += 32768) {
    for (let at = block; at + 7 <= Math.min(block + 32768, bytes.length) && bytes[at + 6]; ) {
      const type = bytes[at + 6];
      parts.push(bytes.subarray(at + 7, (at += 7 + bytes.readUInt16LE(at + 4))));
      if (type !== 1 && type !== 4) continue;
      const batch = Buffer.concat(parts);
      parts = [];
      const cursor = { i: 12 };
      const field = () => {
        const size = varint(batch, cursor);
        return batch.subarray(cursor.i, (cursor.i += size));
      };
      for (let n = 0n; n < batch.readUInt32LE(8); n++) {
        const put = batch[cursor.i++] === 1;
        yield [field(), batch.readBigUInt64LE(0) + n, put ? field() : null];
      }
    }
  }
}

// Read-only: the newest saved value of each look choice in the regular app's storage.
async function regularLook(desktop) {
  const folder = join(desktop, "Local Storage", "leveldb");
  const newest = new Map();
  for (const name of await readdir(folder).catch(() => [])) {
    if (!/\.(?:ldb|log)$/.test(name)) continue;
    try {
      for (const [key, sequence, value] of storageRecords(name, await readFile(join(folder, name)))) {
        const [origin, id] = key.toString("latin1").split("\0\x01");
        if (!/^_http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !looks.has(id) || newest.get(id)?.sequence > sequence) continue;
        newest.set(id, { sequence, value });
      }
    } catch {
      // A file being compacted away, or one this reader cannot parse, carries nothing.
    }
  }
  const choices = {};
  for (const [id, { value }] of newest) {
    if (value?.length) choices[id] = value.subarray(1).toString(value[0] === 1 ? "latin1" : "utf16le");
  }
  return choices;
}

/** Copies the regular profile once and answers the look choices to carry into the first window. */
export async function seedPreview(home, userData) {
  const source = join(home, ".orbit");
  const target = join(userData, "data");
  const marker = join(userData, "preview-initialized");
  if (inside(source, userData)) throw new Error("Overlapping profiles");
  if (await lstat(marker).catch(missing)) return {};
  const choices = await regularLook(join(dirname(userData), "orbit-desktop"));
  const existing = await lstat(target).catch(missing);
  if (existing && !existing.isDirectory()) throw new Error("Invalid preview folder");
  if (existing && (await readdir(target)).length) {
    await writeFile(marker, "");
    return choices;
  }
  const stage = await mkdtemp(join(userData, "preview-copy-"));
  try {
    const regular = await lstat(source).catch(missing);
    if (regular?.isDirectory()) {
      for (const file of await inventory(source)) {
        const output = join(stage, file);
        await mkdir(dirname(output), { recursive: true });
        // Read bytes with normal sharing, including SQLite WAL files. Opening
        // the source as a database would take locks and could create sidecars.
        try {
          await pipeline(createReadStream(join(source, file)), createWriteStream(output, { flags: "wx" }));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          await rm(output, { force: true });
        }
      }
    }
    await isolateSettings(stage, source, target);
    if (existing) await rmdir(target);
    await rename(stage, target);
    await writeFile(marker, "");
    return choices;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
