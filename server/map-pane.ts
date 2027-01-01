import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, watch, type FSWatcher } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream";
import type { MapFile, MapSnapshot, MapWorker } from "../shared/map-pane.ts";
import { json } from "./http-helpers.ts";
import { latestMapFile, mapCommitBlob, mapCommitDiff, mapCommitFiles, mapFileDiff, mapFiles, mapFork, mapGit, mapHead, mapRepoFiles, mapTrunkFork, mapWalkFiles } from "./map-git.ts";
import type { Message, Store } from "./store.ts";
import { DATA_DIR } from "./config.ts";
import { terminalSnapshotResponse, type TerminalBridgeAccess } from "./terminal-snapshot.ts";
import { paneLines, type PaneLine } from "../shared/pane-note.ts";
import { isNoteRow, pathPlaces, rowKind } from "../shared/path-rows.ts";
import { z } from "zod";
import { asksStream, fileMark, streamFile } from "./file-watch.ts";
import { watchMapPanes } from "./map-events.ts";
import { createMapFlow, type MapGh } from "./map-pr.ts";
import { createMapPrs } from "./map-prs.ts";
import { mapBotSelf, mapGitRefs } from "./map-bot-self.ts";
import { coldLoad, coldPaneReason, coldSendIds, coldWriteRows } from "./cold-thread.ts";
import { paneKey, storedHead, threadEdits } from "./message-db.ts";
import { mediaType } from "./linked-files.ts";

/** Every read Code makes under /api/bots/:id/map/, so the router reaches each one. */
export const MAP_ROUTES = ["live", "file", "repo", "flow", "prs", "commit", "raw"] as const;

const paneSchema = z.object({ sessionId: z.string(), cwd: z.string(), label: z.string().nullable().optional(), baseHead: z.string().nullable().optional(), host: z.string().nullable().optional(), main: z.boolean().optional(), exited: z.boolean().optional() });

export interface MapPaneRecord {
  sessionId: string;
  cwd: string;
  label?: string | null;
  baseHead?: string | null;
  host?: string | null;
  main?: boolean;
  exited?: boolean;
  /** The bot itself: the files its own turns wrote here, relative to cwd. */
  self?: string[];
}

interface WatchedPane {
  pane: MapPaneRecord;
  root: string;
  base: string | null;
  fork?: string;
  worker: MapWorker & { gitMissing?: boolean };
  watcher?: FSWatcher;
  refs?: FSWatcher;
  timer?: NodeJS.Timeout;
  running: boolean;
  dirty: boolean;
  /** What the watcher named since the last read. */
  named?: Set<string>;
  /** Only git refs moved since the last read. */
  refsOnly?: boolean;
  /** The launch commit its line ranges stand on. */
  common?: string;
  /** What Code shows until this one is read: the row it last saw, or only its name. */
  before?: WatchedPane;
}

interface PassNotes { threadId?: string; reason?: ReturnType<typeof passReasons> }
type Seen = PaneLine & { order: number };
const labels = new WeakMap<Message[], { edits: number; count: number; kept: Map<string, Seen[]> }>();

function passReasons(messages: Message[], threadId: string) {
  const notes = pathPlaces(messages, isNoteRow);
  const edits = threadEdits(threadId);
  let read = labels.get(messages);
  if (!read || read.edits !== edits || read.count > notes.length) {
    labels.set(messages, read = { edits, count: 0, kept: new Map() });
  }
  const { kept, count } = read;
  const added = new Map<string, Seen[]>();
  for (let order = notes.length - 1; order >= count; order--) {
    const row = messages[notes[order]];
    if (!row.text) continue;
    const key = row.text.slice(0, row.text.indexOf("]") + 1);
    const pane = added.get(key) ?? [];
    // A later note can hide this one at every edit time, even before we parse its body.
    if ((pane.at(-1)?.at ?? -Infinity) >= row.at) continue;
    for (const line of paneLines([row], -Infinity)) {
      pane.push({ ...line, order });
      added.set(key, pane);
    }
  }
  for (const [key, lines] of added) {
    const older = kept.get(key)?.filter(line => line.at > lines.at(-1)!.at);
    kept.set(key, older?.length ? lines.concat(older) : lines);
  }
  read.count = notes.length;
  return (sessionId: string, editedAt: number) => {
    // A short pane id can match alongside a full one. Stored order wins even when clocks disagree.
    let first: Seen | undefined;
    for (let i = 1; i <= 8; i++) {
      const match = kept.get(paneKey(sessionId.slice(0, i)))?.find(line => line.at >= editedAt);
      if (match && (!first || match.order > first.order)) first = match;
    }
    return first?.line;
  };
}

