import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, watch, type FSWatcher } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream";
import type { MapSnapshot, MapWorker } from "../shared/map-pane.ts";
import { json } from "./http-helpers.ts";
import { sendJson } from "./compression.ts";
import { latestMapFile, mapCommitBlob, mapCommitDiff, mapCommitFiles, mapFileDiff, mapFiles, mapFork, mapGit, mapHead, mapRepoFiles, mapTrunkFork, mapWalkFiles } from "./map-git.ts";
import type { Store } from "./store.ts";
import { DATA_DIR } from "./config.ts";
import { terminalSnapshotResponse, type TerminalBridgeAccess } from "./terminal-snapshot.ts";
import { paneLines, paneReason } from "../shared/pane-note.ts";
import { z } from "zod";
import { watchMapPanes } from "./map-events.ts";
import { createMapFlow, type MapGh } from "./map-pr.ts";
import { mapBotSelf, mapGitRefs } from "./map-bot-self.ts";
import { ownedFile, readTextBytes, saveMapFile, textRevision, TEXT_MAX, unchanged } from "./map-save.ts";
import { coldLoad, coldPaneReason, coldSendIds, coldWriteRows } from "./cold-thread.ts";
import { storedHead } from "./message-db.ts";
import { mediaType } from "./linked-files.ts";
import { workspaceDir } from "./workspace.ts";
import { readProject } from "./map-project.ts";

/** Every read Code makes under /api/bots/:id/map/, so the router reaches each one. */
export const MAP_ROUTES = ["live", "file", "repo", "flow", "commit", "raw", "project"] as const;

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
  worker: MapWorker;
  watcher?: FSWatcher;
  refs?: FSWatcher;
  timer?: NodeJS.Timeout;
  running: boolean;
  dirty: boolean;
  path?: string;
  /** When the watcher last named each changed file; the next stream for this pane keeps it, so a reopen keeps the stamps. */
  heard: Map<string, number>;
}

export interface MapPaneDeps {
  panes(botId: string, helpersOnly?: boolean): Promise<MapPaneRecord[]>;
  reason?(botId: string, pane: MapPaneRecord, editedAt: number): Promise<string | undefined> | string | undefined;
  subscribe(botId: string, listener: () => void, disconnected?: () => void): () => void;
  gh?: MapGh;
  /** Where the last Git rows per checkout are kept across restarts. */
  flows?: string;
  folder?(botId: string): string | null | undefined;
  project?(botId: string, threadId: string): string | undefined;
}

// The bot's own row lasts while a file it wrote is still unshipped there: uncommitted, unpushed or on an unmerged branch.
const shown = ({ pane, worker }: WatchedPane) => !pane.self || (!worker.error && worker.files.length > 0);
const sameWrites = (a: MapPaneRecord, b: MapPaneRecord) => a.self?.join("\0") === b.self?.join("\0");

