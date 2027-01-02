import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, type BigIntStats, type Stats } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, utimes } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { sameName, validName as validFolderName, type BinItem, type FolderEntry, type FolderFound, type FolderNews } from "../shared/folders-pane.ts";
import { setAsideFile, writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { openStream, watchTree } from "./file-watch.ts";
import { json, readBody } from "./http-helpers.ts";
import { sendProjectFile } from "./linked-files.ts";

/** Every route the Folders tab calls under /api/bots/:id/folders/. */
export const FOLDERS_ROUTES = ["list", "search", "tree", "bin", "copy", "move", "rename", "delete", "restore", "live", "raw"] as const;

const STAGE = ".~wink-copy-";
const LIST_CAP = 3000;
const FOUND_CAP = 200;
const TREE_CAP = 2000;
const WALK_CAP = 50_000;
const WALK_MS = 3000;
const COPY_CAP = 20_000;
const NEWS_CAP = 64;

class FolderError extends Error {
  status: number;
  reason: string;
  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

function fail(status: number, code: string): never {
  throw new FolderError(status, code);
}

const fsCode = (e: unknown) => (e instanceof Error && "code" in e ? String(e.code) : "");
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const same = (a: string, b: string) => relative(a, b) === "";
/** Never listed or opened: git's own folder and a copy still on its way in. */
const hidden = (name: string) => sameName(name) === ".git" || name.startsWith(STAGE);

/** The bot folder's real path, and Wink's own data folder unless the bot folder is inside it. */
interface Folder {
  root: string;
  data?: string;
}

const kept = (folder: Folder, real: string) => within(folder.root, real) && !(folder.data && within(folder.data, real));
const listed = (folder: Folder, dir: string, name: string) => !hidden(name) && !(folder.data && within(folder.data, join(dir, name)));

const validName = (name: string) => validFolderName(name, process.platform);

export function pathNames(path: string, platform = process.platform): string[] {
  if (path === "") return [];
  const names = path.split("/");
  if (path.length > 4096 || !names.every((name) => validFolderName(name, platform))) fail(400, "bad path");
  if (names.some(hidden)) fail(403, "outside");
  return names;
}

interface Place {
  abs: string;
  /** Where the path leads, as checked. Writes into the folder go here, so a link changed afterwards cannot redirect them. */
  real: string;
  rel: string;
  names: string[];
}

async function place(folder: Folder, path: string): Promise<Place> {
  const names = pathNames(path);
  const abs = join(folder.root, ...names);
  // A link or junction counts where it leads.
  const real = await realpath(abs).catch(() => fail(404, "missing"));
  if (!kept(folder, real)) fail(403, "outside");
  return { abs, real, rel: names.join("/"), names };
}

const isFolder = async (folder: Folder, path: string) => {
  try {
    return (await stat((await place(folder, path)).abs)).isDirectory();
  } catch {
    return false;
  }
};
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
const taken = async (dir: string) => new Set((await readdir(dir)).map(sameName));

async function entryOf(folder: Folder, abs: string, name: string): Promise<FolderEntry | undefined> {
  let info: Stats | undefined = await lstat(abs).catch(() => undefined);
  if (info?.isSymbolicLink()) {
    const real = await realpath(abs).catch(() => undefined);
    info = real && kept(folder, real) ? await stat(real).catch(() => undefined) : undefined;
  }
  if (!info || !info.isFile() && !info.isDirectory()) return undefined;
  return { name, dir: info.isDirectory(), ...(info.isFile() ? { size: info.size } : {}), modified: Math.floor(info.mtimeMs) };
}

async function inBatches<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let at = 0; at < items.length; at += 64) out.push(...(await Promise.all(items.slice(at, at + 64).map(work))));
  return out;
}