export interface MapPaneDeps {
  /** threadId is the task that asks; without one it is the bot's open task. */
  panes(botId: string, threadId?: string): Promise<MapPaneRecord[]>;
  /** The bot's own rows, apart because its chat can take longer than the helpers' names. */
  own?(botId: string, threadId?: string): Promise<MapPaneRecord[]>;
  reason?(botId: string, pane: MapPaneRecord, editedAt: number, threadId?: string, notes?: PassNotes): Promise<string | undefined> | string | undefined;
  subscribe(botId: string, listener: () => void, disconnected?: () => void, threadId?: string): () => void;
  gh?: MapGh;
  /** Where the last Git rows per checkout are kept across restarts. */
  flows?: string;
  /** The same for the last list of open pull requests per project. */
  prs?: string;
  folder?(botId: string, threadId?: string): string | null | undefined;
}

// The bot's own row lasts while a file it wrote is still unshipped there: uncommitted, unpushed or on an unmerged branch.
const shown = ({ pane, worker }: WatchedPane) => !pane.self || (!worker.error && worker.files.length > 0);
const sameWrites = (a: MapPaneRecord, b: MapPaneRecord) => a.self?.join("\0") === b.self?.join("\0");

export function createMapPane(deps: MapPaneDeps) {
  const fallback = new Map<string, string | null>();
  const readers = new Map<string, Set<Map<string, WatchedPane>>>();
  // The workers each bot's Map last saw, so a reopen paints before git has read them again.
  const known = new Map<string, Map<string, WatchedPane>>();
  const lists = new Map<string, { revision: string; paths: string[] }>();
  const flows = createMapFlow(deps.gh, deps.flows);
  const prs = createMapPrs(deps.gh, deps.prs);

  function live(res: ServerResponse, botId: string, threadId?: string) {
    const panes = new Map<string, WatchedPane>();
    const botReaders = readers.get(botId) ?? new Set();
    botReaders.add(panes);
    readers.set(botId, botReaders);
    let closed = false;
    let syncing = false;
    let syncAgain = false;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    res.socket?.setTimeout(0);
    let resend = true;
    let opening = false;
    /** Whether the bot's own row is known: there, or none. */
    let told = true;
    const rows = () => [...panes.values()].map(record => record.before ?? record);
    const common = () => [...panes.values()].find(value => value.base)?.base ?? undefined;
    const send = (error = false) => {
      if (closed) return;
      resend = error;
      const folder = deps.folder?.(botId, threadId);
      const snapshot: MapSnapshot = { workers: rows().filter(shown).map(value => value.worker), ...folder && { folder }, ...opening && (!told || rows().some(({ worker }) => worker.reading)) && { reading: true } };
      if (error) snapshot.error = true;
      else {
        // A row still being read keeps its last record: a file tab opened from it goes on.
        const last = known.get(botId);
        known.set(botId, new Map(rows().flatMap(record => {
          const kept = record.worker.reading ? last?.get(record.pane.sessionId) : record;
          return kept ? [[record.pane.sessionId, kept] as const] : [];
        })));
        const roots = new Set([...known.values()].flatMap(seen => [...seen.values()].map(record => record.root)));
        for (const root of lists.keys()) if (!roots.has(root)) lists.delete(root);
      }
      write(snapshot);
    };
    let sent = "";
    const write = (snapshot: MapSnapshot) => {
      const text = JSON.stringify(snapshot);
      if (text === sent) return;
      sent = text;
      res.write(`data: ${text}\n\n`);
      if (res.writableLength > 1024 * 1024) res.destroy();
    };
    const refresh = async (record: WatchedPane, quiet = false, refsOnly = false) => {
      if (closed || !record.watcher || panes.get(record.pane.sessionId) !== record) return;
      if (record.running || (opening && !quiet)) { record.dirty = true; return; }
      record.running = true;
      try {
        if (!record.base) {
          // A folder that becomes a repo later turns to git here; until then Map lists the folder again on each edit.
          const base = existsSync(resolve(record.pane.cwd, ".git")) ? await mapHead(record.pane.cwd) : null;
          if (closed || !record.watcher) return;
          if (!base) { record.worker = { ...record.worker, editedAt: Date.now(), repoRevision: randomUUID() }; if (!quiet) send(); return; }
          record.root = (await mapGit(record.pane.cwd, ["rev-parse", "--show-toplevel"])).trim();
          record.base = base;
          fallback.set(`${botId}:${record.pane.sessionId}`, base);
          record.worker = { ...record.worker, git: true, gitMissing: undefined };
        }
        const { pane } = record;
        const fork = pane.self ? await mapTrunkFork(record.root) ?? record.base : await mapFork(record.root, record.base);
        // A helper's commits and fetches change its diffs only when the commit they are compared against moves.
        if (refsOnly && fork === record.fork) return;
        record.common = common();
        const { files, more, repoRevision } = await mapFiles(record.root, fork, record.common, pane.self);
        if (closed || !record.watcher) return;
        const revision = randomUUID();
        const newest = await latestMapFile(record.root, files, fork, revision);
        // Windows names a file that was only read, too: it was edited now if its stamp moved, else the last edit stands.
        const { worker: last, fork: since } = record.before ?? record;
        const stamps = new Map((fork === since ? last.files : files).map(file => [file.path, file.stamp]));
        const moved = (file: MapFile) => stamps.get(file.path) !== file.stamp;
        const named = files.filter(file => record.named?.has(file.path));
        const edited = named.find(moved);
        const stands = (named.length || record.before) && last.editedAt > newest.at && files.some(file => file.path === last.path && !moved(file));
        const latest = edited ? { path: edited.path, at: Date.now() } : stands ? { path: last.path, at: last.editedAt } : newest;
        // An unmoved one may have changed after this read.
        record.named = new Set(named.filter(file => !moved(file)).map(file => file.path));
        const reason = await deps.reason?.(botId, pane, latest.at, threadId);
        if (closed || !record.watcher || record.pane !== pane) return;
        record.fork = fork;
        record.worker = { ...record.worker, files, more: more || undefined, error: undefined, revision, repoRevision, editedAt: latest.at, path: latest.path, reason };
        if (!quiet) send();
      } catch {
        const failed = record.worker.error;
        if (record.worker.gitMissing) record.worker = { ...record.worker, repoRevision: randomUUID() };
        else record.worker = { ...record.worker, error: true };
        if (!quiet && (!failed || record.worker.gitMissing)) send();
      } finally {
        record.running = false;
        if (record.dirty && !closed) { record.dirty = false; schedule(record); }
      }
    };
    const schedule = (record: WatchedPane, path?: string, refs = false) => {
      if (closed) return;
      if (path) (record.named ??= new Set()).add(path);
      record.refsOnly = refs && record.refsOnly !== false;
      clearTimeout(record.timer);
      record.timer = setTimeout(() => {
        const { refsOnly } = record;
        record.timer = record.refsOnly = undefined;
        void refresh(record, false, refsOnly);
      }, 65);
    };
    // The bot's row is measured against the trunk, so its commits, pushes and checkouts change it with no file edit.
    const scheduleRefs = (record: WatchedPane) => schedule(record, undefined, !record.pane.self);
    const remove = (record: WatchedPane) => { record.watcher?.close(); record.refs?.close(); clearTimeout(record.timer); };
    const fail = (record: WatchedPane) => {
      remove(record);
      record.watcher = undefined;
      record.worker = { ...record.worker, error: true };
    };
    const sync = async () => {
      if (closed) return;
      if (syncing) { syncAgain = true; return; }
      syncing = true;
      try {
        const last = known.get(botId);
        const first = !panes.size;
        const helpers = (await deps.panes(botId, threadId)).filter(pane => !pane.main && !pane.exited);
        if (closed) return;
        const own = deps.own?.(botId, threadId);
        // The bot's own row comes after the names, unless it stands there already.
        const later = first && ![...last?.values() ?? []].some(({ pane }) => pane.self);
        const live = later ? helpers : [...helpers, ...await own ?? []];
        if (closed) return;
        const ids = new Set(live.map(pane => pane.sessionId));
        let changed = resend;
        for (const [id, record] of panes) if (!ids.has(id)) { remove(record); panes.delete(id); fallback.delete(`${botId}:${id}`); changed = true; }
        const fresh: MapPaneRecord[] = [];
        const notes: PassNotes = {};
        for (const pane of live) {
          const existing = panes.get(pane.sessionId);
          if (!existing) { fresh.push(pane); continue; }
          // The filesystem event may have arrived before its write record.
          if (!sameWrites(pane, existing.pane)) {
            existing.pane = pane;
            await refresh(existing, true);
            changed = true;
            continue;
          }
          const { editedAt } = existing.worker;
          const reason = await deps.reason?.(botId, existing.pane, editedAt, threadId, notes);
          // a refresh during the read moved the edit time and set its own reason
          if (existing.worker.editedAt === editedAt && reason !== existing.worker.reason) { existing.worker = { ...existing.worker, reason }; changed = true; }
        }
        const count = panes.size;
        const add = (found: MapPaneRecord[]) => found.map(pane => {
          const worker: MapWorker = { id: pane.sessionId, nick: pane.label?.split("|")[0].trim() || pane.sessionId.slice(0, 8), git: false, files: [], editedAt: 0 };
          const record: WatchedPane = { pane, root: "", base: null, running: false, dirty: false, worker };
          // A remote pane's folder is on its host: the path here is only where its ssh runs.
          if (!pane.host) {
            const seen = last?.get(pane.sessionId);
            // Two tasks in the same checkout share a row id, but may have different writes.
            record.before = seen && sameWrites(pane, seen.pane) ? seen : { ...record, worker: { ...worker, reading: true } };
            record.base = pane.baseHead && /^[a-f0-9]{40,64}$/.test(pane.baseHead) ? pane.baseHead : fallback.get(`${botId}:${pane.sessionId}`) ?? null;
          }
          panes.set(pane.sessionId, record);
          return record;
        });
        const read = async (record: WatchedPane) => {
          const { pane } = record;
          if (closed || !record.before) return;
          try {
            // Only a found base is kept: a folder can become a repo while Map is closed.
            if (!record.base) { record.base = await mapHead(pane.cwd); if (record.base) fallback.set(`${botId}:${pane.sessionId}`, record.base); }
            record.root = record.base ? (await mapGit(pane.cwd, ["rev-parse", "--show-toplevel"])).trim() : pane.cwd;
            record.worker = { ...record.worker, git: record.base !== null };
          } catch (error) {
            const gitMissing = error instanceof Error && "code" in error && error.code === "ENOENT";
            if (gitMissing) record.root = pane.cwd;
            record.base = null;
            record.worker = { ...record.worker, error: true, gitMissing };
          }
          if (!closed && record.root) try {
            record.watcher = watch(record.root, { recursive: true }, (event, name) => {
              // Windows repeats this event without end once the folder is gone.
              if (event === "rename" && !existsSync(record.root)) { fail(record); return send(); }
              if (!name) return schedule(record);
              const path = name.toString().replaceAll("\\", "/");
              if (record.base && /^\.git\/(HEAD|packed-refs|refs\/)/.test(path)) return scheduleRefs(record);
              // A folder without git yet still hears its .git: that is how it becomes a repo.
              if (path.split("/").some(part => (part === ".git" && record.base) || part === "node_modules")) return;
              schedule(record, path);
            });
            record.watcher.on("error", () => { fail(record); send(); });
            const refs = record.base ? mapGitRefs(record.root) : null;
            if (refs) {
              record.refs = watch(refs.dir, { recursive: true }, (_event, name) => { if (name && refs.match(name.toString().replaceAll("\\", "/"))) scheduleRefs(record); });
              record.refs.on("error", () => { fail(record); send(); });
            }
          } catch { fail(record); }
          if (record.base) await refresh(record, true);
          record.before = undefined;
          // A slow line gets the rows with the next snapshot instead of a pile of them.
          if (opening && !res.writableLength) send();
        };
        // Two at a time, as git runs, so the helper Code opens on is whole before the others start.
        const readAll = async (records: WatchedPane[]) => {
          const next = records.sort((a, b) => (b.before?.worker.editedAt ?? 0) - (a.before?.worker.editedAt ?? 0)).values();
          await Promise.all([0, 1].map(async () => { for (const record of next) await read(record); }));
        };
        const records = add(fresh);
        opening = first && rows().some(shown);
        told = !later || !own;
        if (opening) send();
        const [, mine] = await Promise.allSettled([readAll(records), later && own?.then(found => {
          told = true;
          const reads = readAll(add(found));
          if (opening) send();
          return reads;
        })]);
        // A launch commit only git could tell may stand before the one the others were compared on.
        if (first) await Promise.all([...panes.values()].filter(record => record.fork && record.common !== common()).map(record => refresh(record, true)));
        opening = false;
        if (mine.status === "rejected") throw mine.reason;
        if (changed || panes.size > count) send();
      } catch { opening = false; send(true); }
      finally {
        syncing = false;
        for (const record of panes.values()) if (record.dirty && !record.running) { record.dirty = false; schedule(record); }
        if (syncAgain && !closed) { syncAgain = false; void sync(); }
      }
    };
    const unsubscribe = deps.subscribe(botId, () => { void sync(); }, () => res.end(), threadId);
    res.once("close", () => {
      closed = true;
      unsubscribe();
      for (const record of panes.values()) remove(record);
      botReaders.delete(panes);
      if (!botReaders.size) readers.delete(botId);
    });
    void sync();
  }

  async function handle(req: IncomingMessage, res: ServerResponse, botId: string, route: string, url: URL) {
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    const threadId = url.searchParams.get("thread") ?? undefined;
    if (route === "live") return live(res, botId, threadId);
    const sessionId = url.searchParams.get("worker") ?? "";
    const path = url.searchParams.get("path") ?? "";
    if (route === "raw") {
      // A file tab reads after Code's stream has closed, so it looks past the open readers.
      const owner = known.get(botId)?.get(sessionId);
      const sha = url.searchParams.get("sha");
      try {
        if (!owner) throw new Error("no worker");
        if (sha !== null) {
          const inside = relative(owner.root, resolve(owner.root, path));
          if (!owner.base || !/^[0-9a-f]{7,40}$/i.test(sha) || !path || inside.startsWith("..") || isAbsolute(inside)) throw new Error("not served");
          const blob = await mapCommitBlob(owner.root, sha, inside.replaceAll("\\", "/"));
          const media = mediaType(path);
          res.writeHead(200, {
            "content-type": media === "application/pdf" || media?.startsWith("image/") ? media : "text/plain; charset=utf-8",
            "content-length": blob.length, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox",
          });
          return void res.end(blob);
        }
        const root = await realpath(owner.root);
        const real = await realpath(resolve(root, path));
        const inside = relative(root, real);
        if (!path || inside.startsWith("..") || isAbsolute(inside) || inside.split(/[\\/]/)[0]!.toLowerCase() === ".git") throw new Error("not served");
        const info = await stat(real);
        if (!info.isFile()) throw new Error("not served");
        if (res.destroyed) return;
        if (asksStream(req.headers.accept)) return streamFile(res, real, root);
        const media = mediaType(real);
        res.writeHead(200, {
          "content-type": media === "application/pdf" || media?.startsWith("image/") ? media : "text/plain; charset=utf-8",
          "content-length": info.size, "x-file-mark": fileMark(info), "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox",
        });
        // A bare pipe keeps the file open once the viewer leaves.
        return void pipeline(createReadStream(real), res, (error) => { if (error) res.destroy(); });
      } catch (error) {
        if (owner && error instanceof Error && "code" in error && error.code === "ENOENT") res.setHeader("x-file-gone", "1");
        return json(res, 404, { error: "No such file" });
      }
    }
    const open = readers.get(botId);
    // What Map was last sent, not a worker still in its first read: a reopen shows the last snapshot until its own read is done.
    const record = open && (known.get(botId)?.get(sessionId) ?? [...open].map(panes => panes.get(sessionId)).find(seen => seen && !seen.before));
    if (route === "repo") {
      if (!record) return json(res, 404, { error: "No such worker" });
      const { root } = record;
      const revision = record.base && !record.pane.self && record.worker.repoRevision;
      const last = lists.get(root);
      if (revision && last?.revision === revision) return json(res, 200, { name: basename(root), paths: last.paths });
      try {
        const list = record.base ? { paths: await mapRepoFiles(root) } : root ? await mapWalkFiles(root) : { paths: [] };
        if (revision) lists.set(root, { revision, paths: list.paths });
        return json(res, 200, { name: basename(root), ...list });
      } catch { return json(res, 503, { error: "Could not list the files" }); }
    }
    if (route === "flow") {
      if (!record?.base) return json(res, 404, { error: "No such worker" });
      if (url.searchParams.get("cached") === "1") return json(res, 200, await flows.last(record.root, record.fork ?? record.base));
      try { return json(res, 200, await flows.flow(record.root, record.fork ?? record.base)); }
      catch { return json(res, 503, { error: "Could not read git" }); }
    }
    if (route === "prs") {
      const folder = deps.folder?.(botId, threadId);
      const helpers = [...open ?? []].flatMap(panes => [...panes.values()]).filter(({ pane }) => !pane.self);
      const roots = [record?.root, folder, ...helpers.map(({ root }) => root)].flatMap(root => root || []);
      const list = await (url.searchParams.get("cached") === "1" ? prs.last(roots) : prs.read(roots));
      const away = list && record?.pane.self && (!folder || resolve(folder) !== resolve(record.root)) && (await prs.project(folder ? [folder] : []))?.url !== list.url;
      return json(res, 200, away ? { ...list, away } : list);
    }
    const sha = url.searchParams.get("sha");
    const lines = Number(url.searchParams.get("lines")) || undefined;
    if (route === "commit" || sha !== null) {
      if (!record?.base || !/^[0-9a-f]{7,40}$/i.test(sha ?? "")) return json(res, 404, { error: "No such commit" });
      const inside = relative(record.root, resolve(record.root, path));
      if (route !== "commit" && (!path || inside.startsWith("..") || isAbsolute(inside))) return json(res, 403, { error: "File is outside the working folder" });
      try { return json(res, 200, route === "commit" ? { files: await mapCommitFiles(record.root, sha!) } : await mapCommitDiff(record.root, sha!, path, lines)); }
      catch { return json(res, 503, { error: "Could not read git" }); }
    }
    const file = record?.worker.files.find(file => file.path === path);
    if (!record?.base || !file) return json(res, 404, { error: "No such changed file" });
    const inside = relative(record.root, resolve(record.root, path));
    if (inside.startsWith("..") || isAbsolute(inside)) return json(res, 403, { error: "File is outside the working folder" });
    try { return json(res, 200, await mapFileDiff(record.root, record.fork ?? record.base, file, url.searchParams.get("whole") === "1", lines)); }
    catch { return json(res, 503, { error: "Could not read the diff" }); }
  }

  return { handle };
}

