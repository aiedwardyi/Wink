import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, watch, type FSWatcher } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream";
import type { MapSnapshot, MapWorker } from "../shared/map-pane.ts";
import { json } from "./http-helpers.ts";
import { latestMapFile, mapCommitBlob, mapCommitDiff, mapCommitFiles, mapFileDiff, mapFiles, mapFork, mapGit, mapHead, mapRepoFiles, mapTrunkFork, mapWalkFiles } from "./map-git.ts";
import type { Message, Store } from "./store.ts";
import { DATA_DIR } from "./config.ts";
import { terminalSnapshotResponse, type TerminalBridgeAccess } from "./terminal-snapshot.ts";
import { paneLines, type PaneLine } from "../shared/pane-note.ts";
import { isNoteRow, pathPlaces, rowKind } from "../shared/path-rows.ts";
import { z } from "zod";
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
  worker: MapWorker;
  watcher?: FSWatcher;
  refs?: FSWatcher;
  timer?: NodeJS.Timeout;
  running: boolean;
  dirty: boolean;
  path?: string;
  /** Only git refs moved since the last read. */
  refsOnly?: boolean;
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
  const lists = new Map<string, string[]>();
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
    const send = (error = false) => {
      if (closed) return;
      resend = error;
      const folder = deps.folder?.(botId, threadId);
      const snapshot: MapSnapshot = { workers: [...panes.values()].filter(shown).map(value => value.worker), ...folder && { folder } };
      if (error) snapshot.error = true;
      else {
        known.set(botId, panes);
        const roots = new Set([...known.values()].flatMap(seen => [...seen.values()].map(record => record.root)));
        for (const root of lists.keys()) if (!roots.has(root)) lists.delete(root);
      }
      write(snapshot);
    };
    const write = (snapshot: MapSnapshot) => {
      res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      if (res.writableLength > 1024 * 1024) res.destroy();
    };
    const refresh = async (record: WatchedPane, quiet = false, refsOnly = false) => {
      if (closed || !record.watcher || panes.get(record.pane.sessionId) !== record) return;
      if (record.running) { record.dirty = true; return; }
      record.running = true;
      try {
        if (!record.base) {
          // A folder that becomes a repo later turns to git here; until then Map lists the folder again on each edit.
          const base = existsSync(resolve(record.pane.cwd, ".git")) ? await mapHead(record.pane.cwd) : null;
          if (closed || !record.watcher) return;
          if (!base) { record.worker = { ...record.worker, editedAt: Date.now() }; if (!quiet) send(); return; }
          record.root = (await mapGit(record.pane.cwd, ["rev-parse", "--show-toplevel"])).trim();
          record.base = base;
          fallback.set(`${botId}:${record.pane.sessionId}`, base);
          record.worker = { ...record.worker, git: true };
        }
        const { pane } = record;
        const fork = pane.self ? await mapTrunkFork(record.root) ?? record.base : await mapFork(record.root, record.base);
        // A helper's commits and fetches change its diffs only when the commit they are compared against moves.
        if (refsOnly && fork === record.fork) return;
        const common = [...panes.values()].find(value => value.base)?.base ?? undefined;
        const { files, more, repoRevision } = await mapFiles(record.root, fork, common, pane.self);
        if (closed || !record.watcher) return;
        const revision = randomUUID();
        const newest = await latestMapFile(record.root, files, fork, revision);
        const latest = record.path && files.some(file => file.path === record.path) ? { path: record.path, at: Date.now() } : newest;
        const reason = await deps.reason?.(botId, pane, latest.at, threadId);
        if (closed || !record.watcher || record.pane !== pane) return;
        record.fork = fork;
        record.worker = { ...record.worker, files, more: more || undefined, error: undefined, revision, repoRevision, editedAt: latest.at, path: latest.path, reason };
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
    const schedule = (record: WatchedPane, path?: string, refs = false) => {
      if (closed) return;
      if (path) record.path = path;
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
        const live = (await deps.panes(botId, threadId)).filter(pane => !pane.main && !pane.exited);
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
          // A remote pane's folder is on its host: the path here is only where its ssh runs.
          if (pane.host) return { pane, root: "", base: null, running: false, dirty: false, worker };
          try {
            let base = pane.baseHead && /^[a-f0-9]{40,64}$/.test(pane.baseHead) ? pane.baseHead : fallback.get(key);
            // Only a found base is kept: a folder can become a repo while Map is closed.
            if (!base) { base = await mapHead(pane.cwd); if (base) fallback.set(key, base); }
            const root = base ? (await mapGit(pane.cwd, ["rev-parse", "--show-toplevel"])).trim() : pane.cwd;
            return { pane, root, base, running: false, dirty: false, worker: { ...worker, git: base !== null } };
          } catch { return { pane, root: "", base: null, running: false, dirty: false, worker: { ...worker, error: true } }; }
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
        }
        await Promise.all(records.filter(record => record.base).map(record => refresh(record, true)));
        if (changed || records.length) send();
      } catch { send(true); }
      finally {
        syncing = false;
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
        const media = mediaType(real);
        res.writeHead(200, {
          "content-type": media === "application/pdf" || media?.startsWith("image/") ? media : "text/plain; charset=utf-8",
          "content-length": info.size, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox",
        });
        // A bare pipe keeps the file open once the viewer leaves.
        return void pipeline(createReadStream(real), res, (error) => { if (error) res.destroy(); });
      } catch { return json(res, 404, { error: "No such file" }); }
    }
    const open = readers.get(botId);
    // What Map was last sent, not a worker still in its first read: a reopen shows the last snapshot until its own read is done.
    const record = open && (known.get(botId)?.get(sessionId) ?? [...open].map(panes => panes.get(sessionId)).find(Boolean));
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
    panes: async (botId, asked) => {
      const bot = store.bot(botId);
      const threadId = chat(botId, asked);
      const bridge = access();
      const [self, snapshot] = await Promise.all([
        bot && threadId ? botWrites(store, threadId).then(rows => {
          if (bridge && store.loaded(threadId) && !labels.has(rows)) passReasons(rows, threadId);
          const writes = pathPlaces(rows, wroteFiles);
          return writes.length ? mapBotSelf(writes.map(at => rows[at]), bot.name, folder(botId, threadId)) : [];
        }) : [],
        bridge && terminalSnapshotResponse(bridge, botId, null, undefined, { panesOnly: true }),
      ]);
      if (!snapshot || snapshot.status === 404) return self;
      if (snapshot.status !== 200) throw new Error("Worker panes unavailable");
      return [...paneSchema.array().parse(snapshot.body.panes ?? []), ...self];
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