/** One folder level, by stat only: cloud placeholders stay online-only. */
async function list(folder: Folder, path: string) {
  const at = await place(folder, path);
  const names = (await readdir(at.abs).catch((e: unknown) => fail(fsCode(e) === "ENOTDIR" ? 400 : 404, "not a folder"))).filter((name) => listed(folder, at.abs, name));
  const entries = await inBatches(names.slice(0, LIST_CAP), (name) => entryOf(folder, join(at.abs, name), name));
  return { entries: entries.filter((entry): entry is FolderEntry => entry !== undefined), more: names.length > LIST_CAP };
}

/** Tells what changes in the bot folder while the tab is open; null when it is too much to name. */
function live(res: ServerResponse, folder: Folder) {
  if (res.destroyed) return;
  openStream(res);
  res.flushHeaders();
  const names = new Map<string, boolean>();
  let all = false;
  let busy = false;
  const over = () => res.destroyed || res.writableEnded;
  const news = async (): Promise<FolderNews | null> => {
    const batch = [...names];
    names.clear();
    const folders = new Set(batch.flatMap(([name, moved]) => (moved || batch.length > NEWS_CAP ? parentOf(name) : [])));
    const rows = await Promise.all(batch.filter(([name]) => !folders.has(parentOf(name))).map(async ([name]) => {
      const entry = await entryOf(folder, join(folder.root, name), name.split("/").at(-1)!);
      if (!entry) folders.add(parentOf(name));
      return entry ? [{ folder: parentOf(name), entry }] : [];
    }));
    return folders.size > NEWS_CAP ? null : { folders: [...folders], rows: rows.flat() };
  };
  const tell = async () => {
    if (busy) return;
    busy = true;
    while (!over() && (all || names.size)) {
      const said = all ? null : await news();
      if (said === null) {
        all = false;
        names.clear();
      }
      if (!over() && !res.write(`data: ${JSON.stringify(said)}\n\n`)) return void res.once("drain", () => { busy = false; void tell(); });
    }
    busy = false;
  };
  res.once("close", watchTree(folder.root, (name, moved) => {
    if (name === null) all = true;
    else if (name.split("/").some(hidden) || (folder.data && within(folder.data, join(folder.root, name)))) return;
    else names.set(name, moved || names.get(name) === true);
    void tell();
  }, () => res.end()));
}

/** Every name under the bot folder a level at a time, never through a link, git, node_modules or Wink's own data. */
async function* walk(folder: Folder) {
  const queue = [{ rel: "", abs: folder.root }];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const dirents = await readdir(next.abs, { withFileTypes: true }).catch(() => []);
    for (const dirent of dirents) {
      if (!listed(folder, next.abs, dirent.name) || sameName(dirent.name) === "node_modules") continue;
      const abs = join(next.abs, dirent.name);
      const rel = next.rel ? `${next.rel}/${dirent.name}` : dirent.name;
      const dir = dirent.isDirectory() && !(await lstat(abs).catch(() => undefined))?.isSymbolicLink();
      if (dir) queue.push({ rel, abs });
      yield { rel, abs, name: dirent.name, dir };
    }
  }
}

async function search(folder: Folder, query: string, left: () => boolean) {
  const want = sameName(query.trim());
  const results: FolderFound[] = [];
  if (!want) return { results, more: false };
  const until = Date.now() + WALK_MS;
  let seen = 0;
  for await (const item of walk(folder)) {
    if (++seen > WALK_CAP || Date.now() > until || left()) return { results, more: true };
    if (!sameName(item.name).includes(want)) continue;
    if (results.length === FOUND_CAP) return { results, more: true };
    const found = await entryOf(folder, item.abs, item.name);
    if (found) results.push({ ...found, path: item.rel });
  }
  return { results, more: false };
}

/** Every folder Move to... can offer. */
async function tree(folder: Folder) {
  const folders: string[] = [];
  const until = Date.now() + WALK_MS;
  for await (const item of walk(folder)) {
    if (!item.dir) continue;
    if (folders.length === TREE_CAP || Date.now() > until) return { folders, more: true };
    folders.push(item.rel);
  }
  return { folders, more: false };
}