export function createMapPane(deps: MapPaneDeps) {
  const fallback = new Map<string, string | null>();
  const readers = new Map<string, Set<Map<string, WatchedPane>>>();
  // The workers each bot's Map last saw, so a reopen paints before git has read them again.
  const known = new Map<string, Map<string, WatchedPane>>();
  // Every folder a bot's Map has shown: the desktop app may keep a file open after its worker left.
  const folders = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const flows = createMapFlow(deps.gh, deps.flows);

  function live(res: ServerResponse, botId: string, helpersOnly: boolean, local: boolean, projectFile?: string) {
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
    const send = (error = false) => {
      if (closed) return;
      resend = error;
      const folder = deps.folder?.(botId);
      const snapshot: MapSnapshot = { workers: [...panes.values()].filter(shown).map(value => value.worker), ...folder && { folder } };
      if (error) snapshot.error = true;
      else {
        known.set(botId, panes);
        for (const [id, record] of panes) folders.set(`${botId}:${id}`, record.root);
        const roots = new Set([...known.values()].flatMap(seen => [...seen.values()].map(record => record.root)));
        for (const root of lists.keys()) if (!roots.has(root)) lists.delete(root);
      }
      write(snapshot);
    };
    const write = (snapshot: MapSnapshot) => {
      if (!local) snapshot.workers = snapshot.workers.map(({ root, ...worker }) => worker);
      res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      if (res.writableLength > 1024 * 1024) res.destroy();
    };
    const refresh = async (record: WatchedPane, quiet = false) => {
      if (closed || !record.watcher || panes.get(record.pane.sessionId) !== record) return;
      if (record.running) { record.dirty = true; return; }
      record.running = true;
      const started = Date.now();
      try {
        if (!record.base) {
          // A folder that becomes a repo later turns to git here; until then Map lists the folder again on each edit.
          const base = existsSync(resolve(record.pane.cwd, ".git")) ? await mapHead(record.pane.cwd) : null;
          if (closed || !record.watcher) return;
          if (!base) { record.worker = { ...record.worker, editedAt: Date.now() }; if (!quiet) send(); return; }
          record.root = (await mapGit(record.pane.cwd, ["rev-parse", "--show-toplevel"])).trim();
          record.base = base;
          fallback.set(`${botId}:${record.pane.sessionId}`, base);
          record.worker = { ...record.worker, git: true, root: record.root };
        }
        const { pane } = record;
        const fork = pane.self ? await mapTrunkFork(record.root) ?? record.base : await mapFork(record.root, record.base);
        const common = [...panes.values()].find(value => value.base)?.base ?? undefined;
        const { files, more, repoRevision } = await mapFiles(record.root, fork, common, pane.self);
        if (closed || !record.watcher) return;
        const newest = await latestMapFile(record.root, files, record.heard);
        const listed = new Set(files.map(file => file.path));
        for (const [path, at] of record.heard) if (at < started && !listed.has(path)) record.heard.delete(path);
        const latest = record.path && listed.has(record.path)
          ? { path: record.path, at: Date.now() } : newest;
        const reason = await deps.reason?.(botId, pane, latest.at);
        if (closed || !record.watcher || record.pane !== pane) return;
        record.fork = fork;
        record.worker = { ...record.worker, files, more: more || undefined, error: undefined, revision: randomUUID(), repoRevision, fork, editedAt: latest.at, path: latest.path, reason };
        record.path = undefined;
        if (!quiet) send();
      } catch {
        const failed = record.worker.error;
        record.worker = { ...record.worker, error: true };
        if (!quiet && !failed) send();
      } finally {
        record.running = false;
        if (record.dirty && !closed) { record.dirty = false; schedule(record); }
      }
    };
    const schedule = (record: WatchedPane, path?: string) => {
      if (closed) return;
      if (path && record.base) { record.path = path; record.heard.set(path, Date.now()); }
      clearTimeout(record.timer);
      record.timer = setTimeout(() => { record.timer = undefined; void refresh(record); }, 65);
    };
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
        const live = (await deps.panes(botId, helpersOnly)).filter(pane => !pane.main && !pane.exited && !(helpersOnly && pane.self));
        if (closed) return;
        const ids = new Set(live.map(pane => pane.sessionId));
        let changed = resend;
        for (const [id, record] of panes) if (!ids.has(id)) { remove(record); panes.delete(id); fallback.delete(`${botId}:${id}`); changed = true; }
        const fresh: MapPaneRecord[] = [];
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
          const reason = await deps.reason?.(botId, existing.pane, editedAt);
          // a refresh during the read moved the edit time and set its own reason
          if (existing.worker.editedAt === editedAt && reason !== existing.worker.reason) { existing.worker = { ...existing.worker, reason }; changed = true; }
        }
        const last = known.get(botId);
        if (!panes.size && fresh.length && last) {
          // Two tasks in the same checkout share a row id, but may have different writes.
          const cached = fresh.flatMap(pane => {
            const record = last.get(pane.sessionId);
            return record && sameWrites(pane, record.pane) ? [record] : [];
          });
          if (cached.length === fresh.length) write({ workers: cached.filter(shown).map(record => record.worker) });
        }
        // New workers are read together and sent once: sent one by one, Map rebuilt its tree per worker as it opened.
        const records = await Promise.all(fresh.map(async (pane): Promise<WatchedPane> => {
          const key = `${botId}:${pane.sessionId}`;
          const worker: MapWorker = { id: pane.sessionId, nick: pane.label?.split("|")[0].trim() || pane.sessionId.slice(0, 8), git: false, files: [], editedAt: 0 };
          const heard = known.get(botId)?.get(pane.sessionId)?.heard ?? new Map<string, number>();
          // A remote pane's folder is on its host: the path here is only where its ssh runs.
          if (pane.host) return { pane, root: "", base: null, running: false, dirty: false, heard, worker };
          try {
            let base = pane.baseHead && /^[a-f0-9]{40,64}$/.test(pane.baseHead) ? pane.baseHead : fallback.get(key);
            // Only a found base is kept: a folder can become a repo while Map is closed.
            if (!base) { base = await mapHead(pane.cwd); if (base) fallback.set(key, base); }
            const root = base ? (await mapGit(pane.cwd, ["rev-parse", "--show-toplevel"])).trim() : pane.cwd;
            return { pane, root, base, running: false, dirty: false, heard, worker: { ...worker, git: base !== null, root } };
          } catch { return { pane, root: "", base: null, running: false, dirty: false, heard, worker: { ...worker, error: true } }; }
        }));
        if (closed) return;
        for (const record of records) {
          panes.set(record.pane.sessionId, record);
          if (!record.root) continue;
          try {
            record.watcher = watch(record.root, { recursive: true }, (event, name) => {
              // Windows repeats this event without end once the folder is gone.
              if (event === "rename" && !existsSync(record.root)) { fail(record); return send(); }
              if (!name) return schedule(record);
              const path = name.toString().replaceAll("\\", "/");
              // The bot's row is measured against the trunk, so its commits, pushes and checkouts change it with no file edit.
              if (record.pane.self && /^\.git\/(HEAD|packed-refs|refs\/)/.test(path)) return schedule(record);
              // A folder without git yet still hears its .git: that is how it becomes a repo.
              if (path.split("/").some(part => (part === ".git" && record.base) || part === "node_modules")) return;
              schedule(record, path);
            });
            record.watcher.on("error", () => { fail(record); send(); });
            const refs = record.pane.self ? mapGitRefs(record.root) : null;
            if (refs) {
              record.refs = watch(refs.dir, { recursive: true }, (_event, name) => { if (name && refs.match(name.toString().replaceAll("\\", "/"))) schedule(record); });
              record.refs.on("error", () => { fail(record); send(); });
            }
          } catch { fail(record); }
        }
        await Promise.all(records.filter(record => record.base).map(record => refresh(record, true)));
        if (changed || records.length) send();
      } catch { send(true); }
      finally {
        syncing = false;
        if (syncAgain && !closed) { syncAgain = false; void sync(); }
      }
    };
    const unsubscribe = deps.subscribe(botId, () => { void sync(); }, () => res.end());
    let projectWatch: FSWatcher | undefined;
    if (projectFile) {
      try {
        projectWatch = watch(dirname(projectFile), (_, name) => {
          if (!name || name === basename(projectFile)) send();
        });
        projectWatch.on("error", () => projectWatch?.close());
      } catch { /* Saving still checks the revision. */ }
    }
    res.once("close", () => {
      closed = true;
      projectWatch?.close();
      unsubscribe();
      for (const record of panes.values()) remove(record);
      botReaders.delete(panes);
      if (!botReaders.size) readers.delete(botId);
    });
    void sync();
  }

  /** `local`: the desktop app itself asked, never a phone, another PC or a bot. */
  async function handle(req: IncomingMessage, res: ServerResponse, botId: string, route: string, url: URL, local = false) {
    const saves = req.method === "PUT" && route === "raw" && !url.searchParams.has("sha");
    if (req.method !== "GET" && !saves) return json(res, 405, { error: "method not allowed" });
    const sessionId = url.searchParams.get("worker") ?? "";
    const path = url.searchParams.get("path") ?? "";
    const project = local && !sessionId && path && url.searchParams.has("threadId")
      ? deps.project?.(botId, url.searchParams.get("threadId")!) : undefined;
    if (route === "live") {
      let file: string | undefined;
      if (project) {
        try {
          const opened = await ownedFile(project, path);
          file = opened.real;
          await opened.file.close();
        } catch { /* The file read reports the error. */ }
        if (res.destroyed) return;
      }
      return live(res, botId, url.searchParams.get("helpers") === "1", local, file);
    }
    const open = readers.get(botId);
    // What Map was last sent, not a worker still in its first read: a reopen shows the last snapshot until its own read is done.
    const record = open && (known.get(botId)?.get(sessionId) ?? [...open].map(panes => panes.get(sessionId)).find(Boolean));
    if (route === "project") {
      const root = deps.project?.(botId, url.searchParams.get("threadId") ?? "");
      if (!root) return json(res, 404, { error: "No such project" });
      const worker = url.searchParams.has("worker") ? record : undefined;
      if (url.searchParams.has("worker") && (!worker?.root || worker.pane.self)) return json(res, 404, { error: "No such worker" });
      try {
        const body = JSON.stringify(await readProject(worker?.root ?? root, url.searchParams, worker?.fork ?? worker?.base));
        const tag = `"${createHash("sha256").update(body).digest("hex")}"`;
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("ETag", tag);
        if (req.headers["if-none-match"] === tag) {
          res.writeHead(304);
          return void res.end();
        }
        return sendJson(res, 200, body);
      } catch { return json(res, 503, { error: "Could not read the project" }); }
    }
    if (route === "raw") {
      // A file tab reads after Code's stream has closed, so it looks past the open readers.
      const owner = known.get(botId)?.get(sessionId);
      const folder = project ?? owner?.root ?? (local ? folders.get(`${botId}:${sessionId}`) : undefined);
      if (saves && !local) return json(res, 403, { error: "Files are edited in the desktop app" });
      if (!folder || !path) return json(res, 404, { error: "No such file" });
      if (saves) return await saveMapFile(req, res, folder, path);
      const sha = url.searchParams.get("sha");
      let file: FileHandle | undefined;
      try {
        if (sha !== null) {
          if (!owner) throw new Error("no worker");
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
        if (res.destroyed) return;
        const opened = await ownedFile(folder, path);
        const { real, info } = opened;
        file = opened.file;
        if (res.destroyed) return;
        const tag = req.headers["if-none-match"];
        if (tag && unchanged(real, info, tag)) {
          return void res.writeHead(304, { etag: tag, "cache-control": "no-store" }).end();
        }
        const media = mediaType(real);
        const drawn = media === "application/pdf" || media?.startsWith("image/") ? media : null;
        const headers = {
          "content-type": drawn ?? "text/plain; charset=utf-8",
          "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox",
          ...local && { "x-file-path": encodeURIComponent(real) },
        };
        const sample = drawn || info.size > TEXT_MAX ? null : await readTextBytes(file);
        const bytes = sample && sample.length <= TEXT_MAX ? sample : null;
        // Only text the tab can edit has a revision, bound to the file and the bytes sent.
        const revision = bytes && textRevision(real, bytes, info);
        const etag = revision && `"${revision}"`;
        const length = bytes?.length ?? (await file.stat()).size;
        res.writeHead(200, { ...headers, "content-length": length, ...etag && { etag } });
        if (bytes || !length) return void res.end(bytes);
        const stream = createReadStream(real, { fd: file, start: 0, end: length - 1 });
        file = undefined;
        pipeline(stream, res, () => {});
        return;
      } catch { return json(res, 404, { error: "No such file" }); }
      finally { await file?.close(); }
    }
    if (route === "repo") {
      if (!record) return json(res, 404, { error: "No such worker" });
      const { root } = record;
      // Helpers overlay live changes on a cached index. The bot needs the
      // current working tree because its snapshot omits manual changes.
      const self = !!record.pane.self;
      const read = record.base ? mapRepoFiles(root, self).then(paths => {
        if (!self) lists.set(root, paths);
        return { paths };
      }) : root ? mapWalkFiles(root) : Promise.resolve({ paths: [] });
      const last = self ? undefined : lists.get(root);
      if (last) { read.catch(() => lists.delete(root)); return json(res, 200, { name: basename(root), paths: last }); }
      try { return json(res, 200, { name: basename(root), ...await read }); }
      catch { return json(res, 503, { error: "Could not list the files" }); }
    }
    if (route === "flow") {
      if (!record?.base) return json(res, 404, { error: "No such worker" });
      if (url.searchParams.get("cached") === "1") return json(res, 200, await flows.last(record.root, record.fork ?? record.base));
      try { return json(res, 200, await flows.flow(record.root, record.fork ?? record.base)); }
      catch { return json(res, 503, { error: "Could not read git" }); }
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
export function botFolder(store: Pick<Store, "bot" | "taskByThread">, botId: string) {
  const bot = store.bot(botId);
  const task = bot && store.taskByThread(bot.id, bot.threadId);
  return task && task.cwd !== undefined ? task.cwd : bot?.cwd ?? bot?.lastProjectCwd;
}

export function createWorkerMap(store: Store, access: () => TerminalBridgeAccess | null) {
  const folder = (botId: string) => botFolder(store, botId);
  return createMapPane({
    flows: join(DATA_DIR, "map-flows.json"),
    folder,
    project: (botId, threadId) => store.bot(botId)?.threadId === threadId ? folder(botId) ?? workspaceDir(botId) : undefined,
    panes: async (botId, helpersOnly) => {
      const bot = store.bot(botId);
      const bridge = access();
      const [self, snapshot] = await Promise.all([
        bot && !helpersOnly ? botWrites(store, bot.threadId).then(rows => mapBotSelf(rows, bot.name, folder(botId))) : [],
        bridge && terminalSnapshotResponse(bridge, botId, null, undefined, { panesOnly: true }),
      ]);
      if (!snapshot || snapshot.status === 404) return self;
      if (snapshot.status !== 200) throw new Error("Worker panes unavailable");
      return [...paneSchema.array().parse(snapshot.body.panes ?? []), ...self];
    },
    reason: async (botId, pane, editedAt) => {
      const threadId = store.bot(botId)?.threadId ?? "";
      const cold = await coldPaneReason(store, threadId, pane.sessionId, editedAt);
      return cold === null ? paneReason(paneLines(store.messagesFor(threadId).toReversed(), editedAt, pane.sessionId), pane.sessionId, editedAt) : cold;
    },
    subscribe: (botId, listener, disconnected) => {
      const stopPanes = watchMapPanes(access(), botId, listener, disconnected);
      const stopStore = store.onChange(change => {
        if ("threadId" in change && change.threadId === store.bot(botId)?.threadId && (change.type === "message" || change.type === "message.patch")) {
          const message = change.message;
          if (message.kind === "launch" || message.kind === "note" || message.kind === "activity") listener();
        }
      });
      return () => { stopPanes(); stopStore(); };
    },
  });
}