// A chat nobody has loaded yet: Map reads only its rows that wrote files and its notes since the edit off the server thread, then loads it a page per turn (the Wink chat has 237k rows).
const botWrites = async (store: Pick<Store, "adopt" | "loaded" | "messagesFor">, threadId: string) => {
  if (store.loaded(threadId) || storedHead(threadId) === undefined) return store.messagesFor(threadId);
  // beside the scans this frame waits on, so a send during the load below dedupes without it
  coldSendIds(store, threadId);
  const rows = await coldWriteRows(store, threadId);
  void coldLoad(store, threadId);
  return rows ?? store.messagesFor(threadId);
};

/** The folder Code shows for a bot. The engine runs in the task's pinned folder: a new bot folder applies from its next task. */
export function botFolder(store: Pick<Store, "bot" | "taskByThread">, botId: string, threadId?: string) {
  const bot = store.bot(botId);
  const task = bot && store.taskByThread(bot.id, threadId ?? bot.threadId);
  return task && task.cwd !== undefined ? task.cwd : bot?.cwd ?? bot?.lastProjectCwd;
}

const wroteFiles = rowKind((row: Message) => row.kind === "activity" && !!row.tool?.writes?.length);
export function createWorkerMap(store: Store, access: () => TerminalBridgeAccess | null) {
  const folder = (botId: string, threadId?: string) => botFolder(store, botId, threadId);
  // A bot's own token opens this route: another bot's chat must read as none.
  const chat = (botId: string, threadId = store.bot(botId)?.threadId) => threadId && (threadId === store.bot(botId)?.threadId || store.taskByThread(botId, threadId)) ? threadId : undefined;
  return createMapPane({
    flows: join(DATA_DIR, "map-flows.json"),
    prs: join(DATA_DIR, "map-prs.json"),
    folder,
    panes: async (botId) => {
      const bridge = access();
      const snapshot = bridge && await terminalSnapshotResponse(bridge, botId, null, undefined, { panesOnly: true });
      if (!snapshot || snapshot.status === 404) return [];
      if (snapshot.status !== 200) throw new Error("Worker panes unavailable");
      return paneSchema.array().parse(snapshot.body.panes ?? []);
    },
    own: async (botId, asked) => {
      const bot = store.bot(botId);
      const threadId = chat(botId, asked);
      if (!bot || !threadId) return [];
      const rows = await botWrites(store, threadId);
      if (access() && store.loaded(threadId) && !labels.has(rows)) passReasons(rows, threadId);
      const writes = pathPlaces(rows, wroteFiles);
      return writes.length ? mapBotSelf(writes.map(at => rows[at]), bot.name, folder(botId, threadId)) : [];
    },
    reason: async (botId, pane, editedAt, asked, notes = {}) => {
      const threadId = chat(botId, asked) ?? "";
      const cold = await coldPaneReason(store, threadId, pane.sessionId, editedAt);
      if (cold !== null) return cold;
      if (!notes.reason || notes.threadId !== threadId) {
        notes.threadId = threadId;
        notes.reason = passReasons(store.messagesFor(threadId), threadId);
      }
      return notes.reason(pane.sessionId, editedAt);
    },
    subscribe: (botId, listener, disconnected, asked) => {
      const stopPanes = watchMapPanes(access(), botId, listener, disconnected);
      const stopStore = store.onChange(change => {
        if ("threadId" in change && change.threadId === chat(botId, asked) && (change.type === "message" || change.type === "message.patch")) {
          const message = change.message;
          if (message.kind === "launch" || message.kind === "note" || message.kind === "activity") listener();
        }
      });
      return () => { stopPanes(); stopStore(); };
    },
  });
}