const manifestSchema = z.object({
  name: z.string(),
  dir: z.boolean(),
  dirs: z.array(z.string()).max(COPY_CAP),
  files: z.array(z.object({ path: z.string(), size: z.number().int().min(0), modified: z.number().finite() })).max(COPY_CAP),
});
const validPath = (path: string) => path.split("/").every(validName);

type Reader = ReturnType<typeof reader>;

function reader(req: IncomingMessage) {
  const chunks = req[Symbol.asyncIterator]();
  let held: Buffer = Buffer.alloc(0);
  const more = async () => {
    const next = await chunks.next();
    if (next.done) fail(400, "bad body");
    held = held.length ? Buffer.concat([held, next.value as Buffer]) : next.value as Buffer;
  };
  return {
    async take(bytes: number) {
      while (held.length < bytes) await more();
      const out = held.subarray(0, bytes);
      held = held.subarray(bytes);
      return out;
    },
    async pipe(bytes: number, sink: (chunk: Buffer) => Promise<void>) {
      while (bytes > 0) {
        if (!held.length) await more();
        const part = held.subarray(0, bytes);
        held = held.subarray(part.length);
        bytes -= part.length;
        await sink(part);
      }
    },
    async ended() {
      while (!held.length) {
        const next = await chunks.next();
        if (next.done) return true;
        held = next.value as Buffer;
      }
      return false;
    },
    async drain() {
      try {
        while (!(await chunks.next()).done);
      } catch {
        // the request is already gone
      }
    },
  };
}

const digest = (path: string) => new Promise<string>((done, reject) => {
  const hash = createHash("sha256");
  createReadStream(path).on("error", reject).on("data", (chunk) => hash.update(chunk)).on("end", () => done(hash.digest("hex")));
});

