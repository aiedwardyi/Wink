import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";

// Rebuilt, or never read by Preview: the Drive sync mirror, inspector and
// diagnostic logs, and each engine's own session transcripts and caches.
// Chats, bots, memory, notes, attachments, settings and sign-ins are copied.
const rebuilt = /^(?:google-drive|native|events|diag|cache|caches|logs|decisions\.ndjson(?:\.\d+)?|lookup-log\.jsonl|[^\\/]+\.log)$/i;
const engineRebuilt = /^accounts[\\/][^\\/]+[\\/](?:sessions|projects|file-history|shell-snapshots|session-env|cache|log|logs|tmp|\.tmp|marketplace-cache|(?:state[\\/])?(?:thread_history|logs)_\d+\.sqlite(?:-wal)?)$/i;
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

export async function seedPreview(home, userData) {
  const source = join(home, ".orbit");
  const target = join(userData, "data");
  const marker = join(userData, "preview-initialized");
  if (inside(source, userData)) throw new Error("Overlapping profiles");
  if (await lstat(marker).catch(missing)) return;
  const existing = await lstat(target).catch(missing);
  if (existing && !existing.isDirectory()) throw new Error("Invalid preview folder");
  if (existing && (await readdir(target)).length) {
    await writeFile(marker, "");
    return;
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
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