async function receive(body: Reader, bytes: number, target: string) {
  const hash = createHash("sha256");
  const handle = await open(target, "wx");
  try {
    await body.pipe(bytes, async (chunk) => {
      hash.update(chunk);
      await handle.write(chunk);
    });
    await handle.sync();
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/** A drop's bytes, staged beside the destination and put in place with one rename, or nothing at all. */
async function copy(folder: Folder, req: IncomingMessage, url: URL) {
  const body = reader(req);
  try {
    const head = Number(url.searchParams.get("head"));
    if (!Number.isInteger(head) || head < 2 || head > 4_000_000) fail(400, "bad body");
    const dest = await place(folder, url.searchParams.get("path") ?? "");
    if (!(await stat(dest.real)).isDirectory()) fail(400, "not a folder");
    const parsed = manifestSchema.safeParse(parseJson((await body.take(head)).toString("utf8")));
    if (!parsed.success) fail(400, "bad body");
    const { name, dir, dirs, files } = parsed.data;
    if (!validName(name)) fail(400, "invalid");
    if (dir ? !files.every((file) => validPath(file.path)) || !dirs.every(validPath) : files.length !== 1 || files[0]?.path !== "" || dirs.length > 0) fail(400, "bad body");
    const length = req.headers["content-length"];
    if (length !== undefined && Number(length) !== head + files.reduce((sum, file) => sum + file.size, 0)) fail(400, "bad body");
    const free = async () => {
      if ((await taken(dest.real)).has(sameName(name))) fail(409, "exists");
    };
    await free();
    const stage = join(dest.real, `${STAGE}${randomUUID()}`);
    await mkdir(stage);
    try {
      const top = join(stage, name);
      if (dir) for (const path of ["", ...dirs]) await mkdir(join(top, ...path.split("/").filter(Boolean)), { recursive: true });
      for (const file of files) {
        const target = dir ? join(top, ...file.path.split("/")) : top;
        if (dir) await mkdir(dirname(target), { recursive: true });
        const sent = await receive(body, file.size, target);
        await utimes(target, new Date(), new Date(file.modified));
        if ((await digest(target)) !== sent) fail(503, "verify");
      }
      if (!(await body.ended())) fail(400, "bad body");
      await free();
      await rename(top, join(dest.real, name));
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    return { path: [...dest.names, name].join("/") };
  } catch (e) {
    void body.drain();
    throw e;
  }
}

const look = (path: string) => lstat(path, { bigint: true });
const one = (a: BigIntStats, b?: BigIntStats) => a.dev === b?.dev && a.ino === b.ino;

/** Takes a name away if the same file stands at `other`. It goes aside first, so a save that lands on it meanwhile comes back. */
async function drop(path: string, other: string) {
  const aside = join(dirname(path), `${STAGE}${randomUUID()}`);
  await rename(path, aside);
  try {
    const twin = one(await look(aside), await look(other));
    if (twin) await unlink(aside);
    return twin;
  } finally {
    await link(aside, path).then(() => unlink(aside)).catch(() => {});
  }
}

/** Gives a file, folder or link its new place, never over what another program saves there. Where no hard link can hold the name, an empty file does. */
async function settle(from: string, to: string) {
  const source = await look(from);
  // Only Windows puts a folder over a file.
  if (source.isDirectory() && process.platform !== "win32") return rename(from, to);
  const linked = source.isFile() && (await link(from, to).then(() => true, (e: unknown) => {
    if (fsCode(e) === "EXDEV") throw e;
    return fsCode(e) === "EEXIST" && fail(409, "exists");
  }));
  const held = linked ? source : await open(to, "wx").then((handle) => handle.stat({ bigint: true }).finally(() => handle.close()));
  const ours = () => look(to).then((now) => one(held, now) && (linked || now.size === 0n), () => false);
  try {
    if (!(linked && (await drop(from, to))) && !(await ours())) fail(409, "exists");
    if (!linked) await rename(from, to);
  } catch (e) {
    if (await ours()) await (linked ? drop(to, from) : unlink(to)).catch(() => {});
    // A drive that puts no folder over a file loses none to it either.
    if (!source.isFile() && fsCode(e)) return rename(from, to);
    throw e;
  }
}

async function move(folder: Folder, from: string, to: string) {
  const source = await place(folder, from);
  const target = await place(folder, to);
  const name = source.names.at(-1);
  if (name === undefined) fail(400, "root");
  if (!(await stat(target.real)).isDirectory()) fail(400, "not a folder");
  const [sourceReal, targetReal, parentReal] = await Promise.all([realpath(source.abs), target.real, realpath(dirname(source.abs))]);
  if (same(parentReal, targetReal)) fail(409, "same");
  if (within(source.abs, target.abs) || within(sourceReal, targetReal)) fail(409, "inside");
  if ((await taken(target.real)).has(sameName(name))) fail(409, "exists");
  await settle(source.abs, join(target.real, name));
  return { from: source.rel, path: [...target.names, name].join("/") };
}

async function renameTo(folder: Folder, path: string, name: string) {
  const at = await place(folder, path);
  const old = at.names.at(-1);
  if (old === undefined) fail(400, "root");
  if (!validName(name)) fail(400, "invalid");
  const parent = dirname(at.abs);
  if (name !== old) {
    const target = join(parent, name);
    const spelling = sameName(name) === sameName(old);
    if ((await readdir(parent)).some((other) => other === name || (!spelling && sameName(other) === sameName(name)))) fail(409, "exists");
    // On most drives another spelling is the same file, so the name is not free.
    const alias = spelling && one(await look(at.abs), await look(target).catch(() => undefined));
    await (alias ? rename : settle)(at.abs, target);
  }
  return { from: at.rel, path: [...at.names.slice(0, -1), name].join("/") };
}

const keep = (botId: string) => join(DATA_DIR, "folders", botId);
const binRecord = z.object({ id: z.uuid(), root: z.string().optional(), path: z.string(), size: z.number(), modified: z.number(), deleted: z.number() });
type BinRecord = z.infer<typeof binRecord>;

async function loadBin(botId: string): Promise<BinRecord[]> {
  const path = join(keep(botId), "bin.json");
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return [];
  const parsed = binRecord.array().safeParse(parseJson(text));
  if (parsed.success) return parsed.data;
  setAsideFile(path);
  return [];
}

async function saveBin(botId: string, items: BinRecord[]) {
  await mkdir(keep(botId), { recursive: true });
  writeFileAtomic(join(keep(botId), "bin.json"), JSON.stringify(items));
}

/** One rename on the same drive; across drives a copy that is checked before the original goes. */
async function moveFile(from: string, to: string) {
  try {
    return await settle(from, to);
  } catch (e) {
    if (fsCode(e) !== "EXDEV") throw e;
  }
  const info = await stat(from);
  await copyFile(from, to, constants.COPYFILE_EXCL);
  try {
    await utimes(to, info.atimeMs / 1000, info.mtimeMs / 1000);
    const handle = await open(to, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    if ((await digest(from)) !== (await digest(to))) fail(503, "verify");
  } catch (e) {
    await rm(to, { force: true });
    throw e;
  }
  await unlink(from);
}

async function toBin(folder: Folder, botId: string, path: string) {
  const at = await place(folder, path);
  const info = await lstat(at.abs);
  if (!at.names.length || !info.isFile()) fail(400, "not a file");
  const record: BinRecord = { id: randomUUID(), root: folder.root, path: at.rel, size: info.size, modified: Math.floor(info.mtimeMs), deleted: Date.now() };
  await mkdir(join(keep(botId), "bin"), { recursive: true });
  await saveBin(botId, [...(await loadBin(botId)), record]);
  try {
    await moveFile(at.abs, join(keep(botId), "bin", record.id));
  } catch (e) {
    await saveBin(botId, (await loadBin(botId)).filter((item) => item.id !== record.id));
    throw e;
  }
  return { id: record.id };
}

const canRestore = (folder: Folder | null, { root, path }: BinRecord) =>
  folder && (root === undefined || root === folder.root) && isFolder(folder, parentOf(path));

async function binList(folder: Folder | null, botId: string): Promise<BinItem[]> {
  const items: BinItem[] = [];
  for (const record of await loadBin(botId)) {
    if (!(await stat(join(keep(botId), "bin", record.id)).catch(() => undefined))) continue;
    const { root, ...item } = record;
    items.push({ ...item, gone: !(await canRestore(folder, record)) });
  }
  return items.sort((a, b) => b.deleted - a.deleted);
}

async function restore(folder: Folder, botId: string, id: string) {
  const record = (await loadBin(botId)).find((item) => item.id === id);
  if (!record) fail(404, "missing");
  const name = pathNames(record.path).at(-1);
  if (name === undefined) fail(400, "bad path");
  if (!(await canRestore(folder, record))) fail(409, "gone");
  const parent = await place(folder, parentOf(record.path));
  if ((await taken(parent.real)).has(sameName(name))) fail(409, "exists");
  await moveFile(join(keep(botId), "bin", record.id), join(parent.real, name));
  await saveBin(botId, (await loadBin(botId)).filter((item) => item.id !== record.id));
  return { path: record.path };
}

const pinsSchema = z.object({ incoming: z.string().optional() });

async function loadPins(botId: string) {
  const parsed = pinsSchema.safeParse(parseJson(await readFile(join(keep(botId), "pins.json"), "utf8").catch(() => "{}")));
  return parsed.success ? parsed.data : {};
}

async function pinned(folder: Folder, botId: string) {
  const { incoming } = await loadPins(botId);
  return incoming !== undefined && (await isFolder(folder, incoming)) ? incoming : null;
}

/** The pin goes along when its folder, or one it sits in, is renamed or moved here. */
async function follow(botId: string, moved: { from: string; path: string }) {
  const pins = await loadPins(botId);
  const pin = pins.incoming;
  if (pin !== undefined && (pin === moved.from || pin.startsWith(`${moved.from}/`))) {
    writeFileAtomic(join(keep(botId), "pins.json"), JSON.stringify({ ...pins, incoming: moved.path + pin.slice(moved.from.length) }));
  }
  return { path: moved.path };
}

export function createFoldersPane(folderOf: (botId: string) => string | null | undefined) {
  const queues = new Map<string, Promise<unknown>>();
  const queued = <T>(botId: string, work: () => Promise<T>) => {
    const run = (queues.get(botId) ?? Promise.resolve()).then(work, work);
    queues.set(botId, run.catch(() => undefined));
    return run;
  };
  const folderFor = async (botId: string): Promise<Folder | null> => {
    const saved = folderOf(botId);
    if (!saved) return null;
    const root = await realpath(saved).catch(() => undefined);
    if (!root || !(await stat(root)).isDirectory()) fail(404, "no folder");
    const data = await realpath(DATA_DIR).catch(() => resolve(DATA_DIR));
    return { root, ...(within(data, root) ? {} : { data }) };
  };

  return {
    async handle(req: IncomingMessage, res: ServerResponse, botId: string, route: string, url: URL) {
      try {
        const folder = await folderFor(botId);
        const query = (name: string) => url.searchParams.get(name) ?? "";
        if (req.method === "GET" && route === "bin") return json(res, 200, { items: await binList(folder, botId) });
        if (!folder && req.method === "GET") {
          if (route === "list" && !query("path")) return json(res, 200, { entries: [], more: false, pin: null, bin: (await loadBin(botId)).length });
          if (route === "search") return json(res, 200, { results: [], more: false });
          if (route === "tree") return json(res, 200, { folders: [], more: false });
        }
        if (!folder) fail(404, "no folder");
        if (req.method === "GET") {
          if (route === "list") return json(res, 200, { platform: process.platform, ...(await list(folder, query("path"))), pin: await pinned(folder, botId), bin: (await loadBin(botId)).length });
          if (route === "search") return json(res, 200, { platform: process.platform, ...(await search(folder, query("q"), () => res.destroyed)) });
          if (route === "tree") return json(res, 200, await tree(folder));
          if (route === "live") return live(res, folder);
          if (route === "raw") return await sendProjectFile(req, res, (await place(folder, query("path"))).real, folder.root);
        } else if (req.method === "POST") {
          if (route === "copy") return json(res, 201, await queued(botId, () => copy(folder, req, url)));
          const body = z.record(z.string(), z.unknown()).catch({}).parse(await readBody(req, 64_000));
          const text = (key: string) => {
            const value = body[key];
            return typeof value === "string" ? value : fail(400, "bad body");
          };
          if (route === "move") return json(res, 200, await queued(botId, async () => follow(botId, await move(folder, text("from"), text("to")))));
          if (route === "rename") return json(res, 200, await queued(botId, async () => follow(botId, await renameTo(folder, text("path"), text("name")))));
          if (route === "delete") return json(res, 200, await queued(botId, () => toBin(folder, botId, text("path"))));
          if (route === "restore") return json(res, 200, await queued(botId, () => restore(folder, botId, text("id"))));
        }
        req.resume();
        return json(res, 405, { error: "method not allowed" });
      } catch (e) {
        req.resume();
        if (e instanceof FolderError) return json(res, e.status, { error: e.reason });
        const code = fsCode(e);
        if (code === "ENOENT" || code === "ENOTDIR") return json(res, 404, { error: "missing" });
        if (code === "EEXIST") return json(res, 409, { error: "exists" });
        if (code === "EBUSY" || code === "EPERM" || code === "EACCES") return json(res, 423, { error: "busy" });
        if (e instanceof Error && "status" in e && typeof e.status === "number") return json(res, e.status, { error: e.message });
        throw e;
      }
    },
  };
}
